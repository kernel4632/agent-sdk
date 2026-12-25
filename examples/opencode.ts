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

import { flow, store, when, ask, Agent } from '@kernel4632/agent-sdk'          // flow 编排、json store、Tab 切订阅、审批问人、Agent.from 重建
import type { AgentSpec, WhenHandle } from '@kernel4632/agent-sdk'             // spec 纯数据类型 + when 句柄类型
import { z } from 'zod'                                            // ask options schema
import { approvalsFor } from './userland/approvals.js'             // userland 审批持久化（once/always/reject）
import type { Approval } from './userland/approvals.js'            // 审批记录类型
import { routeTool } from './userland/route.js'                    // userland 路由工具（模型选 spawn 哪个 subagent）
import { sessionManager } from './userland/session.js'             // userland 会话管理（open / save）
import type { SessionRecord } from './userland/session.js'         // 会话记录类型
import { model, askTimeout } from './model.js'                     // 共用模型配置 + ask 等人超时

export const opencode = flow('opencode', async context => {
    // 边界收窄一次
    const input = context.input as { sessionId?: string; switchTo?: string; task?: string; onEvent?: (event: unknown) => void }
    const sessions  = store.json('opencode-sessions',  { scope: 'global',  default: {} as Record<string, SessionRecord> })
    const approvals = store.json('opencode-approvals', { scope: 'global',  default: {} as Record<string, Approval> })
    // model 和 agent 分开存：Tab 切 agent 不碰模型；default 进 IR 时 apiKey 被库剥掉（store.ts trackStore），明文不进 git
    const currentModel = store.json('opencode-model',  { scope: 'session', default: model })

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

    // Agent.from 不拷 spec，instance.use() 写回共享的 spec：specFor 每次拷一份 use，
    // instance.use(route) 就不改写 subagents 模板（roo-code.ts / claude-code.ts 同一纪律）；
    // 否则 Tab 切回 coder 时 route 靠模板副作用才在，shell 重建后没有 route。
    const specFor = (id: string): AgentSpec => {
        const spec = subagents[id] ?? subagents.coder
        return { ...spec, use: [...(spec.use ?? [])] }
    }
    // session manager（userland）：resume / fork 都走 Agent.from + history + store
    const manager = sessionManager(sessions, specFor)
    let instance = manager.open(input.sessionId ?? 'main')
    let sessionKey = input.sessionId ?? 'main'            // 当前 instance 归属的 session 键；Tab 切改成新模式键（Tab 切 = 新 session）

    // route：模型选 spawn 哪个 subagent（spawn-select；普通对象，.use() 进 agent）。
    // 定义在 subscribe 外面：Tab 切重建后的新实例也要补挂 route（见 ConfigChange 里的 instance.use）。
    const route = routeTool({ coder: () => instance, shell: () => Agent.from(subagents.shell) })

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
                // to 缺失直接点名：opencode 的 Tab 切总有目标，不带 to 是宿主发错载荷——静默兜底会让 session 悄悄切到 coder 键
                if (!to) throw new Error('opencode: ConfigChange 缺 to（宿主发错载荷）')
                sessionKey = to                                       // Tab 切 = 新 session：记录和保存都进新模式键，旧键保持切换前的快照
                // Tab 切：重建带 history，model 不变；id 和 sessionKey 用同一个键
                instance = Agent.from(specFor(sessionKey), { history: [...instance.history], id: `tab-${sessionKey}` })
                instance.use(route)                       // 重建后补挂 route：specFor 拷的新 use 不含 flow 工具，route 在这里统一挂
                manager.save(sessionKey, instance)
                for (const handle of handles.splice(0)) handle.cancel()   // 取消挂旧实例的这两个订阅
                subscribe(instance)                                       // 用新实例重订阅
            } }),
            when('PermissionRequest', { agent: current, run: async (probe: PermissionProbe) => {
                const saved = persist.find(probe.tool)
                if (saved?.decision === 'reject' || saved?.decision === 'reject-always') {
                    return { decision: 'deny', reason: 'approvals 记录：reject' }
                }
                if (saved) return { decision: 'allow' }
                const { choice } = await ask(`允许 ${probe.tool} 运行？`,
                    z.object({ choice: z.enum(['once', 'always', 'reject', 'reject-always']) }), {
                    options: ['once', 'always', 'reject', 'reject-always'],
                    default: { choice: 'once' as const },                            // 演示不等真人：超时落 default（as const 保住字面量类型）
                    timeout: askTimeout,
                })
                if (choice === 'reject') return { decision: 'deny', reason: 'human rejected' }
                if (choice === 'reject-always') {                                    // 这次拒绝 + 记住：下次直接拒
                    persist.set(probe.tool, { decision: choice })
                    return { decision: 'deny', reason: 'human rejected (remembered)' }
                }
                if (choice === 'always') persist.set(probe.tool, { decision: choice })   // always → durable 记录：下次直接放行（userland 的事）
                return { decision: 'allow' }
            } }),
        )
    }
    subscribe(instance)

    try {
        instance.use(route)                               // 首个 instance 挂 route（Tab 切重建的实例在 ConfigChange 里挂，见上）

        if (input.switchTo) await instance.emit('ConfigChange', { name: 'agent', to: input.switchTo })   // 演示 Tab 切
        const answer = await instance.run(input.task ?? 'fix the bug', { onEvent: event => input.onEvent?.(event) })
        // 存回 instance 当前归属的键：open(id) 按 key 解析 spec（subagents[id] ?? coder），键和模式要一致，否则 resume 拿错 spec
        manager.save(sessionKey, instance)
        return { text: answer.text, agent: instance.name }
    } finally {
        // when 句柄错误路径收口：body 中途抛错也不留野订阅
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
