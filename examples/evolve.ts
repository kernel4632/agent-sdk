/*
 EvoAgent / DGM — 演化种群：种子 population → 每代选择（sample 取最高分）→ 变异（agent 产新 spec）
 → judge 直接评变异 spec → 入库；直到每代凑满 size 个或轮数用完。
 对应 plan「16 架构覆盖」：EvoAgent / DGM = store.log.sample, repeat；
 自我修改要重建能跑的实例（Agent.from）时看 opencode / claude-code 示例——这里只评分不跑变异体，不绕实例。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, repeat, integerAtLeast } from '@kernel4632/agent-sdk'   // 建 agent、flow、log 种群库（sample 选择）、世代循环、入参整数边界检查
import { z } from 'zod'                                      // 种群 schema
import { model } from './model.js'                           // 共用模型配置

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
    // 边界检查：size 会进 repeat 的 times（size * 3），小数会让 repeat 抛「times 必须是整数」——错误不点名 evolve 的 input，在这拦（min 0 = 非负）
    integerAtLeast(size, 'evolve: size', 0)
    const generations = input.generations ?? 2
    // 边界检查：generations 是演化轮数，小数静默少跑代数、NaN / 负数静默 0 代（只种子不变异）——和 size 同款在边界拦
    integerAtLeast(generations, 'evolve: generations', 0)

    // 种子种群：spec 由 seed agent 产出，直接入库
    for (let i = 0; i < size; i++) {
        const spec = JSON.parse((await seed.run({ generation: 0, index: i })).text)
        population.append({ id: `g0-${i}`, spec, score: 0 })
    }

    for (let generation = 1; generation <= generations; generation++) {
        const mutant = agent(`mutant-g${generation}`).model(model)
            .system('Mutate the spec: keep what works, change one thing. Output JSON spec.')
            .recall('none')
        let added = 0                                                // 这代新增个体数：id 编号和 until 计数用同一个，不拷 snapshot 数长度
        await repeat(async () => {
            const best = population.sample(1, { orderBy: 'score' })[0]           // 选择：取最高分
            // 上面的种子循环已入库 size 条（size 默认 4），best 必存在；唯一例外是宿主传 size: 0 库为空——退空 spec 让变异无中生有
            const parent = best ? best.value.spec : {}
            const mutated = JSON.parse((await mutant.run(parent)).text)
            // DGM 自我修改的入口：变异后的 spec 一次拼好（system 带变异标记），judge 直接评它——
            // 这轮只评分不跑变异体，Agent.from 重建实例是跑它时才需要的事
            // judge 只需 name + system 评分，model 不进评分输入——run 会把整个对象序列化成 JSON 进 prompt，
            // 带上 model 等于把 apiKey 原文送进模型上下文。入库的 spec 是 mutated，不含 model，不受影响。
            const spec = { name: mutated.name ?? `agent-g${generation}`, system: `${mutated.system ?? ''} (mutated)` }
            // 评分：模型没回纯数字（带解释文字 / JSON 壳）时 Number 给 NaN，|| 0 兜底，不毁 sample 排序
            const score = Number((await judge.run(spec)).text) || 0
            population.append({ id: `g${generation}-${++added}`, spec: mutated, score })
            return added                                             // 这代新增个体数：until 见它凑满 size 就结束这代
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
    // seed / mutant：同一份 spec JSON
    if (/Generate an agent spec|Mutate the spec/.test(system)) return { text: '{"name":"agent-x","system":"you are agent-x"}' }
    // judge 评分
    if (/Score the agent/.test(system)) return { text: '7' }
    return undefined
}
