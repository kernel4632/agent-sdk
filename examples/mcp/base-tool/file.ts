/*
  file：文件七件套——read / write / edit / mkdir / rm / cp / ls。
  内容走 JSON-RPC 的 JSON 传输，零 shell 转义（这正是走 MCP 而不是 cmd echo 的意义）。
*/

import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, readdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { defineTool } from './define.js'

const MAX_READ = 200_000   // read 截断上限：大文件别把模型上下文撑爆

export const read = defineTool('read', '读一个文本文件，返回内容（超 200KB 截断）',
    z.object({ path: z.string() }),
    ({ path }) => {
        const raw = readFileSync(path, 'utf8')
        return { content: raw.slice(0, MAX_READ), truncated: raw.length > MAX_READ, bytes: Buffer.byteLength(raw) }
    })

export const write = defineTool('write', '写一个文件（父目录自动创建），content 原样落盘',
    z.object({ path: z.string(), content: z.string() }),
    ({ path, content }) => {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, content, 'utf8')
        return { ok: true, bytes: Buffer.byteLength(content) }
    })

export const edit = defineTool('edit', '把文件里第一处 oldString 替换成 newString',
    z.object({ path: z.string(), oldString: z.string(), newString: z.string() }),
    ({ path, oldString, newString }) => {
        const raw = readFileSync(path, 'utf8')
        const at = raw.indexOf(oldString)
        if (at < 0) throw new Error(`oldString 没找到：${path}`)
        writeFileSync(path, raw.slice(0, at) + newString + raw.slice(at + oldString.length), 'utf8')
        return { ok: true }
    })

export const mkdir = defineTool('mkdir', '创建目录（递归，已存在不报错）',
    z.object({ path: z.string() }),
    ({ path }) => { mkdirSync(path, { recursive: true }); return { ok: true } })

export const rm = defineTool('rm', '删除文件或目录（递归真删，不进回收站）',
    z.object({ path: z.string() }),
    ({ path }) => { rmSync(path, { recursive: true, force: true }); return { ok: true } })

export const cp = defineTool('cp', '复制文件或目录（递归）',
    z.object({ from: z.string(), to: z.string() }),
    ({ from, to }) => { cpSync(from, to, { recursive: true }); return { ok: true } })

export const ls = defineTool('ls', '列目录内容（名字 + 是否目录）',
    z.object({ path: z.string() }),
    ({ path }) => ({
        entries: readdirSync(path, { withFileTypes: true }).map(entry => ({ name: entry.name, dir: entry.isDirectory() })),
    }))
