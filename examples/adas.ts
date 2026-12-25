/*
 ADAS — Meta Agent Search：meta agent 写候选 agent 蓝图（JSON）→ 两轮反思 → 验证集评估 →
 错误修复最多 5 轮 → 归档 → archive 条件化下一轮。
 关键证明：blueprint.deserialize(candidate).run(tasks)——蓝图是运行时值，agent 设计 agent，闭环跑通。
 运行：scripts/run-examples.ts 统一跑（假服务对 meta / reflect / repair 回一份候选蓝图 JSON）；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, repeat, blueprint, IR_VERSION, integerAtLeast } from '@kernel4632/agent-sdk'   // 建 agent、flow、log/json store、修复重试、蓝图反序列化、IR 版本号、入参整数边界检查
import type { Answer } from '@kernel4632/agent-sdk'                       // run 返回的 Answer 类型（评分取 steps）
import { z } from 'zod'                                       // archive schema
import { model } from './model.js'                            // 共用模型配置

const Spec = z.json()                                          // 蓝图 JSON：结构由 candidate 自己声明

export const adas = flow('adas', async context => {
    const input = context.input as { domain?: string; framework?: string; tasks?: string[]; iterations?: number }   // 边界收窄一次
    // 归档：候选蓝图 + 分数，下一轮 meta 读它当上下文
    const archive = store.log('adas-archive', { scope: 'global', schema: z.object({ blueprint: Spec, score: z.number() }) })
    // 本轮评估结果：修复循环的 until 读它定蓝图是否跑通
    const evalResult = store.json('adas-eval', { scope: 'task', default: { ok: false, score: 0 } })

    // 元 agent：读归档，设计新候选 agent，产出完整蓝图 JSON
    const meta = agent('meta').model(model)
        .system('Design a new agent as a blueprint spec. Read the archive. '
            + 'Propose something novel. Output complete blueprint JSON.')
        .recall('none')
    const reflect = agent('reflect').model(model)   // 反思 agent：评候选蓝图的新颖性和正确性，产出修订版（跑两轮）
        .system('Reflect on novelty and correctness. Revise. Output blueprint JSON.')
        .recall('none')
    const repair = agent('repair').model(model)   // 修复 agent：按执行错误修候选蓝图
        .system('Fix the blueprint given the execution error. Output blueprint JSON.')
        .recall('none')

    const iterations = input.iterations ?? 1
    // 边界检查：iterations 是外层设计-反思-评估轮数，小数静默少跑几轮（2.5 只跑 2 轮）、0 / 负数 / NaN 静默 0 轮空归档返回
    integerAtLeast(iterations, 'adas: iterations')
    // repeat 的 times 是重试语义（第一次成功就返回），迭代轮数用普通 for——每轮都是完整的一轮设计-反思-评估
    for (let round = 0; round < iterations; round++) {
        evalResult.save({ ok: false, score: 0 })                           // 每轮重置：内层 until 读它决定退出
        // .run() 返回 Answer，meta / reflect / repair 输出蓝图 JSON 文本，flow body 解析
        let candidate = JSON.parse(
            (await meta.run({ archive: archive.snapshot(), domain: input.domain, framework: input.framework })).text,
        )
        for (let pass = 0; pass < 2; pass++) candidate = JSON.parse((await reflect.run(candidate)).text)

        // 评估 + 修复循环，最多 5 轮，until 读 store
        await repeat(async () => {
            try {
                const candidatePlan = blueprint.deserialize(JSON.stringify(candidate))   // candidate 是对象，deserialize 只收 JSON 字符串
                const out = await candidatePlan.run(input.tasks)                         // 蓝图是运行时值，重放即执行
                // 分数口径：有 steps 用 steps，否则 Number 兜 0（重放的产出是最后一个 run 节点的 Answer）
                const score = typeof out === 'object' && out !== null && 'steps' in out ? (out as Answer).steps : Number(out) || 0
                evalResult.save({ ok: true, score })                          // ok=true 让内层 until 退出
            } catch (e) {
                // 跑挂了就修：repair 产新 candidate，下轮再评估
                candidate = JSON.parse((await repair.run({ blueprint: candidate, error: String(e) })).text)
                evalResult.save({ ok: false, score: 0 })                       // 失败这轮记 0 分，until 不退出，下轮继续修
            }
        }, { times: 5, until: () => evalResult.load().ok === true })    // 给了 default，load() 恒有值

        // 断言候选蓝图真的被执行过：5 轮修复都没跑通就大声失败，不静默归档 0 分（run-examples 的 ✔ 不再沉默）
        if (!evalResult.load().ok) throw new Error('adas: 候选蓝图经 5 轮修复仍未执行成功')

        archive.append({ blueprint: candidate, score: evalResult.load().score })
    }

    return {
        best: archive.sample(1, { orderBy: 'score' })[0]?.value,
        archive: archive.snapshot(), rounds: archive.snapshot().length,
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
// iterations >1 轮：外层 for 真迭代两轮
export const demoInput = () => ({ domain: 'web', framework: '@kernel4632/agent-sdk', tasks: ['t1'], iterations: 2 })

// meta / reflect / repair 的回复：一份能 deserialize + run 的候选蓝图 JSON（baseURL 指向假服务，蓝图里的 worker 真跑）
const candidateBlueprint = (baseURL: string) => JSON.stringify({
    kind: 'blueprint', version: IR_VERSION, name: 'candidate',
    nodes: [
        {
            id: 'a1', kind: 'agent',
            spec: { name: 'candidate-worker', model: { model: 'mock', baseURL, apiKey: 'test', protocol: 'chat' } },
        },
        { id: 'r1', kind: 'run', agent: 'candidate-worker', input: 'do the task' },
    ],
    edges: [],
})

export const reply = (system: string, context: { baseURL: string }) =>
    /Design a new agent|Reflect on novelty|Fix the blueprint/.test(system)
        ? { text: candidateBlueprint(context.baseURL) } : undefined
