/*
 spawn——独立根：把任务当独立根放出去跑，不阻塞调用方，拿回 Handle（promise + cancel + events）。

 调用示例：
   import { spawn, agent } from '@kernel4632/agent-sdk'

   const worker = agent('worker').model({ model: 'claude-sonnet-4-5' })  // 示例 agent：每根跑它
   const h = spawn(() => worker.run({ intentId: 't1' }))                 // 1 个独立根
   await h.promise                                                         // 等结果
   h.cancel()                                                              // 取消：promise 以 Cancelled 拒绝

   const workers = spawn(8, async () => worker.run('go'), { limit: 8 })    // n 个独立根，limit 有界并发
   await Promise.all(workers.map(w => w.promise))

   // 子 agent 事件流回父（subagent 增量报告）+ boomerang：
   const sessions = { patch: (event: unknown) => console.log(event) }     // 父侧消费者（示例：记 session）
   const result = await spawn(child => worker.run('fix it', { onEvent: child.emit }), {
     onEvent: event => sessions.patch(event),   // 事件实时流回父
     session: { history: [] },                  // child session 配置，task 从 child.session 拿
     sync: true,                                // sync：spawn 直接返回 Promise<结果>（Roo new_task boomerang）
   })

   // sync 的取消：cancel() 挂在返回的 promise 上，不用再拿句柄——
   // n 根取消全部（取消的根占位 undefined，整批照常收结果），单根取消该根（promise 以 Cancelled 拒绝）：
   const doWork = async (child: { signal: AbortSignal }) => `done: ${child.signal.aborted}`
   const p = spawn(3, async child => doWork(child), { sync: true })
   p.cancel()                                   // 随时可取消
   const results = await p                      // (string | undefined)[]：取消的根占 undefined

 语义：
   - task 第一个参数是 child 上下文 { emit, signal, session }：
     emit(event) 推一个事件回父（进 opts.onEvent，也进 handle.events）；
     signal 是 cancel() 的 AbortSignal，长任务自己查它中途退出；
     session 每根浅拷贝一份给 task（child.session），spawn 不解释，供 task 自己构造 child agent
     （如 Agent.from(spec, { history: child.session?.history })）：n 根各拿各的副本，
     顶层字段互不影响，嵌套对象共享（permissions 引擎实例本来就是共享状态）；不传还是 undefined。
   - sync：boomerang——单根回结果本身；n 根回全部结果（自己取消的根占位 undefined，
     不拖垮整批；真失败照样整批拒绝）。返回的 promise 挂 cancel()（n 根取消全部、
     单根取消该根），不用再拿句柄。
   - limit 按每次 spawn 调用有界：spawn(n, task, { limit }) 的 n 个根共享一个有界信号量
     （本文件手写的 semaphore：满了排队、结束把坑直接交给队首——被叫醒者接管，计数不动，
     limit 严格守住）。不用 p-limit：spawn 是唯一使用者，用到的只有"排队 + 按序转交"，
     十几行覆盖，少一个依赖。limit 必须是 ≥ 1 的整数（和 n 同形状，不是整数抛清晰错误）。
   - cancel()：还没开跑（在 limit 后排队）的根 → 不跑，promise 直接以 Cancelled 拒绝；
     已开跑的根 → abort signal + promise 立即以 Cancelled 拒绝，task 靠 signal 协作退出。
   - 句柄被丢弃（没人 await promise）也安全：promise 出生时就挂了一个空 catch，拒绝不再是"未处理"，进程不死；显式 await h.promise 照样收到错误。
   - mode 隐式的正典在 agent.ts 文件头（spawn(task) 出来 = subagent，agent.run() 直接 = primary，没有 .mode()）。
   - flow 记录：一次 spawn 调用记一个 spawn 节点（count = 根数），每个根跑出的内部结构
     经 forkRecording 挂到该节点下；flow body 外调用 recordNode 返回 undefined，跳过记录。

 跨文件契约：
   - Handle 类型来自 types.ts：{ promise, cancel(), events }。
   - eventStream 住 utils/event-stream.ts，Handle.events 用它。
   - Cancelled 错误来自 utils/errors.ts：cancel() 让 promise 以它收场，
     repeat / flow body 用 isCancelled 判断"被取消了"。
   - recordNode / forkRecording 来自 utils/recording.ts（注册表叶子，flow.ts 顶层装实现）：蓝图记录。
*/

import type { Handle } from './types.js'                         // 公共句柄类型 { promise, cancel, events }（types.ts 是类型根）
import { eventStream } from './utils/event-stream.js'             // Handle.events 的事件流（队列 + 异步迭代器）
import { recordNode, forkRecording } from './utils/recording.js'  // 蓝图记录：spawn 记一个节点，子根结构挂它下面
import { Cancelled, isCancelled } from './utils/errors.js'        // cancel() 让 promise 以它拒绝；repeat / flow body 判"被取消了"
import { integerAtLeast } from './utils/integer-at-least.js'     // 整数边界校验（n / limit，和 repeat 的 times、store 的 topK / n 共用一份）

// --- 有界信号量：limit 满了排队，结束把坑转交给队首（FIFO） ---

type Semaphore = <T>(task: () => Promise<T>) => Promise<T>

function semaphore(limit: number): Semaphore {
    let active = 0                                      // 占坑数：正在跑的 + 坑已转交还没起跑的
    const waiting: (() => void)[] = []                  // 等坑的人（按排队顺序），一人一个 resolver
    return async function run<T>(task: () => Promise<T>): Promise<T> {
        // 满了排队等醒：醒来时坑已由前一个跑完的人转交（active 不动），只有没等过的才计数。
        // 这样 active 在"一个结束、下一个起跑"之间不掉坑，同步补位不会超发 limit。
        if (active >= limit) await new Promise<void>(resolve => waiting.push(resolve))
        else active++                                   // 没排队：直接拿到坑，计数
        try {
            return await task()
        } finally {
            const next = waiting.shift()                // 坑位移交给队首等待者
            if (next) next()                            // 转交：active 不动（这个坑直接归下一位）
            else active--                               // 没人在等：真正释放一个坑
        }
    }
}

// --- 放一个根 ---
function runChild<T>(
    task: SpawnTask<T>, opts: SpawnOpts, slots: Semaphore, parentId: string | undefined,
): Handle<T, SpawnEvent> {
    const controller = new AbortController()         // cancel() 拉它；signal 挂到 child 上下文
    const stream = eventStream<SpawnEvent>()         // 父可见的事件流
    let cancelled = false

    // 推一个事件：记进事件流，父留了 onEvent 回调就实时流过去
    const emit = (event: SpawnEvent) => {
        stream.push(event)
        opts.onEvent?.(event)
    }

    // 排队进信号量：limit 满了就排队；轮到才发现已取消 → 不跑，直接拒
    const work = slots(async (): Promise<T> => {
        if (cancelled) throw new Cancelled()           // 排队时被取消：不跑
        // session 每根浅拷贝：n 根顶层字段互不影响（嵌套对象共享，见文件头）
        const child = { emit, signal: controller.signal, session: opts.session ? { ...opts.session } : undefined }
        // 这个根跑出的结构挂到 spawn 节点下；parentId 缺省 = 不在记录中（recordNode 没拿到会话），
        // forkRecording 内部查会话直接跑 task，行为相同。
        const result = forkRecording(parentId, () => task(child))
        // forkRecording 诚实返回 unknown（记录注册表不知道 task 的泛型 T），运行时值就是 task(child) 的返回；cast 收口这一处边界
        return result as T | Promise<T>
    })

    // cancel 先于完成发生 → promise 立即以 Cancelled 拒绝（race 的另一边）。
    // 先声明后赋值：executor 同步执行，下一行 Promise 构造完 rejectCancel 必已赋值（cancel() 之后才读，拿得到）
    let rejectCancel: (error: Error) => void
    const cancelPromise = new Promise<never>((_, reject) => { rejectCancel = reject })
    const promise = Promise.race([work, cancelPromise])
    // 句柄被丢弃也安全（和 when.ts 同一手）：空 catch 挂在派生 promise 上，拒绝不再是"未处理"、进程不死；
    // 空 catch 在派生 promise 上，h.promise 本身照样拒绝，显式 await h.promise 收得到错误。
    promise.catch(() => {})
    // work 落定后关事件流：handle.events 的 for await 能正常结束（排队的事件先排空再结束）
    void work.then(() => stream.close(), () => stream.close())

    return {
        promise,
        cancel: () => {
            if (cancelled) return                        // 已取消：幂等
            cancelled = true
            controller.abort(new Cancelled())           // 通知协作任务：尽快停
            rejectCancel(new Cancelled())               // race 这边：promise 立即拒绝，不等 task 收尾
            stream.close()                             // 取消即关流：被取消的根之后的 emit 不再送父（流断了就是断了，父侧靠 promise 的 Cancelled 收场）
        },
        events: stream.iterable,
    }
}

// --- 公开 API：单根 / n 根 / sync boomerang ---

/** 把任务放成独立根：不阻塞调用方。四种调用形——
 *  spawn(task, opts?) 单根 → Handle（promise + cancel + events）；
 *  spawn(n, task, opts?) n 根 → Handle[]；
 *  spawn(task, { sync: true }) boomerang → Promise<结果>（挂 cancel()）；
 *  spawn(n, task, { sync: true }) boomerang → Promise<结果[]>（挂 cancel()，自己取消的根占 undefined）。
 * opts 四字段：limit 有界并发（满了排队，FIFO）；sync 直接回结果不句柄；
 * onEvent 子 agent 事件（text-delta / tool-call）实时流回父；session 子会话配置，每根浅拷贝一份给 task（child.session）。 */
export function spawn<T>(n: number, task: SpawnTask<T>, opts: SpawnOpts & { sync: true }):
    Promise<(T | undefined)[]> & { cancel(): void }
export function spawn<T>(n: number, task: SpawnTask<T>, opts?: SpawnOpts): Handle<T, SpawnEvent>[]
export function spawn<T>(task: SpawnTask<T>, opts: SpawnOpts & { sync: true }): Promise<T> & { cancel(): void }
export function spawn<T>(task: SpawnTask<T>, opts?: SpawnOpts): Handle<T, SpawnEvent>
export function spawn<T>(
    first: number | SpawnTask<T>,
    second?: SpawnTask<T> | SpawnOpts,
    third?: SpawnOpts,
): Handle<T, SpawnEvent>[] | Handle<T, SpawnEvent>
    | (Promise<T> & { cancel(): void })
    | (Promise<(T | undefined)[]> & { cancel(): void }) {
    const task = typeof first === 'number' ? (second as SpawnTask<T>) : first   // 两种调用形，统一取出 task
    const opts = (typeof first === 'number' ? third : (second as SpawnOpts | undefined)) ?? {}   // 两种调用形取 opts：给了 n 时 opts 在第三参
    const count = typeof first === 'number' ? first : 1                     // 单根也按 1 算，记录形状一致

    // 边界检查：入口抛清晰错误（和 repeat 的 times 同形状，共用 utils 的 integerAtLeast；先检查再记录）。
    // spawn(3) 漏 task：second 是 undefined，cast 静默吞掉，第一个根进信号量后才炸「task is not a function」——
    // 错误离调用现场远，IR 还先记了一个 spawn 节点。当场拦下。
    if (typeof task !== 'function') throw new Error('spawn: task 必须是函数（spawn(n, task) 缺了第二参？）')
    // n 必须是 ≥ 1 的整数：小数（2.5）Array.from 只跑 2 根、IR 却记 2.5；Infinity 直接裸 RangeError
    //（Array.from length 超限）；NaN / 0 / 负数调用方拿不到任何信号——全拦。要多少根给多少整数。
    if (typeof first === 'number') integerAtLeast(first, 'spawn: n')
    // limit 同形状：NaN / 0 时所有人永远排队；小数 / Infinity 进 IR 记成对不上的数。
    if (opts.limit !== undefined) integerAtLeast(opts.limit, 'spawn: limit')

    // flow 记录：一次 spawn 一个节点；count 是根数，limit 原样记；
    // || undefined：IR 只记 true 不记 false（和 flow.ts 的 hasInput、repeat.ts 的 until / fallback 同纪律），
    // false 写进去只会让 IR 多一堆冗余字段
    const node = { kind: 'spawn' as const, count, limit: opts.limit, sync: opts.sync || undefined }
    const parentId = recordNode(node)                          // 记 spawn 节点；flow 外给 undefined，子结构不挂父
    // 每次 spawn 调用自己的信号量；不限并发 = Infinity
    const slots = semaphore(opts.limit ?? Infinity)
    const handles = Array.from({ length: count }, () => runChild(task, opts, slots, parentId))   // 放 count 个根进信号量，各拿一个句柄

    // sync：boomerang，结果直接回来；返回的 promise 挂 cancel()（sync 不给单独句柄）。
    // n 根：等全部——自己取消的根占位 undefined，不拖垮整批；真失败照样整批拒绝；cancel() 取消全部根。
    // 单根：结果本身，cancel() 取消该根，取消 / 失败照旧拒绝。
    if (opts.sync) {
        if (typeof first === 'number') {
            const all = Promise.all(handles.map(h => h.promise.catch(error => {
                if (isCancelled(error)) return undefined               // 取消的根：占位 undefined
                throw error                                           // 真失败：整批拒绝
            })))
            // 句柄被丢弃也安全（和 runChild 的 promise.catch 同一手）：空 catch 挂在 Promise.all 派生 promise 上，
            // 拒绝不再是"未处理"、进程不死；返回的 promise 本身照样拒绝，显式 await 收得到错误。
            all.catch(() => {})
            return Object.assign(all, {
                cancel: () => {
                    for (const h of handles) {
                        h.cancel()
                    }
                },
            })
        }
        const single = handles[0]
        return Object.assign(single.promise, { cancel: () => single.cancel() })
    }
    return typeof first === 'number' ? handles : handles[0]         // 非 sync：n 根给 Handle 数组，单根给 Handle
}

// --- 类型（放业务后面：打开文件先读调用示例和 spawn 函数；完整形状从 types.ts 转出口） ---

// 子 agent 的流式事件（text-delta / tool-call 等），形状随 agent-core Callbacks
export type SpawnEvent = { type?: string; [field: string]: unknown }

export type ChildSession = {            // child session 配置：不传继承父；spawn 不解释，透传给 task
    history?: unknown[]                   // 子会话历史，空数组 = fresh
    permissions?: unknown                 // 子 agent 的 permissions 引擎实例
    model?: unknown                       // 子 agent 的模型配置
    agentId?: string
    agentType?: string                    // 如模型选的 subagent_type
    isolation?: 'worktree'                // 隔离级别，worktree = 独立 git worktree
}

export type SpawnOpts = {
    limit?: number                        // 有界并发：种群大时不爆
    onEvent?: (event: SpawnEvent) => void // 子 agent 的 text-delta / tool-call 流回父
    session?: ChildSession
    sync?: boolean                        // true → spawn 直接返回 Promise<结果>（boomerang）
}

export type SpawnChild = {
    emit: (event: SpawnEvent) => void     // 推一个事件回父
    signal: AbortSignal                   // cancel() 会 abort 它；长任务自己查着退出
    session: ChildSession | undefined     // opts.session 原样透传
}

export type SpawnTask<T> = (child: SpawnChild) => T | Promise<T>