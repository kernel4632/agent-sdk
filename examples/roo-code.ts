/*
 Roo Code — VSCode 扩展编程 agent：mode = 用户切换的助手 profile（Code / Architect / Ask / Debug / Orchestrator），
 切 mode 共享 history（.swap()），groups + fileRegex → permissions rules，new_task 同步 boomerang（spawn sync），
 when(file) AGENTS.md 重载，blueprint source round-trip，checkpoint 在 edit 前 git commit（userland）。
 运行：scripts/run-examples.ts 统一跑（会给 roo 建临时 git 仓库当 workdir）；或设 SDK_* env 接真实模型。
*/

import { flow, store, when, spawn, repeat, Agent } from '@kernel4632/agent-sdk'   // flow 编排、json/queue store、AGENTS.md 重载、new_task boomerang、消息循环、Agent.from
import type { AgentSpec } from '@kernel4632/agent-sdk'                            // mode spec 纯数据类型
import { z } from 'zod'                                               // switch_mode / new_task parameters
import { join } from 'node:path'                                      // 拼 AGENTS.md 路径
import { checkpoint } from './userland/checkpoint.js'                 // userland 检查点（edit 前 git commit）
import type { Checkpoint } from './userland/checkpoint.js'            // 检查点记录类型
import { tool } from './userland/tool.js'                             // userland 工具薄包装
import { model } from './model.js'                                    // 共用模型配置（env 指模型服务）

// mode = agent：prompt + memory 四段 + groups（fileRegex 翻 permissions 规则）+ description（合并自 whenToUse）
const modeSpecs: Record<string, AgentSpec> = {
    code: {
        name: 'code',
        system: { prompt: 'role: everyday coding', memory: { project: 'AGENTS.md', rules: '.roo/rules-code/*.md' } },
        use: ['read', ['edit', { fileRegex: '^(?!.*(test|spec))\\.(js|ts)$' }], 'command', 'mcp'],
        // action 全等工具名（read 组展开成员是 'Read'），小写永远不命中
        permissions: { rules: [{ action: 'Read', resource: '*.env', effect: 'ask' }] },
        recall: 'far',
        description: 'Everyday coding: edits, file ops, refactoring, debugging.',
        source: '---\nslug: code\nrules: .roo/rules-code/*.md\n---\nEveryday coding mode.\n',   // 原始配置原文：蓝图 round-trip 逐字保留
    },
    architect: {
        name: 'architect',
        system: 'role: system design',
        recall: 'far',
        description: 'High-level design and planning without edits.',
    },
}

export const rooCode = flow('roo-code', async context => {
    // input 结构由宿主定（FlowContext.input 是 unknown），这里一次性收窄
    const input = context.input as { workdir?: string; messages?: string[]; onEvent?: (e: unknown) => void }
    const workdir = input.workdir ?? process.cwd()
    // 当前选中的 mode：switch_mode 存它，AGENTS.md 重载读它定换回哪个 spec
    const selectedMode = store.json('roo-mode', { scope: 'session', default: 'code' })
    const inbox = store.queue('roo-inbox', { scope: 'session' })                         // 消息收件箱：repeat 逐条 take 消费
    // code mode 起步；switch_mode 用 swap 原地换 spec（共享 history）
    // use 拷一份：Agent.from 的 spec 直接共享模板的 use 数组引用；拷一份让 instance 的 .use()
    // 换新数组时不碰模块级模板 modeSpecs，二跑起模板始终干净（claude-code.ts 同一纪律）
    const instance = Agent.from({ ...modeSpecs.code, model, use: [...(modeSpecs.code.use ?? [])] })
    // marks store：save 写进这里，log() 才非空（不传 marks 恒空）
    const checkpoints = store.json('roo-checkpoints', { scope: 'session', default: {} as Record<string, Checkpoint> })
    const marks = checkpoint(workdir, checkpoints)                   // userland：edit 前 git commit + store，restore = git checkout

    // 切 mode：整份换 spec（共享 history）。use 合并 mode 的工具集和 instance 当前 use：
    // swap 整份换 #spec，不并的话 instance.use 追加的 flow 工具 swap 后就丢；Set 去重：对象按引用、组名字符串按值。
    // 合并是单调的：mode 工具集只有追加没有"移除"语义——切过 code 后它的 read/edit/command/mcp 一直留在
    // instance.spec.use，之后切到别的 mode（architect 没 use 字段）也带着。
    // mode 可能是 modeSpecs 里没有的名字（switch_mode 收任意字符串）：兜底 code，和 newTask 同口径
    const swapMode = (mode: string) => {
        const spec = modeSpecs[mode] ?? modeSpecs.code
        // 合并 mode 工具和 flow 工具（instance 当前 use），Set 去重：对象按引用、组名字符串按值
        const use = [...new Set([...(spec.use ?? []), ...instance.spec.use ?? []])]
        instance.swap({ ...spec, model, use })
    }
    // switch_mode：共享 history 换 spec（普通对象工具）
    const switchMode = tool('switch_mode', 'Switch mode', z.object({ mode: z.string(), reason: z.string() }), ({ mode }) => {
        swapMode(mode)
        selectedMode.save(mode)
        return `switched to ${mode}`
    })
    // new_task：同步 boomerang，fresh context，等结果回来
    const newTask = tool('new_task', 'Delegate a fresh task to another mode and wait for its result',
        z.object({ prompt: z.string(), mode: z.string() }),
        ({ prompt, mode }) =>
            spawn(() => Agent.from({ ...modeSpecs[mode] ?? modeSpecs.code, model }).run(prompt),
                { sync: true, session: { history: [], agentType: mode } }))
    instance.use(switchMode, newTask)

    // AGENTS.md 变更重载：swap 回当前 mode 的 spec（文件源 + debounce）。load() 必有值：default 'code' 已给。
    const rulesFile = when(join(workdir, 'AGENTS.md'), {
        debounce: 500,
        agent: instance,
        run: () => swapMode(selectedMode.load()),
    })

    const messages = input.messages ?? []                            // 这次会话的全部消息（input 没给就当空，跳过循环）
    for (const message of messages) inbox.push(message)              // 逐条投进收件箱：repeat 靠 take 逐条消费
    let replies = 0                                                  // 已回复消息数：until 的循环条件靠它
    const failures: string[] = []                                    // 模型出错记录：进返回值
    try {
        if (messages.length > 0) {
            await repeat(async () => {
                const message = await inbox.take()                       // 空队列阻塞等下一条（Roo 消息循环的形状）
                replies++                                                 // 消息消费掉就计数：模型出错也算（否则 until 永不真，下轮 take 永远阻塞）
                // userland checkpoint：edit 前留退路。workdir 不是 git 仓库时 git 直接报错（checkpoint 文件头契约：
                // 调用方自己决定跳不跳），这里必须接住：不接的话 repeat 无限重试这轮，而消息已被 take() 消费掉，
                // 重试的 take() 在空队列上永久阻塞 → 整个 flow 挂死零信号。
                try {
                    marks.save(`before: ${message}`)
                } catch (error) {
                    failures.push(String(error))                         // checkpoint 失败也进 failures：循环照跑，由 until 决定何时收工
                }
                try {
                    await instance.run(message, { onEvent: input.onEvent })
                } catch (error) {
                    failures.push(String(error))                         // 模型出错：记下，循环不死锁
                }
                return replies
            }, { until: () => replies >= messages.length })
        }
        return { replies, failures, mode: selectedMode.load(), marks: marks.log().length }
    } finally {
        rulesFile.cancel()                                               // when 句柄错误路径收口：body 中途抛错也不留野订阅
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
// workdir = run-examples 建的临时 git 仓库（checkpoint 要）
export const demoInput = (context: { workdir: string }) => ({ messages: ['refactor utils'], workdir: context.workdir })
export const reply = (system: string) => {
    if (/role: everyday coding/.test(system)) return { text: 'refactored' }   // code mode
    if (/role: system design/.test(system)) return { text: 'designed' }       // architect mode
    return undefined
}
