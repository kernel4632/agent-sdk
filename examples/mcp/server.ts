/*
  MCP server：把 base-tool 的 12 个基础工具经 stdio JSON-RPC 2.0（换行分隔）暴露出去。
  协议子集：initialize / notifications/initialized / tools/list / tools/call——够 client.ts 和示例 agent 用。
  zod parameters 上线转 draft-7 JSON Schema（tools/list），调用时 zod 校验（模型参数是外部输入，边界查一次）。
  运行：node --import ./scripts/ts-resolve.mjs examples/mcp/server.ts（一般由 client.ts spawn，不用手动跑）
*/

import { z } from 'zod'
import { baseTools } from './base-tool/index.js'

const PROTOCOL_VERSION = '2024-11-05'

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim()) void handle(JSON.parse(line) as RpcMessage)
    }
})

interface RpcMessage { id?: number; method?: string; params?: Record<string, unknown> }

// stdout 是协议通道：这里只写 JSON 行，任何日志走 stderr（process.stderr）
function send(message: unknown): void {
    process.stdout.write(JSON.stringify(message) + '\n')
}

const reply = (id: unknown, result: unknown): void => send({ jsonrpc: '2.0', id, result })
const replyToolError = (id: unknown, text: string): void =>
    reply(id, { content: [{ type: 'text', text }], isError: true })

async function handle(message: RpcMessage): Promise<void> {
    const { id, method, params } = message
    try {
        if (method === 'initialize') {
            reply(id, {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: 'base-tool', version: '0.0.1' },
            })
            return
        }
        if (method?.startsWith('notifications/')) return          // 通知不回包
        if (method === 'tools/list') {
            reply(id, {
                tools: baseTools.map(tool => ({
                    name: tool.name,
                    description: tool.description,
                    inputSchema: z.toJSONSchema(tool.parameters, { target: 'draft-7' }),
                })),
            })
            return
        }
        if (method === 'tools/call') {
            const call = params as { name?: string; arguments?: Record<string, unknown> }
            const tool = baseTools.find(candidate => candidate.name === call.name)
            if (!tool) { replyToolError(id, `工具不存在：${call.name}`); return }
            const parsed = tool.parameters.safeParse(call.arguments ?? {})
            if (!parsed.success) { replyToolError(id, `参数不合法：${parsed.error.message}`); return }
            const result = await tool.run(parsed.data)
            reply(id, { content: [{ type: 'text', text: JSON.stringify(result) ?? String(result) }] })
            return
        }
        if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `方法不存在：${method}` } })
    } catch (error) {
        if (id !== undefined) replyToolError(id, error instanceof Error ? error.message : String(error))
    }
}
