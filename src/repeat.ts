/*
 repeat——循环 + 重试：反复跑 task，按条件（until）、次数（times）或无限（都不给）退出，
 全失败时 fallback 兜底。编排层用它取代 agent-core 的 Config.retry（"吃掉 .retry"）。

 调用示例：
   import { repeat, store, agent } from '@kernel4632/agent-sdk'

   const inbox = store.queue('inbox')
   const worker = agent('worker').model({ model: 'claude-sonnet-4-5' })

   // 无限消息循环（Roo / Claude Code）：什么都不给，每轮成功也进下一轮，
   // 循环只靠 take() 阻塞或进程结束停。repeat 不自带 agent：worker 实例自己建好再跑
   await repeat(async () => {
     const message = await inbox.take()
     await worker.run(message)
   })

   // 循环直到条件真（零参谓词也能传给 until）：take 空队列挂起等 push，取到就干活；
   // 干完一轮 until 看队列空了（活派完）就收工
   const frontier = store.queue('frontier')
   await repeat(async () => {
     const id = await frontier.take()
     await worker.run({ intentId: id })
   }, { until: () => frontier.empty() })

   // 重试契约：最多 times 次，第一次成功就返回；全失败 fallback 兜底（可以写 store）
   const activity = store.log('activity')
   await repeat(() => worker.run({ intentId: 'fix-42' }), {
     times: 2,
     fallback: error => activity.append({ kind: 'error', intentId: 'fix-42', error: String(error) }),
   })

   // until + times 一起用：最多 times 次，条件满足就提前退出
   const evalResult = store.json('eval', { default: { ok: false } })
   await repeat(() => worker.run('next intent'), { times: 5, until: () => evalResult.load().ok })

 语义（task 的参数是第几次尝试，从 1 开始）：
   - 给了 until：循环直到条件真，那轮的结果返回；until 一直不真且 times 用完（全程没出错）
     → 返回最后一次成功的结果，不报错。
   - 没给 until、给了 times：重试契约（吃掉 agent-core 的 .retry）——第一次成功就返回；
     失败重试到 times 用完；最后一轮仍失败 → 给了 fallback 返回 fallback 的结果，
     没给就把原错误原样抛出。
   - 没给 until、没给 times：无限循环——每轮成功也进下一轮（消息循环），失败也无限重试。
   - NonRetryable（permissions deny 这类）：跳过剩余重试，原样抛给 flow；fallback 不接它。
     这条语义定义在 utils/errors.ts，repeat 照它执行。
   - until 自己抛错也算这轮失败，走重试 / fallback 路径。
   - flow 记录：一次 repeat 调用记一个 repeat 节点（times / until 有无 / fallback 有无），
     每轮 task 跑出的结构经 forkRecording 挂到该节点下；flow body 外调用跳过记录。

 跨文件契约：
   - NonRetryable / isNonRetryable 来自 utils/errors.ts（fallback 接不接 NonRetryable 以它为准）。
   - recordNode / forkRecording 来自 utils/recording.ts（注册表叶子，flow.ts 顶层装实现）：蓝图记录。
*/

import { recordNode, forkRecording } from './utils/recording.js'   // 蓝图记录：repeat 节点 + 每轮结构挂它下面
import { isNonRetryable } from './utils/errors.js'                 // NonRetryable 判定：fallback 接不接以它为准
import { integerAtLeast } from './utils/integer-at-least.js'      // 整数边界校验（和 spawn 的 n / limit、store 的 topK / n 共用一份）

export type RepeatOpts<T, R = T> = {
    until?: (result: T) => boolean            // 循环直到条件真；零参谓词 () => boolean 也能传
    times?: number                            // 给了 = 重试契约的上限（≥ 1 的整数）；没给且没 until = 无限循环
    fallback?: (error: unknown, attempt: number) => R | Promise<R>  // 全失败兜底（NonRetryable 除外）
}

/**
  * 反复跑 task：until 条件真即返回；times 是重试上限（第一次成功就返回）；
  * 都不给就是无限消息循环；全失败 fallback 兜底。
  * @param task 每轮跑的任务，参数是第几次尝试（从 1 开始）
  * @param opts until / times / fallback，见文件头语义
  * @returns 成功那轮的结果；全失败走 fallback 时是 fallback 的结果
  */
export async function repeat<T, R = T>(
    task: (attempt: number) => T | Promise<T>,
    opts: RepeatOpts<T, R> = {},
): Promise<T | R> {
    // 边界检查：times 必须是 ≥ 1 的整数。小数（2.5）跑整 2 轮、IR 却记 2.5，对不上；
    // Infinity 进 IR 变 null；NaN / 0 一轮不跑返回 undefined 是撒谎——入口拦下，无限循环用"不给 times"表达。
    if (opts.times !== undefined) integerAtLeast(opts.times, 'repeat: times')
    // 没给 times：无限循环（退出靠 until 或 task 抛错，见文件头）；有限 / 无限决定的单一来源
    const infinite = opts.times === undefined
    // 循环上限：有限 = 给的次数，无限 = Infinity（! ：有限分支 opts.times 必非 undefined，TS7 不认别名收窄）
    const times = infinite ? Infinity : opts.times!
    let last: T | undefined                   // 最后一次成功的结果：times 用完又没出错时返回它

    // flow 记录：一个 repeat 节点；until / fallback 是闭包进不了 JSON，只记"有无"；
    // times 和循环决定同源（infinite）：无限不记 times，IR 里缺 times = 无限循环
    const node = {
        kind: 'repeat' as const, times: infinite ? undefined : opts.times,
        until: opts.until ? true : undefined, fallback: opts.fallback ? true : undefined,
    }
    const repeatId = recordNode(node)

    // 跑一轮：这轮结构挂到 repeat 节点下；repeatId 缺省 = 不在记录中（recordNode 没拿到会话），
    // forkRecording 内部查会话直接跑 task。
    // forkRecording 诚实返回 unknown（记录注册表不知道 task 的泛型 T），运行时值就是 task(attempt) 的返回；
    // cast 收口这一处边界（和 spawn.ts 的 runChild 同口径）。
    const attemptOnce = (attempt: number): T | Promise<T> => forkRecording(repeatId, () => task(attempt)) as T

    for (let attempt = 1; attempt <= times; attempt++) {
        try {
            const result = await attemptOnce(attempt)               // 跑一轮
            if (opts.until) {
                if (opts.until(result)) return result                 // 条件真：返回
                last = result                                         // 条件不真：记下结果，进下一轮
            } else if (infinite) {
                last = result                                         // 无限循环（消息循环）：成功也进下一轮，不悄然结束
            } else {
                return result                                         // 重试契约：第一次成功就返回
            }
        } catch (error) {
            // NonRetryable：跳过剩余重试，原样抛给 flow（fallback 不接，语义定义在 utils/errors.ts）
            if (isNonRetryable(error)) throw error
            if (attempt < times) continue                           // 还有尝试次数：重试，错误吃掉
            if (opts.fallback) return opts.fallback(error, attempt) // 全失败：fallback 兜底
            throw error                                             // 没 fallback：原错误原样抛出
        }
    }
    // 走到这里必已赋值：times ≥ 1 至少跑一轮；能循环到这里说明给了 until 且每轮都不真（真了早 return），
    // 每轮成功都记了 last——as T 吸收 last 声明处的 undefined
    return last as T
}