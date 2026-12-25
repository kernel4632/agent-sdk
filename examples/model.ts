/*
  11 个示例共用的模型配置和 ask 超时：agent().model() 的 model 字段、ask 等人的 timeout 各单一份，不再每例复制。
  run-examples 用 env 指向本地假服务（SDK_MODEL / SDK_BASE_URL / SDK_API_KEY / SDK_ASK_TIMEOUT）；真实模型设同样这几个 env。
  调用示例：
    import { model, askTimeout } from './model.js'
    agent('worker').model(model).system('...')
    await ask(question, schema, { timeout: askTimeout, default: ... })
*/

import type { ModelConfig } from 'agent-sdk'

export const model: ModelConfig = {
    model: process.env.SDK_MODEL ?? 'claude-sonnet-4-5',
    baseURL: process.env.SDK_BASE_URL ?? 'https://your-relay.example.com/v1',
    apiKey: process.env.SDK_API_KEY ?? 'sk-set-me',
    protocol: 'chat',
}

// ask 等人的超时（ms）：run-examples 把 SDK_ASK_TIMEOUT 设成短值（演示不等真人），真实跑默认 60s
export const askTimeout = Number(process.env.SDK_ASK_TIMEOUT ?? 60_000)
