/*
 session：session 管理器——Agent.from + history + store.json sessions（opencode / Claude Code 的 resume / fork 形状）。
 一段对话一个 instance；id 区分 session，history 是事实来源，save 写回 store。
 第一参必须是给了 default 的 json store（签名收 JsonStoreWithDefault）：load() 必有值，这里不用防 undefined。
 调用示例：
   const sessions = store.json('sessions', { scope: 'global', default: {} })
   const manager = sessionManager(sessions, id => specFor(id))
   const instance = manager.open('session-1')            // 有记录就 resume（带 history），没有就新开
   const answer = await instance.run('continue')
   manager.save('session-1', instance)                   // history 写回 store
   manager.list()                                        // 所有 session 记录
*/

import { Agent } from '@kernel4632/agent-sdk'
import type { AgentSpec, JsonStoreWithDefault } from '@kernel4632/agent-sdk'

export type SessionRecord = { id: string; history: unknown[]; updatedAt: number }

export function sessionManager(sessions: JsonStoreWithDefault<Record<string, SessionRecord>>, specFor: (id: string) => AgentSpec) {
    return {
        // 打开一个 session：有记录就 resume（带上历史），没有就新开
        open(id: string): Agent {
            const record = sessions.load()[id]                         // 键没写过是 undefined（索引访问的诚实类型）：新开就空历史
            return Agent.from(specFor(id), { history: record ? [...record.history] : [], id })
        },
        // 把 instance 的 history 写回 store
        save(id: string, instance: Agent): void {
            sessions.save({ ...sessions.load(), [id]: { id, history: [...instance.history], updatedAt: Date.now() } })
        },
        list(): SessionRecord[] {
            return Object.values(sessions.load())
        },
    }
}
