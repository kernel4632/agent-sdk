/*
 EvoAgent / DGM — 演化种群：种子 population → 每代选择（sample 取最高分）→ 变异（agent 产新 spec）
 → judge 直接评变异 spec → 入库；直到每代凑满 size 个或轮数用完。
 对应 plan「16 架构覆盖」：EvoAgent / DGM = store.log.sample, repeat；
 自我修改要重建能跑的实例（Agent.from）时看 opencode / claude-code 示例——这里只评分不跑变异体，不绕实例。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, repeat } from 'agent-sdk'
import { z } from 'zod'

import { model } from './model.js'

export const evolve = flow('evolve', async context => {
    const input = context.input as { size?: number; generations?: number }   // 边界收窄一次
    // 种群库：spec + 分数，sample(orderBy score) 是选择入口
    const population = store.log('evolve-population', {
        scope: 'task',
        schema: z.object({ id: z.string(), spec: z.any(), score: z.number() }),
    })
    const seed = agent('seed').model(model).system('Generate an agent spec as JSON: {name, system}.').recall('none')
    const judge = agent('judge').model(model).system('Score the agent 0-10. Answer with a number only.').recall('none')

    const size = input.size ?? 4
    const generations = input.generations ?? 2

    // 种子种群：spec 由 seed agent 产出，直接入库
    for (let i = 0; i < size; i++) {
        const spec = JSON.parse((await seed.run({ generation: 0, index: i })).text)
        population.append({ id: `g0-${i}`, spec, score: 0 })
    }

    for (let generation = 1; generation <= generations; generation++) {
        const mutant = agent(`mutant-g${generation}`).model(model).system('Mutate the spec: keep what works, change one thing. Output JSON spec.').recall('none')
        await repeat(async () => {
            const best = population.sample(1, { orderBy: 'score' })[0]           // 选择：取最高分
            // 上面的种子循环已入库 size 条（size 默认 4），best 必存在；唯一例外是宿主传 size: 0 库为空——退空 spec 让变异无中生有
            const parent = best ? best.value.spec : {}
            const mutated = JSON.parse((await mutant.run(parent)).text)
            // DGM 自我修改的入口：变异后的 spec 一次拼好（system 带变异标记），judge 直接评它——
            // 这轮只评分不跑变异体，Agent.from 重建实例是跑它时才需要的事
            const spec = { name: mutated.name ?? `agent-g${generation}`, system: `${mutated.system ?? ''} (mutated)`, model }
            const score = Number((await judge.run(spec)).text) || 0             // 评分
            population.append({ id: `g${generation}-${population.snapshot().length}`, spec: mutated, score })
            return population.snapshot().filter(e => e.value.id.startsWith(`g${generation}-`)).length
        }, {
            times: Math.max(1, size * 3),    // size 0 时兜底 1（repeat 拒 times < 1）：空 spec 变异照跑一轮
            until: n => n >= size,           // 每代凑满 size 个就换下一代
        })
    }

    return { best: population.sample(1, { orderBy: 'score' })[0]?.value, population: population.snapshot().map(e => e.value) }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ size: 2, generations: 1 })
export const reply = (system: string) => {
    if (/Generate an agent spec|Mutate the spec/.test(system)) return { text: '{"name":"agent-x","system":"you are agent-x"}' }   // seed / mutant：同一份 spec JSON
    if (/Score the agent/.test(system)) return { text: '7' }                                                                           // judge 评分
    return undefined
}
