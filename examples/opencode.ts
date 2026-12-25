/*
 opencode — 终端编程 agent：Tab 切 primary agent（Agent.from 重建带 history，model 不变），
 subagent 后台 async（route 工具 spawn-select），审批 once/always/reject（userland approvals 持久化），
 permissions last-wins 引擎 + 通配符。
 SDK 给：agent builder、route、spawn onEvent、when('ConfigChange') Tab 切、ask、store.json sessions/approvals/model、Agent.from。
 userland 给：approvals 持久化、route 工具、session manager、scanner、MCP client、TUI。
 此 flow 的两个 when 都挂 agent: instance：重放没有 run 闭包，靠 IR 记下的 agent 再驱动（agent.run(payload)）；
 不挂 agent 的 when 节点 serialize→deserialize→run 必抛。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_* env 接真实模型。
*/

import { flow, store, when, ask, Agent } from 'agent-sdk'
import type { AgentSpec, WhenHandle } from 'agent-sdk'
import { z } from 'zod'
import { approvalsFor } from './userland/approvals.js'
import type { Approval } from './userland/approvals.js'
import { routeTool } from './userland/route.js'
import { sessionManager } from './userland/session.js'
import type { SessionRecord } from './userland/session.js'

import { model, askTimeout } from './model.js'

export const opencode = flow('opencode', async context => {
    const input = context.input as { sessionId?: string; switchTo?: string; task?: string; onEvent?: (e: unknown) => void }   // 边界收窄一次
    const sessions  = store.json('opencode-sessions',  { scope: 'global',  default: {} as Record<string, SessionRecord> })
    const approvals = store.json('opencode-approvals', { scope: 'global',  default: {} as Record<string, Approval> })
    const currentModel = store.json('opencode-model',  { scope: 'session', default: model })   // model 和 agent 分开存：Tab 切 agent 不碰模型

    const subagents: Record<string, AgentSpec> = {
        coder: {
            name: 'coder',
            description: '通用编码 agent：实现、调试、重构。',
            model: currentModel.load(),
            system: 'You are opencode.',
            use: [['edit', { fileRegex: '\\.(ts|tsx)$' }], 'read', 'command'],
            permissions: {
                order: 'last-wins',
                rules: [
                    { action: 'Bash', resource: 'git push *', effect: 'deny' },
                    { action: 'Read', resource: '*.env', effect: 'ask' },
                    { action: 'Bash', resource: 'git status *', effect: 'allow' },
                ],
            },
        },
        shell: {
            name: 'shell',
            description: 'Shell 专家：跑命令、接管道。',
            model: currentModel.load(),
            system: 'You are a shell specialist.',
            use: ['command'],
        },
    }

    // session manager（userland）：resume / fork 都走 Agent.from + history + store
    const manager = sessionManager(sessions, id => subagents[id] ?? subagents.coder)
    let instance = manager.open(input.sessionId ?? 'main')

    // 审批：先查 durable 记录（userland approvals），没有才问人。
    // 这个订阅只收探针：permissions 引擎 emit 时带本 instance 当 source，agent 过滤收得到、能拍板；
    // ask 卡片经 ask.answer 回答——卡片 bus.emit 不带 instance，agent 过滤收不到，不经这个订阅。
    type PermissionProbe = { tool: string; resources: string[] }
    const persist = approvalsFor(approvals)

    // 两个 when 订阅（ConfigChange / PermissionRequest）都挂 agent: instance——事件源的 agent 过滤
    // 只认这个 instance 自己的 emit。Tab 切会重新赋值 instance：取消旧订阅、用新实例重订阅，
    // 否则新实例发出的所有事件静默失效。句柄进 handles 数组，finally 收口同一份。
    const handles: WhenHandle[] = []
    const subscribe = (current: Agent) => {
        handles.push(
            when('ConfigChange', { matcher: 'agent', agent: current, run: ({ to }: { to?: string }) => {
                instance = Agent.from(subagents[to ?? ''] ?? subagents.coder, { history: [...instance.history], id: `tab-${to}` })   // Tab 切：重建带 history，model 不变
                manager.save(to ?? 'coder', instance)
                for (const handle of handles.splice(0)) handle.cancel()   // 取消挂旧实例的这两个订阅
                subscribe(instance)                                       // 用新实例重订阅
            } }),
            when('PermissionRequest', { agent: current, run: async (p: PermissionProbe) => {
                const saved = persist.find(p.tool)
                if (saved?.decision === 'reject' || saved?.decision === 'reject-always') return { decision: 'deny', reason: 'approvals 记录：reject' }
                if (saved) return { decision: 'allow' }
                const { choice } = await ask(`允许 ${p.tool} 运行？`, z.object({ choice: z.enum(['once', 'always', 'reject', 'reject-always']) }), {
                    options: ['once', 'always', 'reject', 'reject-always'],
                    default: { choice: 'once' as const },                            // 演示不等真人：超时落 default（as const 保住字面量类型）
                    timeout: askTimeout,
                })
                if (choice === 'reject') return { decision: 'deny', reason: 'human rejected' }
                if (choice === 'reject-always') {                                    // 这次拒绝 + 记住：下次直接拒
                    persist.set(p.tool, { decision: choice })
                    return { decision: 'deny', reason: 'human rejected (remembered)' }
                }
                if (choice === 'always') persist.set(p.tool, { decision: choice })   // always → durable 记录：下次直接放行（userland 的事）
                return { decision: 'allow' }
            } }),
        )
    }
    subscribe(instance)

    try {
        // route：模型选 spawn 哪个 subagent（spawn-select；普通对象，.use() 进 agent）
        const route = routeTool({ coder: () => instance, shell: () => Agent.from(subagents.shell) })
        instance.use(route)

        if (input.switchTo) await instance.emit('ConfigChange', { name: 'agent', to: input.switchTo })   // 演示 Tab 切
        const answer = await instance.run(input.task ?? 'fix the bug', { onEvent: e => input.onEvent?.(e) })
        manager.save(input.sessionId ?? 'main', instance)
        return { text: answer.text, agent: instance.name }
    } finally {
        // N14：when 句柄错误路径收口——body 中途抛错也不留野订阅
        for (const handle of handles.splice(0)) handle.cancel()
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ task: 'fix the bug', switchTo: 'shell', sessionId: 'main' })
export const reply = (system: string) => {
    if (/You are opencode/.test(system)) return { text: 'code fixed' }   // coder mode
    if (/shell specialist/.test(system)) return { text: 'shell done' }   // shell mode（demo 里 Tab 切过去跑的是它）
    return undefined
}
