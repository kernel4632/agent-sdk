/*
 测试共用夹具：脚本化假模型、本地 HTTP 假服务、等待与临时目录小工具。这个文件不叫 *.test.ts，node --test 不会把它当测试。

 假模型喂给 SDK 有两条路，各管一种场景：
   script(steps)   手搓一个 LanguageModel（AI SDK v4 形状）直接当对象用。agent / spawn / when / flow 测试走这条，
                   steps 按顺序回放，用完后一直重复最后一步；calls 记下每次收到的请求参数，方便断言。
   mockServer(...) 本地 HTTP 服务，说 OpenAI chat 协议（SSE 流式）。给 spec 要过 JSON 的场景用（蓝图 serialize → deserialize → 重放）：
                   函数字段活不过 JSON，只有字符串 model + baseURL 活得下来，重放时照旧能打请求。

 调用示例：
   const { model, calls } = script([{ text: 'hi' }, { calls: [{ name: 'echo', input: { x: 1 } }] }])
   const answer = await agent('t').model(modelOf(model)).run('go')
   // calls[0].prompt 是发给模型的消息（system 在第一条）；toolNames(calls[0]) 是发给模型的工具表

   const server = await mockServer([{ text: 'first' }, { text: 'second' }])
   const a = agent('t').model(serverModel(server.baseURL))
   await a.run('go')            // 第一笔请求回 'first'，第二笔回 'second'，用完一直重复最后一步
   await server.close()
*/

import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { useBackend } from '../src/index.js'
import type { Answer, ToolDefinition } from '../src/index.js'
// 假模型服务共用夹具：SSE 回复体生成（scripts/build.ts / scripts/run-examples.ts 用同一份）
import { sseBody } from '../scripts/fake-model.js'
import type { ReplyStep } from '../scripts/fake-model.js'

// 一次脚本化回复：文字，或若干工具调用（可以同时有）。与假服务夹具（scripts/fake-model.ts）同一形状。
export type Step = ReplyStep

// v4 协议要的用量形状：只填测试关心的字段。
const USAGE = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
}

// 一串流 chunk → 一个 ReadableStream。
export function streamOf(chunks: unknown[]): ReadableStream {
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk)
            controller.close()
        },
    })
}

// 一步 → v4 协议的内容块（doGenerate 用）。
function contentOf(step: Step) {
    return [
        ...(step.text ? [{ type: 'text', text: step.text }] : []),
        ...(step.calls ?? []).map((call, index) => ({
            type: 'tool-call',
            toolCallId: call.id ?? `call_${index}`,
            toolName: call.name,
            input: JSON.stringify(call.input ?? {}),
        })),
    ]
}

// 一步 → 流式 chunk：文字段、工具调用段（参数分两半写，像真实供应商）、收尾。
export function chunksOf(step: Step): unknown[] {
    const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }]
    if (step.text) chunks.push(
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: step.text },
        { type: 'text-end', id: 't' },
    )
    // filter 不能把联合收窄到 tool-call 成员（contentOf 回混合形状数组）：cast 到过滤后的 tool-call 形状
    const toolCalls = contentOf(step).filter(one => one.type === 'tool-call') as { toolCallId: string; toolName: string; input: string }[]
    for (const part of toolCalls) {
        const half = Math.ceil(part.input.length / 2)
        chunks.push(
            { type: 'tool-input-start', id: part.toolCallId, toolName: part.toolName },
            { type: 'tool-input-delta', id: part.toolCallId, delta: part.input.slice(0, half) },
            { type: 'tool-input-delta', id: part.toolCallId, delta: part.input.slice(half) },
            { type: 'tool-input-end', id: part.toolCallId },
            { type: 'tool-call', toolCallId: part.toolCallId, toolName: part.toolName, input: part.input },
        )
    }
    chunks.push({
        type: 'finish',
        finishReason: { unified: step.calls?.length ? 'tool-calls' : 'stop', raw: undefined },
        usage: USAGE,
    })
    return chunks
}

// script 的 calls 记下的东西：doStream / doGenerate 收到的请求参数（v4 调用选项的最小形状：
// prompt 是消息数组——system 在第一条；tools 是发给模型的工具表）。systemOf / toolNames 从这读。
export type RecordedCall = {
    prompt: { role?: string; content?: unknown }[]
    tools?: { name: string }[]
    [field: string]: unknown
}

export type ScriptedModel = {
    specificationVersion: 'v4'
    provider: 'test'
    modelId: string
    doStream(options: RecordedCall): Promise<{ stream: ReadableStream }>
    doGenerate(options: RecordedCall): Promise<unknown>
}

// script：按顺序回放 steps 的假模型。calls 记下每次 doStream / doGenerate 收到的参数（prompt / tools 都在里面）。
export function script(steps: Step[], modelId = 'mock-model'): { model: ScriptedModel; calls: RecordedCall[] } {
    if (steps.length === 0) throw new Error('script 至少要一步')   // 空 steps：next 会取 steps[-1]，撒谎
    let index = 0
    const calls: RecordedCall[] = []
    const next = (): Step => steps[Math.min(index++, steps.length - 1)]!   // 长度已查非空：断言就是那条边界
    const model: ScriptedModel = {
        specificationVersion: 'v4',
        provider: 'test',
        modelId,
        async doStream(options) {
            calls.push(options)
            return { stream: streamOf(chunksOf(next())) }
        },
        async doGenerate(options) {
            calls.push(options)
            const step = next()
            return {
                content: contentOf(step),
                finishReason: { unified: step.calls?.length ? 'tool-calls' : 'stop', raw: undefined },
                usage: USAGE,
                warnings: [],
            }
        },
    }
    return { model, calls }
}

// 一次请求里发给模型的 system 文本（v4 的 prompt 把 system 放在第一条消息）。
export function systemOf(call: RecordedCall): string | undefined {
    const system = call.prompt.find(one => one.role === 'system')
    return typeof system?.content === 'string' ? system.content : undefined
}

// 一次请求里发给模型的工具名（排序，方便断言）。
export function toolNames(call: RecordedCall): string[] {
    return (call.tools ?? []).map(one => one.name).sort()
}

// ModelConfig.model 是透传位（unknown）：手搓模型实例直接进 model 透传位，不用 cast。
export const modelOf = (model: ScriptedModel) => ({ model })

// mockServer 版的模型配置：字符串 model + 本地地址，能原样过 JSON。
export const serverModel = (baseURL: string) => ({ model: 'mock', baseURL, apiKey: 'test', protocol: 'chat' as const })

// 重放结果的类型是 unknown（最后一个 run / op 的产出）：测试知道形状，一次 cast 收口，调用处不再重复注释。
export const lastAnswer = (value: unknown): Answer => value as Answer

export type MockServer = {
    baseURL: string
    requests: Record<string, unknown>[]    // OpenAI chat 协议请求体原文（JSON.parse）；断言 JSON.stringify 后 match
    close(): Promise<void>
}

// mockServer：本地 HTTP 假服务。responses 按顺序回放（用完重复最后一步），每条是一个 Step；
// requests 记下 agent-core 真发出去的 OpenAI chat 协议请求体，方便断言"这一笔发了什么"。
export async function mockServer(responses: Step[]): Promise<MockServer> {
    let index = 0
    const requests: Record<string, unknown>[] = []
    const server = createServer((req, res) => {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
            requests.push(JSON.parse(body || '{}'))
            const step = responses[Math.min(index++, responses.length - 1)]!
            // SSE 三段（内容块、收尾块带 usage、[DONE]）：形状住 scripts/fake-model.ts（build / run-examples 共用同一份）
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.end(sseBody(step))
        })
    })
    // listen 失败（EACCES：Windows 保留端口段正好分到这里；EADDRINUSE）要 reject 带原因，
    // 不能只挂 resolve 回调——否则 promise 永不落定，测试文件静默挂死。
    await new Promise<void>((resolve, reject) => {
        server.once('error', error => reject(new Error(`mockServer listen 失败：${error.message}`)))
        server.listen(0, '127.0.0.1', resolve)
    })
    const port = (server.address() as AddressInfo).port     // listen(0) 成功后 address 必是 AddressInfo（带 port）
    return {
        baseURL: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
    }
}

// 等到 check 为真：每 20ms 看一眼，超时抛出带说明的错误。文件监听、cron、防抖这些异步触发的测试都靠它。
export async function waitFor(check: () => boolean, timeout = 5000, message = '条件迟迟没有成真'): Promise<void> {
    const until = Date.now() + timeout
    while (!check()) {
        if (Date.now() > until) throw new Error(`waitFor 超时（${timeout}ms）：${message}`)
        await new Promise(resolve => setTimeout(resolve, 20))
    }
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// 建一个临时目录，把 { 文件名: 内容 } 写进去，返回目录路径。文件监听、memory 文件测试都用它。
// 文件名带子目录（'.claude/rules/a.md'）时先把父目录建出来，不然 writeFileSync ENOENT。
export function tempDir(files: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'agent-sdk-test-'))
    for (const [name, content] of Object.entries(files)) {
        const file = join(dir, name)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content)
    }
    return dir
}

// 标准测试工具：把收到的 x 回显出来。工具执行、permissions、蓝图重放测试都用它。
// satisfies + 显式 P（和 parameters 同一 schema）：run 的 args 从 parameters 推出来，不再是 any。
const echoParams = z.object({ x: z.number() })
export const echo = {
    name: 'echo',
    description: '回显收到的 x',
    parameters: echoParams,
    run: args => ({ echoed: args.x }),
} satisfies ToolDefinition<typeof echoParams>

// bash 族工具：command 就是 permissions 匹配的资源串（scoped 规则 rm * 拦的就是它）。
const bashParams = z.object({ command: z.string() })
export const bash = {
    name: 'Bash',
    description: '跑一条 shell 命令',
    parameters: bashParams,
    run: args => ({ output: `ran ${args.command}` }),
} satisfies ToolDefinition<typeof bashParams>

// 装一个全新空后端。模块级 states 注册表清不掉——已创建的 store 句柄还拿着旧状态，
// 所以测试各用唯一 key 名隔离。
export function freshMemoryBackend(): void {
    const memory = new Map<string, unknown>()
    useBackend({ load: key => memory.get(key), save: (key, value) => { memory.set(key, value) } })
}
