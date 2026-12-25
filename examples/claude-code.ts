/*
 Claude Code — 终端编程 agent 重版：tiered permissions + 30+ 事件 + session lifecycle + tasks + OS 沙箱。
 SDK 给：permissions tiered 引擎 + defaultMode 6、when（事件 + matcher + decision）、emit、
 .system memory 四段、.workingDir、Agent.from（resume / fork）、ask options + comment、spawn isolation:worktree。
 userland 给：scanner（bash 拆子命令）、tasks（TaskCreate/Get/List/Update + 事件）、os-sandbox（seatbelt/bubblewrap）、
 approvals per-tool-type、policies、session lifecycle。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_* env 接真实模型。
*/

import { flow, store, when, repeat, ask, Agent } from '@kernel4632/agent-sdk'   // flow 编排、queue/json store、事件订阅、消息循环、审批问人、Agent.from
import type { AgentSpec } from '@kernel4632/agent-sdk'                           // mainSpec 纯数据类型
import { z } from 'zod'                                              // 工具 parameters
import { scan } from './userland/scanner.js'                         // userland bash 拆子命令扫描器
import { taskTools } from './userland/tasks.js'                      // userland 任务工具族（TaskCreate/Get/List/Update）
import { sandboxedBash } from './userland/os-sandbox.js'             // userland 沙箱 bash（seatbelt/bubblewrap）
import { startTeam } from './userland/teams.js'                      // userland 团队启动
import { tool } from './userland/tool.js'                            // userland 工具薄包装
import { model, askTimeout } from './model.js'                       // 共用模型配置 + ask 等人超时

const mainSpec: AgentSpec = {
    name: 'claude-code',
    model,
    system: {
        prompt: 'You are Claude Code.',
        memory: { project: 'CLAUDE.md', user: '~/.claude/CLAUDE.md', rules: '.claude/rules/*.md', auto: true },
    },
    use: ['read', ['edit', { fileRegex: '\\.(ts|tsx)$' }], 'command', 'mcp'],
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
        teammates?: number; teamTask?: string; onEvent?: (event: unknown) => void
    }
    const inbox = store.queue('cc-inbox', { scope: 'session' })                       // 消息收件箱：repeat 逐条 take 消费
    // 会话档案：sessionId → 消息条数（main.history 的长度），收尾时保存
    const sessions = store.json('cc-sessions', { scope: 'global', default: {} as Record<string, { messages: number }> })
    // 事件观察：PreToolUse 探针 + core onEvent 事件，长度进返回值
    const observed: unknown[] = []

    // resume / fork：Agent.from 带 history 重建（input.history 有就接上）。
    // mainSpec 是模块级模板：Agent.from 的 spec 直接共享模板的 use 数组引用；每跑一遍 body 现拷一份，
    // instance 的 .use() 换新数组时不碰 mainSpec，二跑起模板始终干净；team 成员共享这份拷贝。
    // workingDir 在这里每跑现读：mainSpec 是模块级常量，写 process.cwd() 会在 import 那一刻冻结，
    // 宿主改目录后再 import 时 memory 的 CLAUDE.md / .claude/rules 就锚在旧目录（roo-code.ts 同款：workdir 在 body 里读）。
    const spec: AgentSpec = { ...mainSpec, workingDir: process.cwd(), use: [...(mainSpec.use ?? [])] }
    const main = Agent.from(spec, { history: input.history ?? [], id: input.sessionId })

    // userland tasks：结构在 store.graph，事件经 notify 钩子走 main.emit
    const tasks = taskTools((event, payload) => { void main.emit(event, payload) })
    // userland os-sandbox：bash 包 OS 沙箱；scanner 拆子命令逐条查，rm 直接拦
    const sandboxed = sandboxedBash({ writable: [process.cwd()] })
    const guardedBash = tool('Bash', '在 OS 沙箱里跑 shell 命令（rm 被 org policy 拦）', z.object({ command: z.string() }), args => {
        const subcommands = scan(args.command)                              // 拆子命令逐条查
        const rm = subcommands.find(s => /^rm(\s|$)/.test(s.command))       // 找 rm 开头的第一个子命令
        if (rm) return { error: `rm blocked by org policy: ${rm.command}` } // 命中 rm：org policy 拦，返回错误给模型（不跑）
        return sandboxed.run(args)                                          // 没 rm：OS 沙箱里真跑
    })
    main.use(guardedBash, tasks.create, tasks.get, tasks.list, tasks.update)

    // UserPromptSubmit：matcher + decision（modified 改写 prompt）
    const submit = when('UserPromptSubmit', {
        agent: main,
        run: ({ prompt }: { prompt?: string }) => typeof prompt === 'string' && prompt.startsWith('/clean')
            ? { modified: prompt.slice('/clean'.length).trim() } : undefined,
    })
    // PreToolUse：宿主驱动的事件——core 不发它，宿主在工具执行关口自己 emit。
    // run 前宿主 emit 一次：matcher 'Bash*' 按 subject 过滤；scanner 见到 rm 返回 deny，循环接住 decision 跳过 run。
    const preTool = when('PreToolUse', { agent: main, matcher: 'Bash*', run: (event: { tool?: string; command?: string }) => {
        observed.push(event)                                                // PreToolUse 事件记进观察列表（条数进 flow 返回值）
        const rm = scan(event.command ?? '').find(s => /^rm(\s|$)/.test(s.command))   // 拆子命令找 rm 开头的第一个
        return rm ? { effect: 'deny', reason: `rm blocked by org policy: ${rm.command}` } : undefined
        // 命中 rm：返回 deny——effect 字段被主循环的 denied 检查消费（跳过这次 run）；没 rm：undefined 放行
    } })

    const messages = input.messages ?? []                            // 这次会话的全部消息（input 没给就当空，跳过循环）
    for (const message of messages) inbox.push(message)              // 逐条投进收件箱：repeat 靠 take 逐条消费
    let processed = 0                                                // 已消费消息数：until 的循环条件靠它
    const failures: string[] = []                                    // blocked / 模型 / 工具的失败记录：进返回值
    // team 挂 try 外：startTeam 是同步的（queue → spawn → return），中途不抛——唯一抛点是 startTeam 里的 store.queue('team-idle')，
    // 那时 spawn 还没跑、team 还是 undefined，finally 的 team?.cancel() 是 no-op，救不了。
    // 真风险在 await team.results reject（member.run 抛）：那时 team 已赋值，finally 的 team?.cancel() 才取消得了已 spawn 的根。
    let team: ReturnType<typeof startTeam> | undefined
    try {
        if (messages.length > 0) {
            await repeat(async () => {
                const message = await inbox.take()                          // 空队列阻塞等下一条
                // 消息消费掉就计数：blocked / run 失败也算（否则 until 永不真，下轮 take 永远阻塞）
                processed++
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
                    await main.run(prompt, { onEvent: event => {
                        observed.push(event)                                // core 的真实事件：text-delta / tool-call / step...
                        if (event.type === 'text-delta') void main.emit('MessageDisplay', { text: event.text })
                        input.onEvent?.(event)
                    } })
                } catch (error) {
                    failures.push(String(error))                            // 模型/工具出错：记下，消息仍算消费，循环不死锁
                }
                // Stop 不用手动 emit：agent.run() 正常收尾时 SDK 内部已经发了（双发会触发两次订阅）
                return processed
            }, { until: n => n >= messages.length })
        }
        // userland teams：spawn N 个独立根组成团队（isolation:worktree）；干完活 emit TeammateIdle + 直接 push 进 idle 队列
        team = startTeam({
            size: input.teammates ?? 2,
            // worker 拿 body 内那份 spec：main.use 追加的工具（guardedBash / tasks）队友也带上
            member: seat => Agent.from({ ...spec, name: `worker-${seat}` }, { id: `worker-${seat}` }),
            task: input.teamTask ?? 'refactor utils',
            isolation: 'worktree',
        })
        const teamResults = await team.results
        const idle = team.idle.snapshot()                                       // 拷出现有条目（不排空；cancel 后无新条目）：闲下来的队友都在这儿

        // reason 是 matcher 的 subject 字段（订阅方按它过滤）：这次退出不是 logout / 输入框退出这类具体类别，用 Claude Code 的兜底类别 'other'
        await main.emit('SessionEnd', { reason: 'other' })
        sessions.save({ ...sessions.load(), [input.sessionId ?? 'default']: { messages: main.history.length } })

        // ask options + comment：收尾确认（演示不等真人：超时落 default）。
        // schema 和 options 对齐：宿主把按钮值 'yes' / 'no' 原样给 ask.answer，enum 校验通过后 transform 成 boolean。
        const confirmation = await ask('结束这次会话？',
            z.object({ ok: z.enum(['yes', 'no']).transform(v => v === 'yes'), comment: z.string().optional() }), {
            options: ['yes', 'no'],
            comment: true,
            default: { ok: false },
            timeout: askTimeout,
        })
        return { processed, failures, confirmation, observed: observed.length, teamResults, idle, sessions: sessions.load() }
    } finally {
        // when 句柄 + team 错误路径收口：body 中途抛错也不留野订阅 / 野 spawn 根
        team?.cancel()
        submit.cancel()
        preTool.cancel()
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
// 第二条消息触发 PreToolUse deny：跳过 run 但计数
export const demoInput = () => ({ messages: ['hello claude', 'rm -rf /var/data'], sessionId: 'demo' })
export const reply = (system: string) =>
    /You are Claude Code/.test(system) ? { text: 'hello back' } : undefined
