/*
  file：文件七件套——read / write / edit / mkdir / rm / cp / ls。
  内容走 JSON-RPC 的 JSON 传输，零 shell 转义（这正是走 MCP 而不是 cmd echo 的意义）。
*/

import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, readdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { defineTool } from './define.js'
import { resolveInJail, SANDBOX_ROOT } from './jail.js'

const MAX_READ = 200_000   // read 截断上限：大文件别把模型上下文撑爆
// 所有路径参数过围栏：相对路径基于项目根解析，绝对路径必须在根内，逃逸抛错

export const read = defineTool('read', `读一个文本文件，返回内容（超 200KB 截断）。路径限 ${SANDBOX_ROOT} 内`,
    z.object({ path: z.string() }),
    ({ path }) => {
        const raw = readFileSync(resolveInJail(path), 'utf8')
        return { content: raw.slice(0, MAX_READ), truncated: raw.length > MAX_READ, bytes: Buffer.byteLength(raw) }
    })

export const write = defineTool('write', `写一个文件（父目录自动创建），content 原样落盘。路径限 ${SANDBOX_ROOT} 内`,
    z.object({ path: z.string(), content: z.string() }),
    ({ path, content }) => {
        const abs = resolveInJail(path)
        mkdirSync(dirname(abs), { recursive: true })
        writeFileSync(abs, content, 'utf8')
        return { ok: true, bytes: Buffer.byteLength(content) }
    })

export const edit = defineTool('edit', '把文件里第一处 oldString 替换成 newString。路径限沙箱内',
    z.object({ path: z.string(), oldString: z.string(), newString: z.string() }),
    ({ path, oldString, newString }) => {
        const abs = resolveInJail(path)
        const raw = readFileSync(abs, 'utf8')
        const at = raw.indexOf(oldString)
        if (at < 0) throw new Error(`oldString 没找到：${path}`)
        writeFileSync(abs, raw.slice(0, at) + newString + raw.slice(at + oldString.length), 'utf8')
        return { ok: true }
    })

export const mkdir = defineTool('mkdir', '创建目录（递归，已存在不报错）。路径限沙箱内',
    z.object({ path: z.string() }),
    ({ path }) => { mkdirSync(resolveInJail(path), { recursive: true }); return { ok: true } })

export const rm = defineTool('rm', '删除文件或目录（递归真删，不进回收站）。路径限沙箱内',
    z.object({ path: z.string() }),
    ({ path }) => { rmSync(resolveInJail(path), { recursive: true, force: true }); return { ok: true } })

export const cp = defineTool('cp', '复制文件或目录（递归）。from/to 都限沙箱内',
    z.object({ from: z.string(), to: z.string() }),
    ({ from, to }) => { cpSync(resolveInJail(from), resolveInJail(to), { recursive: true }); return { ok: true } })

export const ls = defineTool('ls', '列目录内容（名字 + 是否目录）。路径限沙箱内',
    z.object({ path: z.string() }),
    ({ path }) => ({
        entries: readdirSync(resolveInJail(path), { withFileTypes: true }).map(entry => ({ name: entry.name, dir: entry.isDirectory() })),
    }))
