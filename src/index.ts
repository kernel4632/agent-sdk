/*
 @kernel4632/agent-sdk 唯一公共出口：运行时导出集合（单一来源就是本文件；scripts/expected-exports.ts 从本文件源码解析出验收清单），
 类型全走 export type * from types.ts。调用方只 import '@kernel4632/agent-sdk'，不深链 src 内部路径。
 心智模型（agent 是大脑，flow 是接线，store 是记忆，blueprint 是存档）、八主体用法、错误处理表都在 README.md，
 这里不复述。types.ts 是公共类型枢纽：纯公共契约定义在它，主体自己的类型由它转出口（见它的文件头）。

 调用示例：
   import { agent, flow, store, when, spawn, repeat, ask, blueprint } from '@kernel4632/agent-sdk'
   import { Agent, useBackend, LIFECYCLE_EVENTS } from '@kernel4632/agent-sdk'           // 类重建实例 / 换持久化后端 / 事件名全集
   import { NonRetryable, Cancelled, AskTimeoutError, isNonRetryable, isCancelled, isAskTimeout } from '@kernel4632/agent-sdk'
   import { integerAtLeast } from '@kernel4632/agent-sdk'                                        // 入参整数边界校验（spawn / repeat / store / examples 共用一份）
   import type { AgentSpec, Answer, Handle, PermissionRule, GraphStore, StoreBackend } from '@kernel4632/agent-sdk'
*/

// --- 八个主体 ---

// agent(name) builder 入口；Agent 类带静态 from(spec, opts?) 重建实例
export { agent, Agent } from './agent.js'
export { flow } from './flow.js'
// store 四工厂；useBackend(backend) 换持久化后端（默认 memory）；clearStates() 清空 states 注册表（测试隔离入口）；
// qualify 拼 基名@scope（IR / 重放 / 测试同一拼法）；DEFAULT_SCOPE 是不传 scope 时的默认（'session'），手写 IR 的调用方也用
export { store, useBackend, clearStates, qualify, DEFAULT_SCOPE } from './store.js'
export { when } from './when.js'
export { spawn } from './spawn.js'
export { repeat } from './repeat.js'
// ask(prompt, schema, opts) 提问；ask.answer(id, value) 是人的回答入口
export { ask } from './ask.js'
// blueprint 三合一；IR_VERSION 是 IR 版本号的单一来源（测试 / 手写 IR 的调用方都用它）
export { blueprint, IR_VERSION } from './blueprint.js'

// --- 错误工具：catch 侧用判断函数，别 instanceof 满文件飞；六件都住 utils/errors.ts ---

export { NonRetryable, Cancelled, AskTimeoutError, isNonRetryable, isCancelled, isAskTimeout } from './utils/errors.js'

// --- 整数边界校验：值必须是不小于 min 的整数，否则抛清晰错误。
// spawn / repeat / store / examples 的入参检查共用这一份（单一实现住 utils/integer-at-least.ts） ---

export { integerAtLeast } from './utils/integer-at-least.js'

// --- 运行时枚举 const（单一来源在 types.ts，类型由它们推导）：校验 / 枚举取值用它，调用方够得着 ---

export { LIFECYCLE_EVENTS } from './types.js'
export {
    MODEL_PROTOCOLS, RECALL_MODES,
    PERMISSION_EFFECTS, PERMISSION_ORDERS, PERMISSION_MODES,
    ASK_DECISIONS, ASK_EVENTS, SCOPES,
    METRICS,
} from './types.js'

// --- 全部共享类型 ---

export type * from './types.js'
