/*
  shell：bash + date 两个基础工具。
  bash 在 Windows 是 cmd /c（和 userland/os-sandbox 的 win32 分支同规则）：无沙箱，治理交给 permissions 引擎。
*/

import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import { defineTool } from './define.js'

export const bash = defineTool('bash', '跑一条 shell 命令（Windows 走 cmd /c），120 秒超时，返回 stdout',
    z.object({ command: z.string() }),
    ({ command }) => {
        const argv = process.platform === 'win32' ? ['cmd', '/c', command] : ['bash', '-c', command]
        return { output: execFileSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 120_000 }) }
    })

export const date = defineTool('date', '当前时间（ISO 字符串 + epoch 毫秒）', z.object({}), () => ({
    iso: new Date().toISOString(),
    epoch: Date.now(),
}))
