/*
 os-sandbox：bash 工具包一层 OS 沙箱——macOS 用 seatbelt（sandbox-exec），Linux 用 bubblewrap（bwrap），
 其它平台直接跑（治理交给 permissions 引擎）。Claude Code 的 bash 工具形状：
 配置（哪些路径可写、要不要网络）是产品的事，这里只包执行层。
 网络两平台统一默认断（seatbelt deny network* / bwrap --unshare-net），network: true 才显式放行。
 调用示例：
   const bash = sandboxedBash({ writable: [process.cwd()], network: false })
   await bash.run({ command: 'ls' }, {})     // seatbelt / bwrap 里跑（ToolRunContext 全 optional，{} 即可）
*/

import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import type { ToolDefinition } from '@kernel4632/agent-sdk'
import { tool } from './tool.js'

export type SandboxConfig = { writable?: string[]; network?: boolean; timeout?: number }

export function sandboxedBash(config: SandboxConfig = {}): ToolDefinition {
    // tool() 从 parameters 推 run 参数类型（args.command 有类型），出口转成 .use() 收的 ToolDefinition
    return tool('Bash', '在 OS 沙箱里跑一条 shell 命令', z.object({ command: z.string() }), args => {
        const argv = sandboxArgv(config, args.command)
        // 120 秒默认超时：防单条命令挂死整个 run；要更长用 config.timeout 覆盖。
        const output = execFileSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: config.timeout ?? 120_000 })
        return { output }
    })
}

// 按平台组沙箱命令：darwin → sandbox-exec + seatbelt profile；linux → bwrap；其它 → 裸跑。
function sandboxArgv(config: SandboxConfig, command: string): string[] {
    if (process.platform === 'darwin') {
        // seatbelt profile：默认全放，写文件和网络按需收口
        // 路径里的引号先剥掉：内嵌引号会截断 subpath 字符串，整个 profile 语法就散了
        const profile = '(version 1)(allow default)(deny file-write*)(deny network*)'
            + (config.writable ?? []).map(path => `(allow file-write* (subpath "${path.replace(/"/g, '')}"))`).join('')
            + (config.network ? '(allow network*)' : '')
        return ['sandbox-exec', '-p', profile, '/bin/bash', '-c', command]
    }
    if (process.platform === 'linux') {
        const argv = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']
        for (const path of config.writable ?? []) argv.push('--bind', path, path)   // 可写路径后 bind 盖过 ro-bind
        if (config.network !== true) argv.push('--unshare-net')    // 默认断网：只有 network: true 才留宿主网络（和 darwin 分支同一默认）
        argv.push('--', '/bin/bash', '-c', command)
        return argv
    }
    // Windows 用 cmd（必在 PATH）；想用 Git Bash 得给绝对路径——bash 不在 PATH，直接调就 ENOENT
    if (process.platform === 'win32') return ['cmd', '/c', command]
    return ['bash', '-c', command]
}
