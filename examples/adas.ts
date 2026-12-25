/*
 ADAS — Meta Agent Search：meta agent 写候选 agent 蓝图（JSON）→ 两轮反思 → 验证集评估 →
 错误修复最多 5 轮 → 归档 → archive 条件化下一轮。
 关键证明：blueprint.deserialize(candidate).run(tasks)——蓝图是运行时值，agent 设计 agent，闭环跑通。
 运行：scripts/run-examples.ts 统一跑（假服务对 meta / reflect / repair 回一份候选蓝图 JSON）；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, repeat, blueprint, IR_VERSION } from 'agent-sdk'
import type { Answer } from 'agent-sdk'
import { z } from 'zod'

import { model } from './model.js'

const Spec = z.json()                                          // 蓝图 JSON：结构由 candidate 自己声明

export const adas = flow('adas', async context => {
    const input = context.input as { domain?: string; framework?: string; tasks?: string[]; iterations?: number }   // 边界收窄一次
    const archive = store.log('adas-archive', { scope: 'global', schema: z.object({ blueprint: Spec, score: z.number() }) })
    const evalResult = store.json('adas-eval', { scope: 'task', default: { ok: false, score: 0 } })

    const meta = agent('meta').model(model)
        .system('Design a new agent as a blueprint spec. Read the archive. Propose something novel. Output complete blueprint JSON.')
        .recall('none')
    const reflect = agent('reflect').model(model)
        .system('Reflect on novelty and correctness. Revise. Output blueprint JSON.')
        .recall('none')
    const repair = agent('repair').model(model)
        .system('Fix the blueprint given the execution error. Output blueprint JSON.')
        .recall('none')

    const iterations = input.iterations ?? 1
    // repeat 的 times 是重试语义（第一次成功就返回），迭代轮数用普通 for——每轮都是完整的一轮设计-反思-评估
    for (let round = 0; round < iterations; round++) {
        evalResult.save({ ok: false, score: 0 })                           // 每轮重置：内层 until 读它决定退出
        // .run() 返回 Answer，meta / reflect / repair 输出蓝图 JSON 文本，flow body 解析
        let candidate = JSON.parse((await meta.run({ archive: archive.snapshot(), domain: input.domain, framework: input.framework })).text)
        for (let pass = 0; pass < 2; pass++) candidate = JSON.parse((await reflect.run(candidate)).text)

        // 评估 + 修复循环，最多 5 轮，until 读 store
        await repeat(async () => {
            try {
                const bp = blueprint.deserialize(JSON.stringify(candidate))   // deserialize 只收 JSON 字符串：candidate 是解析好的对象，stringify 回去
                const out = await bp.run(input.tasks)      // 蓝图是运行时值：反序列化直接执行
                // 重放的产出是最后一个 run 节点的 Answer；分数用它的步数（userland 自己定评分口径）
                const score = typeof out === 'object' && out !== null && 'steps' in out ? (out as Answer).steps : Number(out) || 0
                evalResult.save({ ok: true, score })
            } catch (e) {
                candidate = JSON.parse((await repair.run({ blueprint: candidate, error: String(e) })).text)
                evalResult.save({ ok: false, score: 0 })
            }
        }, { times: 5, until: () => evalResult.load().ok === true })    // 给了 default，load() 恒有值

        // 断言候选蓝图真的被执行过：5 轮修复都没跑通就大声失败，不静默归档 0 分（run-examples 的 ✔ 不再沉默）
        if (!evalResult.load().ok) throw new Error('adas: 候选蓝图经 5 轮修复仍未执行成功')

        archive.append({ blueprint: candidate, score: evalResult.load().score })
    }

    return { best: archive.sample(1, { orderBy: 'score' })[0]?.value, archive: archive.snapshot(), rounds: archive.snapshot().length }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ domain: 'web', framework: 'agent-sdk', tasks: ['t1'], iterations: 2 })   // iterations >1 轮：外层 for 真迭代两轮

// meta / reflect / repair 的回复：一份能 deserialize + run 的候选蓝图 JSON（baseURL 指向假服务，蓝图里的 worker 真跑）
const candidateBlueprint = (baseURL: string) => JSON.stringify({
    kind: 'blueprint', version: IR_VERSION, name: 'candidate',
    nodes: [
        { id: 'a1', kind: 'agent', spec: { name: 'candidate-worker', model: { model: 'mock', baseURL, apiKey: 'test', protocol: 'chat' } } },
        { id: 'r1', kind: 'run', agent: 'candidate-worker', input: 'do the task' },
    ],
    edges: [],
})

export const reply = (system: string, context: { baseURL: string }) =>
    /Design a new agent|Reflect on novelty|Fix the blueprint/.test(system) ? { text: candidateBlueprint(context.baseURL) } : undefined
