/*
  各示例共用的模型配置和 ask 超时（run-examples 自动发现示例）：agent().model() 的 model 字段、
  ask 等人的 timeout 各单一份，不再每例复制。
  run-examples 用 env 指向本地假服务（SDK_MODEL / SDK_BASE_URL / SDK_API_KEY / SDK_ASK_TIMEOUT）；真实模型设同样这几个 env，
  另加 SDK_PROTOCOL 换协议（chat / responses / anthropic / gemini，缺省 chat——接 anthropic / responses 协议的模型不用改代码）。
  调用示例：
    import { model, askTimeout } from './model.js'
    agent('worker').model(model).system('...')
    await ask(question, schema, { timeout: askTimeout, default: ... })
*/

import { MODEL_PROTOCOLS } from '@kernel4632/agent-sdk'                     // 协议枚举全集（运行时 const，types.ts 单一来源）：SDK_PROTOCOL 入口校验靠它
import type { ModelConfig, ModelProtocol } from '@kernel4632/agent-sdk'     // 模型配置类型 / 协议枚举类型

// SDK_PROTOCOL 入口对着枚举校验：拼错（如 chat2）以前裸 as 直通，要等 agent-core 发请求才炸，
// 且报错不点名 SDK_PROTOCOL——错离现场远。入口校验后坏 env 值当场报，带原值和可用全集。
const protocol = process.env.SDK_PROTOCOL ?? 'chat'
if (!MODEL_PROTOCOLS.includes(protocol as ModelProtocol)) {
    throw new Error(`SDK_PROTOCOL '${protocol}' 不合法，可用：${MODEL_PROTOCOLS.join(' / ')}`)
}

// 空串也落默认：?? 只认 null/undefined，shell 里 SDK_MODEL= 设的空串会原样传下去，
// 报错离现场很远（要等 agent-core 发请求才炸）；|| 把空串一并兜住，和下面 envTimeout 的空值 / NaN 兜底同款取舍。
export const model: ModelConfig = {
    model: process.env.SDK_MODEL || 'claude-sonnet-4-5',
    baseURL: process.env.SDK_BASE_URL || 'https://your-relay.example.com/v1',
    apiKey: process.env.SDK_API_KEY || 'sk-set-me',
    protocol: protocol as ModelProtocol,   // 上面入口已对枚举校验过，cast 不会放行垃圾值
}

// ask 等人的超时（ms）：run-examples 把 SDK_ASK_TIMEOUT 设成短值（演示不等真人），真实跑默认 60s。
// env 给垃圾（'abc'）时 Number 是 NaN；空值（SDK_ASK_TIMEOUT= 这种 shell 常见形）Number('') === 0：
// setTimeout(NaN) 约 1ms 就触发、setTimeout(0) 立即触发，ask 静默落 default——NaN 和 0 都兜底 60s。
const envTimeout = Number(process.env.SDK_ASK_TIMEOUT)
export const askTimeout = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 60_000