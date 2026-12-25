/*
  search：glob + grep 两个查找工具。
  glob 用 fs.globSync（Node >= 22 自带）；grep 自己走文件逐行正则匹配：
  跳过 node_modules / .git / dist，单文件超 1MB 跳过，总命中封顶 200 条。
*/

import { globSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { defineTool } from './define.js'
import { resolveInJail, SANDBOX_ROOT } from './jail.js'

export const glob = defineTool('glob', '按通配符找文件（如 **/*.ts、**/*.html），返回相对路径列表。cwd 限沙箱内',
    z.object({ pattern: z.string(), cwd: z.string().optional() }),
    ({ pattern, cwd }) => ({ matches: globSync(pattern, { cwd: resolveInJail(cwd ?? '.') }) }))

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist'])
const MAX_GREP_FILE = 1_000_000
const MAX_GREP_HITS = 200

export const grep = defineTool('grep', '按正则搜文件内容，返回 文件:行号:内容（封顶 200 条）',
    z.object({ pattern: z.string(), path: z.string().optional(), include: z.string().optional() }),
    ({ pattern, path, include }) => {
        const re = new RegExp(pattern)
        const root = resolveInJail(path ?? '.')
        const isDir = statSync(root).isDirectory()
        const files = isDir ? globSync(include ?? '**/*', { cwd: root }) : ['']
        const hits: string[] = []
        for (const rel of files) {
            if (hits.length >= MAX_GREP_HITS) break
            if (rel.split(/[/\\]/).some(segment => SKIP_DIRS.has(segment))) continue
            const full = rel ? join(root, rel) : root
            let size = 0
            try { size = statSync(full).size } catch { continue }
            if (size > MAX_GREP_FILE) continue
            const lines = readFileSync(full, 'utf8').split('\n')
            lines.forEach((line, i) => {
                if (hits.length < MAX_GREP_HITS && re.test(line)) hits.push(`${rel || full}:${i + 1}: ${line.slice(0, 160)}`)
            })
        }
        return { hits, truncated: hits.length >= MAX_GREP_HITS }
    })
