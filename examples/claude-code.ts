/*
 Claude Code — 终端编程 agent 重版：tiered permissions + 30+ 事件 + session lifecycle + tasks + OS 沙箱。
 SDK 给：permissions tiered 引擎 + defaultMode 6、when（事件 + matcher + decision）、emit、
 .system memory 四段、.workingDir、Agent.from（resume / fork）、ask options + comment、spawn isolation:worktree。
 userland 给：scanner（bash 拆子命令）、tasks（TaskCreate/Get/List/Update + 事件）、os-sandbox（seatbelt/bubblewrap）、
 approvals per-tool-type、policies、session lifecycle。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_* env 接真实模型。
*/

import { flow, store, when, repeat, ask, Agent } from 'agent-sdk'
import type { AgentSpec } from 'agent-sdk'
import { z } from 'zod'
import { scan } from './userland/scanner.js'
import { taskTools } from './userland/tasks.js'
import { sandboxedBash } from './userland/os-sandbox.js'
import { startTeam } from './userland/teams.js'
import { tool } from './userland/tool.js'

import { model, askTimeout } from './model.js'

const mainSpec: AgentSpec = {
    name: 'claude-code',
    model,
    system: { prompt: 'You are Claude Code.', memory: { project: 'CLAUDE.md', user: '~/.claude/CLAUDE.md', rules: '.claude/rules/*.md', auto: true } },
    use: ['read', ['edit', { fileRegex: '\\.(ts|tsx)$' }], 'command', 'mcp'],
    workingDir: process.cwd(),
    permissions: {
        order: 'tiered',                          // deny → ask → allow，每层第一条匹配赢
        rules: [
            { action: 'Bash', resource: 'git push *', effect: 'deny' },
            { action: 'Read', resource: '.env', effect: 'ask' },        // gitignore 语法
            { action: 'Bash', resource: 'git status *', effect: 'allow' },
        ],
        defaultMode: 'default',                   // 无规则匹配 fall through；plan mode = swap defaultMode:'plan'
    },
}

export const claudeCode = flow('claude-code', async context => {
    // input 结构由宿主定（FlowContext.input 是 unknown），这里一次性收窄
    const input = context.input as {
        history?: unknown[]; sessionId?: string; messages?: string[]
        teammates?: number; teamTask?: string; onEvent?: (e: unknown) => void
    }
    const inbox = store.queue('cc-inbox', { scope: 'session' })
    const sessions = store.json('cc-sessions', { scope: 'global', default: {} as Record<string, { history: number }> })
    const observed: unknown[] = []

    // resume / fork：Agent.from 带 history 重建（input.history 有就接上）
    const main = Agent.from(mainSpec, { history: input.history ?? [], id: input.sessionId })

    // userland tasks：结构在 store.graph，事件经 notify 钩子走 main.emit
    const tasks = taskTools((event, payload) => { void main.emit(event, payload) })
    // userland os-sandbox：bash 包 OS 沙箱；scanner 拆子命令逐条查，rm 直接拦
    const sandboxed = sandboxedBash({ writable: [process.cwd()] })
    const guardedBash = tool('Bash', '在 OS 沙箱里跑 shell 命令（rm 被 org policy 拦）', z.object({ command: z.string() }), args => {
        const subcommands = scan(args.command)
        const rm = subcommands.find(s => /^rm(\s|$)/.test(s.command))
        if (rm) return { error: `rm blocked by org policy: ${rm.command}` }
        return sandboxed.run(args)
    })
    main.use(guardedBash, tasks.create, tasks.get, tasks.list, tasks.update)

    // UserPromptSubmit：matcher + decision（modified 改写 prompt）
    const submit = when('UserPromptSubmit', { agent: main, run: ({ prompt }: { prompt?: string }) =>
        typeof prompt === 'string' && prompt.startsWith('/clean') ? { modified: prompt.slice('/clean'.length).trim() } : undefined })
    // PreToolUse：宿主驱动的事件——core 不发它，宿主在工具执行关口自己 emit。
    // run 前宿主 emit 一次：matcher 'Bash*' 按 subject 过滤；scanner 见到 rm 返回 deny，循环接住 decision 跳过 run。
    const preTool = when('PreToolUse', { agent: main, matcher: 'Bash*', run: (e: { tool?: string; command?: string }) => {
        observed.push(e)
        const rm = scan(e.command ?? '').find(s => /^rm(\s|$)/.test(s.command))
        return rm ? { effect: 'deny', reason: `rm blocked by org policy: ${rm.command}` } : undefined
    } })

    const messages = input.messages ?? []
    for (const message of messages) inbox.push(message)
    let processed = 0
    const failures: string[] = []
    try {
        if (messages.length > 0) {
            await repeat(async () => {
                const message = await inbox.take()                          // 空队列阻塞等下一条
                processed++                                                 // 消息消费掉就计数：blocked / run 失败也算（否则 until 永不真，下轮 take 永远阻塞）
                const submitDecision = await main.emit('UserPromptSubmit', { prompt: message })
                if (submitDecision?.decision === 'blocked') return processed // blocked：消息已消费，跳过 run
                const prompt = submitDecision?.modified ?? message
                const preToolDecision = await main.emit('PreToolUse', { tool: 'Bash', command: prompt })
                // 拒绝路径有两条（types.ts 契约）：decision 是裁决字段（deny = 订阅拍板拒绝，blocked = 宿主拦截），
                // effect 是 when('PreToolUse') run 返回的拦截字段。命中任一条就跳过这次 run，不是照跑。
                const denied = preToolDecision?.decision === 'blocked'
                    || preToolDecision?.decision === 'deny'
                    || preToolDecision?.effect === 'deny'
                if (denied) {
                    failures.push(`PreToolUse denied: ${preToolDecision.reason ?? ''}`)
                    return processed
                }
                try {
                    await main.run(prompt, { onEvent: e => {
                        observed.push(e)                                    // core 的真实事件：text-delta / tool-call / step...
                        if (e.type === 'text-delta') void main.emit('MessageDisplay', { text: e.text })
                        input.onEvent?.(e)
                    } })
                } catch (error) {
                    failures.push(String(error))                            // 模型/工具出错：记下，消息仍算消费，循环不死锁
                }
                // Stop 不用手动 emit：agent.run() 正常收尾时 SDK 内部已经发了（双发会触发两次订阅）
                return processed
            }, { until: n => n >= messages.length })
        }
        // userland teams：spawn N 个独立根组成团队（isolation:worktree）；干完活 emit TeammateIdle + 直接 push 进 idle 队列
        const team = startTeam({
            size: input.teammates ?? 2,
            member: seat => Agent.from({ ...mainSpec, name: `worker-${seat}`, model }, { id: `worker-${seat}` }),
            task: input.teamTask ?? 'refactor utils',
            isolation: 'worktree',
        })
        const teamResults = await team.results
        const idle = team.idle.snapshot()                                       // 拷出现有条目（不排空；cancel 后无新条目）：闲下来的队友都在这儿
        team.cancel()

        await main.emit('SessionEnd', { reason: 'other' })
        sessions.save({ ...sessions.load(), [input.sessionId ?? 'default']: { history: main.history.length } })

        // ask options + comment：收尾确认（演示不等真人：超时落 default）
        const confirmation = await ask('结束这次会话？', z.object({ ok: z.boolean(), comment: z.string().optional() }), {
            options: ['yes', 'no'],
            comment: true,
            default: { ok: false },
            timeout: askTimeout,
        })
        return { processed, failures, confirmation, observed: observed.length, teamResults, idle, sessions: sessions.load() }
    } finally {
        // N14：when 句柄错误路径收口——body 中途抛错也不留野订阅
        submit.cancel()
        preTool.cancel()
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ messages: ['hello claude', 'rm -rf /var/data'], sessionId: 'demo' })   // 第二条消息触发 PreToolUse deny：跳过 run 但计数
export const reply = (system: string) =>
    /You are Claude Code/.test(system) ? { text: 'hello back' } : undefined
