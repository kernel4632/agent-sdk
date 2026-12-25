/*
 spawn——独立根：把任务当独立根放出去跑，不阻塞调用方，拿回 Handle（promise + cancel + events）。

 调用示例：
   const h = spawn(() => worker.run({ intentId: id }))        // 1 个独立根
   await h.promise                                            // 等结果
   h.cancel()                                                 // 取消：promise 以 Cancelled 拒绝

   const workers = spawn(8, async () => { ...任务... }, { limit: 8 })  // n 个独立根，limit 有界并发
   await Promise.all(workers.map(w => w.promise))

   // 子 agent 事件流回父（subagent 增量报告）+ boomerang：
   const result = await spawn(child => agent.run(task, { onEvent: child.emit }), {
     onEvent: event => sessions.patch(event),   // 事件实时流回父
     session: { history: [] },                  // child session 配置，task 从 child.session 拿
     sync: true,                                // sync：spawn 直接返回 Promise<结果>（Roo new_task boomerang）
   })

   // sync 的取消：cancel() 挂在返回的 promise 上，不用再拿句柄——
   // n 根取消全部（取消的根占位 undefined，整批照常收结果），单根取消该根（promise 以 Cancelled 拒绝）：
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
     十几行覆盖，少一个依赖。limit 必须 ≥ 1（小于抛清晰错误，和 repeat 的 times 同形状）。
   - cancel()：还没开跑（在 limit 后排队）的根 → 不跑，promise 直接以 Cancelled 拒绝；
     已开跑的根 → abort signal + promise 立即以 Cancelled 拒绝，task 靠 signal 协作退出。
   - handle.promise 必须 await 或 catch，否则任务失败会变成 unhandled rejection。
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

import type { Handle } from './types.js'
import { eventStream } from './utils/event-stream.js'
import { recordNode, forkRecording } from './utils/recording.js'
import { Cancelled, isCancelled } from './utils/errors.js'

// --- 类型 ---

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
    task: SpawnTask<T>, opts: SpawnOpts, sem: Semaphore, parentId: string | undefined,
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
    const work = sem(async (): Promise<T> => {
        if (cancelled) throw new Cancelled()           // 排队时被取消：不跑
        // session 每根浅拷贝：n 根顶层字段互不影响（嵌套对象共享，见文件头）
        const child = { emit, signal: controller.signal, session: opts.session ? { ...opts.session } : undefined }
        // flow 记录中：这个根跑出的结构挂到 spawn 节点下；不在记录中：直接跑
        const result = parentId ? forkRecording(parentId, () => task(child)) : task(child)
        return result as T | Promise<T>
    })

    // cancel 先于完成发生 → promise 立即以 Cancelled 拒绝（race 的另一边）
    let rejectCancel: (error: Error) => void
    const cancelPromise = new Promise<never>((_, reject) => { rejectCancel = reject })
    const promise = Promise.race([work, cancelPromise])
    // work 落定后关事件流：handle.events 的 for await 能正常结束（排队的事件先排空再结束）
    void work.then(() => stream.close(), () => stream.close())

    return {
        promise,
        cancel: () => {
            if (cancelled) return                        // 已取消：幂等
            cancelled = true
            controller.abort(new Cancelled())           // 通知协作任务：尽快停
            rejectCancel(new Cancelled())               // race 这边：promise 立即拒绝，不等 task 收尾
            stream.close()
        },
        events: stream.iterable,
    }
}

// --- 公开 API：单根 / n 根 / sync boomerang ---

/** 把任务放成独立根：不阻塞调用方。四种调用形——
 *  spawn(task, opts?) 单根 → Handle（promise + cancel + events）；
 *  spawn(n, task, opts?) n 根 → Handle[]；
 *  spawn(task, { sync: true }) boomerang → Promise&lt;结果&gt;（挂 cancel()）；
 *  spawn(n, task, { sync: true }) boomerang → Promise&lt;结果[]&gt;（挂 cancel()，自己取消的根占 undefined）。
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
    const opts = (typeof first === 'number' ? third : (second as SpawnOpts | undefined)) ?? {}
    const count = typeof first === 'number' ? first : 1                     // 单根也按 1 算，记录形状一致

    // 边界检查：入口抛清晰错误（和 repeat 的 times 同形状，先检查再记录）。
    // n < 1（含 NaN）：根数为零或负，Array.from length 会炸或给空数组，调用方拿不到任何信号——直接拦。
    if (typeof first === 'number' && !(first >= 1)) throw new Error(`spawn: n 必须 ≥ 1（收到 ${first}）`)
    // limit < 1（含 NaN）时所有人永远排队——同样入口拦。
    if (opts.limit !== undefined && !(opts.limit >= 1)) throw new Error(`spawn: limit 必须 ≥ 1（收到 ${opts.limit}）`)

    // flow 记录：一次 spawn 一个节点；count 是根数，limit / sync 原样记
    const node = { kind: 'spawn' as const, count, limit: opts.limit, sync: opts.sync }
    const parentId = recordNode(node)
    // 每次 spawn 调用自己的信号量；不限并发 = Infinity
    const sem = semaphore(opts.limit ?? Infinity)
    const handles = Array.from({ length: count }, () => runChild(task, opts, sem, parentId))

    // sync：boomerang，结果直接回来；返回的 promise 挂 cancel()（sync 不给单独句柄）。
    // n 根：等全部——自己取消的根占位 undefined，不拖垮整批；真失败照样整批拒绝；cancel() 取消全部根。
    // 单根：结果本身，cancel() 取消该根，取消 / 失败照旧拒绝。
    if (opts.sync) {
        if (typeof first === 'number') {
            const all = Promise.all(handles.map(h => h.promise.catch(error => {
                if (isCancelled(error)) return undefined               // 取消的根：占位 undefined
                throw error                                           // 真失败：整批拒绝
            })))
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