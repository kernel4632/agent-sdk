/*
 pipeline — 流水线：A → B → C 顺序流程，前一步的输出是后一步的输入。
 对应 plan「16 架构覆盖」：流水线 = agent 顺序。
 运行：scripts/run-examples.ts 统一跑；或设 SDK_BASE_URL / SDK_API_KEY / SDK_MODEL 后直接跑。
*/

import { agent, flow } from '@kernel4632/agent-sdk'                      // SDK 两个主体：建 agent、flow 编排
import { model } from './model.js'                           // 共用模型配置（env 指模型服务）

export const pipeline = flow('pipeline', async context => {
    const input = context.input as { text?: string }              // 边界收窄一次：input 结构由宿主定
    // A：把输入摘要成一句话
    const summarizer = agent('summarizer').model(model)
        .system('Summarize the input in one sentence.')
        .recall('none')
    // B：把摘要翻译成中文
    const translator = agent('translator').model(model)
        .system('Translate the summary to Chinese.')
        .recall('none')
    // C：审校译文
    const reviewer = agent('reviewer').model(model)
        .system('Check the translation. Output final or point out issues.')
        .recall('none')
    const summary = await summarizer.run(input.text)                       // A：摘要
    const translated = await translator.run(summary.text)                 // B：翻译摘要
    const reviewed = await reviewer.run(translated.text)                   // C：审校
    return { summary: summary.text, translated: translated.text, final: reviewed.text }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ text: 'summarize this long text' })
export const reply = (system: string) => {
    if (/Summarize the input/.test(system)) return { text: 'summary' }
    if (/Translate the summary/.test(system)) return { text: '翻译好了' }
    if (/Check the translation/.test(system)) return { text: 'final ok' }
    return undefined
}
