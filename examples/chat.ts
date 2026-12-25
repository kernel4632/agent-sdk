/*
 chat — 简单对话：一个 agent 带历史，多轮顺序问答。
 对应 plan「16 架构覆盖」第一行：简单对话 = agent + history（recall 管历史召回）。
 运行：node --import ./scripts/ts-resolve.mjs scripts/run-examples.ts（统一对本地假服务跑全部示例）；
 真实模型：设 SDK_BASE_URL / SDK_API_KEY / SDK_MODEL 后直接跑。
*/

import { agent, flow } from '@kernel4632/agent-sdk'                      // SDK 两个主体：建 agent、flow 编排
import { model } from './model.js'                           // 共用模型配置（env 指模型服务）

export const chat = flow('chat', async context => {
    const input = context.input as { messages?: string[] }          // 边界收窄一次：input 结构由宿主定
    const assistant = agent('assistant')
        .model(model)
        .system('You are a helpful assistant.')
        .recall('far')                                   // 历史全量召回：多轮对话的基本盘
    const answers: string[] = []
    for (const message of input.messages ?? []) {
        answers.push((await assistant.run(message)).text)    // 同一 instance：history 自然累积
    }
    return answers
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ messages: ['hello', 'follow up'] })
export const reply = (system: string) =>
    /You are a helpful assistant/.test(system) ? { text: 'ok' } : undefined
