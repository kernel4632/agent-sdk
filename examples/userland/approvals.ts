/*
 approvals 持久化：once / always / reject → store.json，durable 记录跨会话活。
 opencode / Roo / Claude Code 都用这个形状；SDK 只给 permissions 引擎，持久化是 userland 的事。
 契约：approvals 永不 override 规则 deny——deny 是引擎判的，这里只记人的选择。
 调用示例：
   const approvals = store.json('approvals', { scope: 'global', default: {} })
   const persist = approvalsFor(approvals)
   persist.find('Bash')                                  // { decision: 'always' } | undefined
   persist.set('Bash', { decision: 'always' })
*/

import type { JsonStoreWithDefault } from '@kernel4632/agent-sdk'

export type Approval = { decision: 'once' | 'always' | 'reject' | 'reject-always'; reason?: string }

export function approvalsFor(store: JsonStoreWithDefault<Record<string, Approval>>) {
    const read = () => store.load()                                 // 第一参必须是给了 default 的 json store（session.ts 同一契约）：load() 必有值
    return {
        // 查一个工具的 durable 记录
        find(tool: string): Approval | undefined {
            return read()[tool]
        },
        // 存一个工具的选择（always / reject-always 才值得存；once 是一次性的）
        set(tool: string, approval: Approval): void {
            store.save({ ...read(), [tool]: approval })
        },
    }
}
