/*
  MCP client：spawn examples/mcp/server.ts（临时服务），initialize 握手 + tools/list，
  把每个 MCP 工具转成 SDK 的 ToolDefinition[]——parameters 是线路上的现成 JSON Schema，ToolDefinition 直接收
  （toolSchemaOf 第②步原样用），agent .use(...mcp.tools) 即可。
  调用示例：
    import { mcpClient } from './mcp/client.js'
    const mcp = await mcpClient()
    agent('worker').use(...mcp.tools)
    // ...跑完
    mcp.close()          // 临时服务用完杀掉，不留野进程
*/

import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ToolDefinition } from '@kernel4632/agent-sdk'

const root = fileURLToPath(new URL('../../', import.meta.url))          // 项目根（examples/mcp/ 的上上级）
const REQUEST_TIMEOUT = 15_000
// bash 自己允许跑 120 秒，客户端超时必须比它长，否则长命令必然被客户端提前判死
const TOOL_TIMEOUTS: Record<string, number> = { bash: 130_000 }

interface McpTool { name: string; description?: string; inputSchema: Record<string, unknown> }
interface RpcReply { result?: unknown; error?: { message: string } }

export interface McpSession {
    tools: ToolDefinition[]
    close(): void
}

export async function mcpClient(serverPath = join(root, 'examples', 'mcp', 'server.ts')): Promise<McpSession> {
    // 临时服务：node + ts-resolve 加载器直跑 server.ts（和 npm test / run-examples 同一条路）。
    // --import 在 Windows 上必须给 file:// URL：裸绝对路径 C:\... 会被 ESM loader 当协议头（'c:'）拒收
    const child = spawn(process.execPath, [
        '--import', pathToFileURL(join(root, 'scripts', 'ts-resolve.mjs')).href,
        serverPath,
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(`[mcp] ${chunk}`))   // 服务报错走 stderr，不污染协议通道

    let buffer = ''
    let nextId = 1
    const pending = new Map<number, (message: RpcReply) => void>()
    child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            if (!line.trim()) continue
            const message = JSON.parse(line) as RpcReply & { id?: number }
            if (message.id !== undefined && pending.has(message.id)) {
                pending.get(message.id)!(message)
                pending.delete(message.id)
            }
        }
    })

    const request = (method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT): Promise<RpcReply> => new Promise((resolve, reject) => {
        const id = nextId++
        pending.set(id, resolve)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        setTimeout(() => {
            if (pending.delete(id)) reject(new Error(`MCP ${method} 超时（${timeoutMs / 1000}s）`))
        }, timeoutMs)
    })
    const notify = (method: string): void => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n')
    }

    // 握手：initialize → initialized 通知 → tools/list
    const init = await request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'agent-sdk-examples', version: '0.0.1' },
    })
    if (init.error) throw new Error(`MCP initialize 失败：${init.error.message}`)
    notify('notifications/initialized')
    const list = await request('tools/list')
    if (list.error) throw new Error(`MCP tools/list 失败：${list.error.message}`)

    const tools = (list.result as { tools: McpTool[] }).tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,                        // 现成 JSON Schema：ToolDefinition.parameters 直接收
        run: async (args: unknown) => {
            const call = await request('tools/call', { name: tool.name, arguments: args }, TOOL_TIMEOUTS[tool.name])
            if (call.error) throw new Error(`MCP ${tool.name} 失败：${call.error.message}`)
            const result = call.result as { content?: { type: string; text: string }[]; isError?: boolean }
            const text = result.content?.find(part => part.type === 'text')?.text ?? ''
            if (result.isError) throw new Error(text)
            try { return JSON.parse(text) as unknown } catch { return { output: text } }
        },
    }))

    return { tools, close: () => child.kill() }
}
