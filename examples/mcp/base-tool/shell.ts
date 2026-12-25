/*
  shell：bash + date 两个基础工具。
  bash 在 Windows 是 cmd /c，cwd 钉在项目根（jail），命令里的绝对路径逐个过围栏，
  出机危险命令（taskkill / Stop-Process / wmic / reg / schtasks 等）硬拒。
*/

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { defineTool } from './define.js'
import { checkCommand, SANDBOX_ROOT } from './jail.js'

const execFileAsync = promisify(execFile)

// 异步执行：execFileSync 会冻住整个 MCP server 事件循环（最长 120 秒），期间所有其他工具的请求全被堵死超时
export const bash = defineTool('bash', `跑一条 shell 命令（Windows 走 cmd /c，cwd=${SANDBOX_ROOT}），120 秒超时，返回 stdout。沙箱规则：文件路径只允许 ${SANDBOX_ROOT} 及其子目录，禁止 taskkill / Stop-Process / wmic / reg / schtasks。不要用它跑测试套件/示例/构建这类长命令（除非意图要求），看代码用 read/ls/glob`,
    z.object({ command: z.string() }),
    async ({ command }) => {
        checkCommand(command)   // 围栏：绝对路径过 jail + 危险命令黑名单，逃逸抛错
        const argv = process.platform === 'win32' ? ['cmd', '/c', command] : ['bash', '-c', command]
        const { stdout } = await execFileAsync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 120_000, cwd: SANDBOX_ROOT })
        return { output: stdout }
    })

export const date = defineTool('date', '当前时间（ISO 字符串 + epoch 毫秒）', z.object({}), () => ({
    iso: new Date().toISOString(),
    epoch: Date.now(),
}))
