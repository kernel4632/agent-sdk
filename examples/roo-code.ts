/*
 Roo Code — VSCode 扩展编程 agent：mode = 用户切换的助手 profile（Code / Architect / Ask / Debug / Orchestrator），
 切 mode 共享 history（.swap()），groups + fileRegex → permissions rules，new_task 同步 boomerang（spawn sync），
 when(file) AGENTS.md 重载，blueprint source round-trip，checkpoint 在 edit 前 git commit（userland）。
 运行：scripts/run-examples.ts 统一跑（会给 roo 建临时 git 仓库当 workdir）；或设 SDK_* env 接真实模型。
*/

import { flow, store, when, spawn, repeat, Agent } from 'agent-sdk'
import type { AgentSpec } from 'agent-sdk'
import { z } from 'zod'
import { join } from 'node:path'
import { checkpoint } from './userland/checkpoint.js'
import type { Checkpoint } from './userland/checkpoint.js'
import { tool } from './userland/tool.js'

import { model } from './model.js'

// mode = agent：prompt + memory 四段 + groups（fileRegex 翻 permissions 规则）+ description（合并自 whenToUse）
const modeSpecs: Record<string, AgentSpec> = {
    code: {
        name: 'code',
        system: { prompt: 'role: everyday coding', memory: { project: 'AGENTS.md', rules: '.roo/rules-code/*.md' } },
        use: ['read', ['edit', { fileRegex: '^(?!.*(test|spec))\\.(js|ts)$' }], 'command', 'mcp'],
        permissions: { rules: [{ action: 'Read', resource: '*.env', effect: 'ask' }] },   // action 全等工具名（read 组展开成员是 'Read'），小写永远不命中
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
    const selectedMode = store.json('roo-mode', { scope: 'session', default: 'code' })
    const inbox = store.queue('roo-inbox', { scope: 'session' })
    const instance = Agent.from({ ...modeSpecs.code, model })
    // marks store：save 写进这里，log() 才非空（不传 marks 恒空）
    const checkpoints = store.json('roo-checkpoints', { scope: 'session', default: {} as Record<string, Checkpoint> })
    const marks = checkpoint(workdir, checkpoints)                   // userland：edit 前 git commit + store，restore = git checkout

    // switch_mode：共享 history 换 spec（普通对象工具）
    const switchMode = tool('switch_mode', 'Switch mode', z.object({ mode: z.string(), reason: z.string() }), ({ mode }) => {
        instance.swap({ ...modeSpecs[mode] ?? modeSpecs.code, model })
        selectedMode.save(mode)
        return `switched to ${mode}`
    })
    // new_task：同步 boomerang，fresh context，等结果回来
    const newTask = tool('new_task', 'Delegate a fresh task to another mode and wait for its result',
        z.object({ prompt: z.string(), mode: z.string() }),
        ({ prompt, mode }) =>
            spawn(() => Agent.from({ ...modeSpecs[mode] ?? modeSpecs.code, model }).run(prompt), { sync: true, session: { history: [], agentType: mode } }))
    instance.use(switchMode, newTask)

    // AGENTS.md 变更重载：swap 回当前 mode 的 spec（文件源 + debounce）。load() 必有值：default 'code' 已给。
    const rulesFile = when(join(workdir, 'AGENTS.md'), { debounce: 500, agent: instance, run: () => instance.swap({ ...modeSpecs[selectedMode.load()], model }) })

    const messages = input.messages ?? []
    for (const message of messages) inbox.push(message)
    let replies = 0
    const failures: string[] = []
    try {
        if (messages.length > 0) {
            await repeat(async () => {
                const message = await inbox.take()                       // 空队列阻塞等下一条（Roo 消息循环的形状）
                replies++                                                 // 消息消费掉就计数：模型出错也算（否则 until 永不真，下轮 take 永远阻塞）
                marks.save(`before: ${message}`)                         // userland checkpoint：edit 前留退路
                try {
                    await instance.run(message, { onEvent: input.onEvent })
                } catch (error) {
                    failures.push(String(error))                         // 模型出错：记下，循环不死锁
                }
                return replies
            }, { until: () => replies >= messages.length && inbox.empty() })
        }
        return { replies, failures, mode: selectedMode.load(), marks: marks.log().length }
    } finally {
        rulesFile.cancel()                                               // N14：when 句柄错误路径收口
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = (context: { workdir: string }) => ({ messages: ['refactor utils'], workdir: context.workdir })   // workdir = run-examples 建的临时 git 仓库（checkpoint 要）
export const reply = (system: string) => {
    if (/role: everyday coding/.test(system)) return { text: 'refactored' }   // code mode
    if (/role: system design/.test(system)) return { text: 'designed' }       // architect mode
    return undefined
}
