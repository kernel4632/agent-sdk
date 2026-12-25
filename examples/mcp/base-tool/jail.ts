/*
  jail：工具沙箱围栏——worker 是无信任进程，文件操作和 shell 命令全部钉在项目根内。
  - SANDBOX_ROOT：默认 process.cwd()（server 从项目根启动），env TOOL_SANDBOX 可覆盖
  - resolveInJail：相对路径基于根解析，绝对路径必须落在根内，逃逸硬拒
  - checkCommand：从 shell 命令里抽出所有绝对路径逐个过围栏，另有一组出机危险命令黑名单
  调用示例：
    resolveInJail('tmp/site/index.html')            // → <root>\tmp\site\index.html
    resolveInJail('C:/Windows/System32/cmd.exe')    // → throw：路径在沙箱外
    checkCommand('dir C:\\AI')                      // → throw：C:\AI 在沙箱外
*/

import { isAbsolute, resolve, sep } from 'node:path'

export const SANDBOX_ROOT = resolve(process.env.TOOL_SANDBOX ?? process.cwd())

// 出机危险命令：杀进程 / 动注册表 / 计划任务 / 系统服务 / 编码执行——worker 靠这些摸到机器其他角落
const BLOCKED = [
    /\btaskkill\b/i, /\bStop-Process\b/i, /\bwmic\b/i, /\breg(\.exe)?\s+(add|delete|import)/i,
    /\bschtasks\b/i, /\bnet\s+(stop|start|user|localgroup)\b/i, /\bregsvr32\b/i, /\brundll32\b/i,
    /\bpowershell(\.exe)?\s+.*-enc/i, /\bcipher\b/i, /\bvssadmin\b/i,
]

/** 把路径钉进沙箱：相对路径基于根解析；绝对路径必须在根内。逃逸抛错，带上允许范围。 */
export function resolveInJail(path: string): string {
    const abs = isAbsolute(path) ? resolve(path) : resolve(SANDBOX_ROOT, path)
    const root = SANDBOX_ROOT.endsWith(sep) ? SANDBOX_ROOT : SANDBOX_ROOT + sep
    if (abs !== SANDBOX_ROOT && !abs.startsWith(root)) {
        throw new Error(`路径在沙箱外：${abs}（只允许 ${SANDBOX_ROOT} 及其子目录）`)
    }
    return abs
}

/** 命令级围栏：cwd 钉在根 + 绝对路径逐个过 + 危险命令黑名单。 */
export function checkCommand(command: string): void {
    for (const re of BLOCKED) {
        if (re.test(command)) throw new Error(`命令被沙箱拦截（出机操作）：${command.slice(0, 120)}`)
    }
    // 抽出所有 Windows / UNC 绝对路径（cmd 命令里的裸路径 token），逐个过围栏
    const pathRe = /[A-Za-z]:\\[^\s"'&|<>;]+|\\\\[^\\\s"'&|<>;]+\\[^\s"'&|<>;]+/g
    for (const match of command.matchAll(pathRe)) {
        resolveInJail(match[0].replace(/\\$/, ''))
    }
}