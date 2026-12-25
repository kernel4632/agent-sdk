/*
 假模型服务共用夹具：OpenAI chat 协议（SSE 流式）的回复体生成。
 scripts/build.ts（产物自检）、scripts/run-examples.ts（examples 全量真跑）、tests/helpers.ts（mockServer）都 import 这一份，
 SSE 三段的形状（内容块、收尾块带 usage、[DONE]）只写在这里。

 调用示例：
   res.writeHead(200, { 'Content-Type': 'text/event-stream' })
   res.end(sseBody({ text: 'ok' }))                                     // 文字回复
   res.end(sseBody({ calls: [{ name: 'Bash', input: { command: 'ls' } }] }))   // 工具调用（finish_reason tool_calls）
*/

/** 一次脚本化回复：文字，或若干工具调用（text / calls 可以同时在）。 */
export type ReplyStep = { text?: string; calls?: { name: string; input?: unknown; id?: string }[] }

// 假模型的固定 token 数（单一来源）：本文件 sseBody 收尾 usage（OpenAI 形状）和 tests/helpers.ts 的 USAGE（v4 形状）都从它推导。
export const FAKE_TOKENS = { input: 10, output: 5 }

// 一步 → SSE 回复体：内容块（文字或 tool_calls）、收尾块（带 usage）、[DONE]。
export function sseBody(step: ReplyStep): string {
    const envelope = { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'mock' }
    const chunk = (delta: Record<string, unknown>) =>
        `data: ${JSON.stringify({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
    let out = ''
    if (step.text !== undefined) out += chunk({ role: 'assistant', content: step.text })
    for (const [i, call] of (step.calls ?? []).entries()) {
        out += chunk({
            tool_calls: [{
                index: i, id: call.id ?? `call_${i}`, type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
            }],
        })
    }
    out += `data: ${JSON.stringify({
        ...envelope,
        choices: [{ index: 0, delta: {}, finish_reason: step.calls?.length ? 'tool_calls' : 'stop' }],
        usage: {
            prompt_tokens: FAKE_TOKENS.input, completion_tokens: FAKE_TOKENS.output,
            total_tokens: FAKE_TOKENS.input + FAKE_TOKENS.output,
        },
    })}\n\n`
    return out + 'data: [DONE]\n\n'
}
