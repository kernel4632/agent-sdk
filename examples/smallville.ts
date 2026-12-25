/*
 Smallville — 生成式智能体：记忆流（store.log）+ 反思（search 检索近期记忆）+ 层级规划（mayor 拆步骤）
 + spawn 城镇角色 + when(cron) 反思节拍。
 对应 plan「16 架构覆盖」：Smallville = store.log.search, store.json, spawn, when(cron), repeat。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, when, spawn } from '@kernel4632/agent-sdk'  // 建 agent、flow、log 记忆流、cron 反思节拍、spawn 城镇角色
import { model } from './model.js'                           // 共用模型配置（env 指模型服务）

export const smallville = flow('smallville', async context => {
    const input = context.input as { goal?: string; query?: string }   // 边界收窄一次
    const memory = store.log('smallville-memory', { scope: 'task' })          // 记忆流：append + search
    const plan = store.json('smallville-plan', { scope: 'task', default: { goal: '', steps: [] as string[] } })
    const mayor = agent('mayor').model(model).system('Hierarchical planning: break the goal into steps.').recall('far')
    const reflector = agent('reflector').model(model)
        .system('Reflect on recent memory: what happened, what to remember.')
        .recall('none')

    // 反思节拍：演示用每秒 cron（真实场景 '0 * * * * *' 每小时）；finally 收口取消，主体抛错也不留野定时器
    const tick = when('* * * * * *', { agent: mayor, run: at => { memory.append({ kind: 'tick', at }) } })
    try {
        // 层级规划：mayor 把目标拆成步骤，存进 plan
        const planAnswer = await mayor.run(input.goal)
        plan.save({ goal: input.goal ?? '', steps: [planAnswer.text] })

        // 3 个城镇角色并行行动（spawn + limit），各自照 plan 行事
        const roles = ['innkeeper', 'merchant', 'guard']
        let seat = 0
        const handles = spawn(3, async () => {
            const role = roles[seat++ % roles.length]   // limit 3 不排队：3 根同步依次进 task，seat++ 同步自增保每根拿到不同角色
            const townsperson = agent(role).model(model)
                .system(`You are a ${role} in Smallville. Act on the plan.`)
                .recall('none')
            return (await townsperson.run(plan.load())).text
        }, { limit: 3 })
        const actions = await Promise.all(handles.map(h => h.promise))

        // 记忆 + 反思：行动写进记忆流，检索近期记忆给 reflector，反思结果再入库
        memory.append(actions.map(text => ({ kind: 'action', role: 'townsfolk', text })))
        const recent = memory.search(input.query ?? 'plan', { topK: 3, recency: 0.5, relevance: 0.5 })
        const reflection = (await reflector.run({ recent })).text
        memory.append({ kind: 'reflection', text: reflection })
        return { plan: plan.load(), actions, reflection, memories: memory.snapshot().length }
    } finally {
        tick.cancel()
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ goal: 'throw a festival', query: 'plan' })
export const reply = (system: string) => {
    if (/Hierarchical planning/.test(system)) return { text: 'step: throw festival' }     // mayor 拆步骤
    if (/in Smallville\. Act on the plan/.test(system)) return { text: 'acted' }          // 城镇角色行动
    if (/Reflect on recent memory/.test(system)) return { text: 'remembered' }            // reflector 反思
    return undefined
}
