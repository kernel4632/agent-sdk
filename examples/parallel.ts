/*
 parallel — 扇出扇入：A → (B1 ∥ B2 ∥ B3) → C。
 三个 drafter 并行抢风格队列（spawn + queue），critic 收拢挑最好。
 对应 plan「16 架构覆盖」：扇出扇入 = Promise.all / spawn。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_BASE_URL / SDK_API_KEY / SDK_MODEL 后直接跑。
*/

import { agent, flow, store, spawn } from 'agent-sdk'

import { model } from './model.js'

export const parallel = flow('parallel', async context => {
    const input = context.input as { topic?: string }            // 边界收窄一次：input 结构由宿主定
    const styles = store.queue('parallel-styles', { scope: 'task' })
    styles.pushAll(['formal', 'casual', 'terse'])             // 三种风格排队等着被抢
    // 扇出：3 个独立根并行，各自 take 一种风格写稿
    const handles = spawn(3, async () => {
        const style = await styles.take()                     // 空队列阻塞等；这里一开始就有三条
        const drafter = agent(`drafter-${style}`).model(model).system(`Write a greeting in ${style} style.`).recall('none')
        return (await drafter.run(input.topic)).text
    }, { limit: 3 })
    const drafts = await Promise.all(handles.map(h => h.promise))
    // 扇入：critic 收拢三稿挑最好的
    const critic = agent('critic').model(model).system('Pick the best answer. One line reason.').recall('none')
    const picked = await critic.run(drafts.map((text, i) => `${i + 1}. ${text}`).join('\n'))
    return { drafts, picked: picked.text }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ topic: 'greetings' })
export const reply = (system: string) => {
    if (/Write a greeting in/.test(system)) return { text: 'greeting' }
    if (/Pick the best answer/.test(system)) return { text: 'formal wins' }
    return undefined
}
