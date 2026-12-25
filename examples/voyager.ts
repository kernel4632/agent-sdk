/*
 Voyager — 终身学习：curriculum + 技能库（store.log 带向量化器）+ iterative prompting + self-verify。
 每轮：explorer 提任务 → coder 写码 → verifier 自验 → 验过入库；until 技能数达标或轮数用完。
 对应 plan「16 架构覆盖」：Voyager = store.log({embedder}), repeat, for 静态展开。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, repeat, integerAtLeast } from '@kernel4632/agent-sdk'   // 建 agent、flow、带 embedder 的 log 技能库、until 循环、入参整数边界检查
import { model } from './model.js'                           // 共用模型配置

export const voyager = flow('voyager', async context => {
    const input = context.input as { curriculum?: string[]; goal?: number; iterations?: number; query?: string }   // 边界收窄一次
    // 边界检查：iterations 直接进 repeat 的 times，传 0 / 小数会让 repeat 抛「times 必须是不小于 1 的整数」而不点名 voyager（在 body 开头拦）
    if (input.iterations !== undefined) integerAtLeast(input.iterations, 'voyager: iterations')
    // 技能库：log 带向量化器，search 走 embedding 相似度（Voyager 技能检索的形状）
    const skills = store.log('voyager-skills', {
        scope: 'task',
        embedder: { embed: async text => [text.length % 7, text.length % 5, text.length % 3] },   // 演示用假向量；真实换 embedding 服务
    })
    // 提案者：看 curriculum + 技能库，提下一个任务
    const explorer = agent('explorer').model(model)
        .system('Propose the next task given curriculum and skill library. Answer with a one-line task.')
        .recall('none')
    // 编码者：为提案任务写最小代码
    const coder = agent('coder').model(model)
        .system('Write minimal code for the task. Answer with code only.')
        .recall('none')
    // 自验者：验代码是否完成任务，验过才入技能库
    const verifier = agent('verifier').model(model)
        .system('Verify the code does the task. Answer verified or not.')
        .recall('none')

    const goal = input.goal ?? 2
    // iterative prompting：提案 → 写码 → 自验 → 入库；task 返回技能数是否达标，until 直接认它（times 是轮数保险丝）
    await repeat(async () => {
        const proposal = (await explorer.run({
            curriculum: input.curriculum ?? [],
            skills: skills.snapshot().map(e => e.value),
        })).text
        const code = (await coder.run(proposal)).text
        const verdict = (await verifier.run({ task: proposal, code })).text
        // 整串判定：includes('verified') 会被 'not verified' / 'unverified' 骗过；假模型的回复契约就是整串 'verified'（见文件末尾 reply）
        if (/^\s*verified\s*$/i.test(verdict)) skills.append({ task: proposal, code, verified: true })
        return skills.snapshot().length >= goal
    }, { times: input.iterations ?? 4, until: ok => ok })

    return { skills: skills.snapshot(), search: skills.search(input.query ?? 'task', { topK: 3 }) }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ curriculum: ['minecraft'], goal: 1, iterations: 2, query: 'task' })
export const reply = (system: string) => {
    if (/Propose the next task/.test(system)) return { text: 'mine stone' }        // explorer 提案
    if (/Write minimal code/.test(system)) return { text: 'function mine(){}' }    // coder 写码
    if (/Verify the code/.test(system)) return { text: 'verified' }                // verifier 自验：验过才入库
    return undefined
}
