/*
 when——唯一订阅 API：响应变化。四种源：store 变更 / 文件 / cron / 生命周期事件。

 调用示例：
   when(world, { debounce: 2000, initial: true, run: snap => planner.run(snap) })  // store 变更唤醒（debounce 2 秒）
   when(done, { run: async value => { if (value) await reporter.run(value) } })    // json store：run 拿到当前值
   when('/path/AGENTS.md', { debounce: 500, run: () => instance.swap(spec) })      // 文件变更
   when('0 8,20 * * *', { run: () => reflect.run({ tick: Date.now() }) })          // cron 定时
   when('PreToolUse', { agent: cc, matcher: 'Bash', run: e => ({ effect: 'deny', reason: 'rm blocked' }) })
                                                                                      // 生命周期事件：run 返回值就是 decision

   const h = when(world, { run })
   h.cancel()        // 取消订阅；h.promise 在订阅结束时 resolve；h.events 流出每次触发的 payload，run 抛的错也进流
   await h.ready     // 文件源：chokidar 布防完成（初始扫描完），此时写 / 删文件必被收到；其余源订阅后立即 resolve

 错误语义（examples/artex.ts 直接丢弃句柄，不能炸进程）：
   - run 抛错 → 这次订阅结束（停掉源），错误进两处：h.events（for await 的消费者直接看到
     Error 对象）和 h.promise（以该错误 reject）。四种源同一套 fire/fail；事件源订阅结束后
     还把错原样抛回 emit 方——decision 路径（agent.emit / bus.emit）也看得到。
   - 句柄被丢弃（没人 await promise）也安全：promise 出生时就挂了一个空 catch，
     拒绝不再是"未处理"，进程不死；显式 await h.promise 照样收到错误。
   - 丢句柄 ≠ 取消订阅：订阅会一直活着——store 一直盯着、事件源一直在 bus 上，run 随变更
     持续触发。要停：拿着句柄 cancel()，或让 run 抛一次错（抛错 = 订阅结束）。

 事件源是宿主驱动的：SDK 只在 run 生命周期里自动发少数几个——Stop / StopFailure /
 PermissionRequest / PermissionDenied（agent.ts 的 run 和 permissions 引擎）、Elicitation
 （ask 的卡片）。其余事件名（全集见 LIFECYCLE_EVENTS，如 SessionStart / PreToolUse /
 TaskCreated / ...）全靠宿主 / userland 用 agent.emit(name, payload) 发；when(事件名) 对它们一样有效，只是默认没人发。

 源的识别（source 是字符串时，三条规则依次判）：
   路径形状：/ . \ ~ 开头、含 \、或 Windows 盘符（C:/ 或 C:\）开头 → 文件路径（chokidar 监听 change / add / unlink）
   其余含空格 或 @ 开头           → cron 表达式（croner 校验，不合法直接抛；@daily 这类宏也收）
   其余                    → 生命周期事件名：必须在 LIFECYCLE_EVENTS 全集里
                             （types.ts 单一来源，类型从它推导），
                             拼错（'PreToolUsee'）立刻抛清晰错误，不静默当事件源

 文件源带 initial：订阅后立刻用当前内容跑一轮（payload 形状见 FilePayload，event 是 'init'）。

 跨文件契约：
   - 本文件导出 bus（生命周期事件总线）：agent.ts 的 emit(name, payload, instance) 必须调
     bus.emit(name, payload, instance)——按注册顺序串行跑匹配的订阅，第一个非 undefined 的 run 返回值就是 decision。
     bus 对 decision 诚实返回 unknown（各事件形状各异，SDK 不校验），收窄是 agent.ts emit 边界的职责。
   - store 实例须提供 onChange(cb) → off 和 snapshot()（payload 正典：types.ts 的 StoreHandle）；
     initial 跑第一轮用 load()（json 另有它）优先、snapshot() 兜底。name 必填（类型契约）：
     qualified 句柄名，IR 里的源标识。
   - Handle / Agent / LifecycleEvent / LIFECYCLE_EVENTS / WhenOpts 来自 types.ts（单一来源）；
      WhenHandle（Handle + ready 布防信号）定义在本文件，types.ts 转出口。
   - 文件源在 IR 里记的是路径字符串原样：重放文件源要求重放时该路径存在
      （绝对路径跨机器不移植，相对路径看重放进程的 cwd）。
   - eventStream（队列 + 异步迭代器）住 utils/event-stream.ts，spawn.ts 也 import 它。
   - matcher（通配符 / regex + subject 提取）住 utils/match.ts，agent.ts / permissions.ts 也用（数据一个来源）。
   - 记录（recordNode / recordAgent）来自 utils/recording.ts：一次 when 调用记一个 when 节点，
     store 源记成 { store: 句柄名 }，blueprint.ts 的 resolveStore 解析回 store 句柄；matcher 只记字符串（通配符）形：
      RegExp 在 flow 内直接抛（进不了 IR），flow 外原样用；
     agent 选项的实例经 recordAgent 登记（重放端按名字找得到实例）。重放靠记下的 agent 再驱动
      （run 回调丢成 agent.run(payload)，agent 过滤跟着重放）：
      没记 agent 的 when 节点重放抛清晰错——run 是闭包进不了 JSON，没 agent 就没驱动者（blueprint.ts）。
*/

import { watch } from 'chokidar'
import { Cron } from 'croner'
import { readFile } from 'node:fs/promises'
import { LIFECYCLE_EVENTS } from './types.js'   // 事件名全集（运行时校验用）；类型 LifecycleEvent 从它推导
import type { Agent, Handle, StoreHandle, WhenOpts, WhenSource } from './types.js'
import { eventStream } from './utils/event-stream.js'
import { matches } from './utils/match.js'
import { recordNode, recordAgent, isRecording } from './utils/recording.js'

// --- 生命周期事件总线：emit 方（agent.ts）和订阅方（when）在这里会合 ---

type Subscription = {
    name: string                    // 事件名
    agent?: Agent                   // 只响应这个 instance 的 emit
    matcher?: string | RegExp       // 按 subject 过滤（utils/match.ts 的 matches）
    run: (payload: unknown) => unknown  // 触发回调；返回值参与 decision 聚合
}

const subscriptions: Subscription[] = []    // 线性扫描就够：事件订阅只有几十个

export const bus = {
    /** 订阅生命周期事件，返回 off 函数 */
    on(subscription: Subscription): () => void {
        subscriptions.push(subscription)
        return () => {
            const index = subscriptions.indexOf(subscription)
            if (index >= 0) subscriptions.splice(index, 1)
        }
    },

    /**
      * 触发一次生命周期事件，由 agent.ts 的 emit 调用。
      * @param name 事件名（PreToolUse / SessionStart / ...）
      * @param payload 事件载荷，原样传给匹配订阅的 run
      * @param source 发出事件的 agent instance，供订阅的 agent 过滤
      * @returns 第一个非 undefined 的 run 返回值（decision）：形状由事件和 userland 订阅决定，SDK 不校验字段，
      *          所以诚实返回 unknown——收窄是 emit 方的边界（agent.ts 的 emit 收窄成 PermissionDecision | undefined）；
      *          没人匹配或都返回 undefined 则为 undefined
      */
    async emit(name: string, payload: unknown, source?: Agent): Promise<unknown> {
        let decision: unknown
        // 快照遍历：回调里取消自己或别人（off 会 splice 活数组）不会跳过下一个订阅
        for (const subscription of [...subscriptions]) {
            if (subscription.name !== name) continue                          // 事件名不对：跳过
            if (subscription.agent && subscription.agent !== source) continue // agent 过滤：只认这个 instance 的 emit
            if (subscription.matcher && !matches(subscription.matcher, payload)) continue
            const result = await subscription.run(payload)                    // 串行跑：decision 语义要有顺序
            // 第一个非 undefined 是 decision：形状由 userland 的 run 返回决定，SDK 不校验字段，emit 方按需收窄。
            // 后面的订阅照跑，但不再改 decision。
            if (decision === undefined && result !== undefined) decision = result
        }
        return decision
    },
}

// --- debounce：安静下来才动（when() 的静默期；唯一消费者是本文件，按"单一消费者回主体"内联在这） ---

/** debounce 包出来的函数：多一个 cancel()，丢掉还没到点的调用（when 停止订阅时用）。 */
interface Debounced<Args extends unknown[], Value> {
    (...args: Args): Value | void
    cancel(): void   // 清掉待执行的定时器，当前这次调用不受影响
}

/** 停手 wait 毫秒后执行一次；期间每次调用重新计时。适合"等变更稳定再处理"。 */
function debounce<Args extends unknown[], Value>(
    fn: (...args: Args) => Value,
    wait: number,
): Debounced<Args, Value> {
    let timer: ReturnType<typeof setTimeout> | undefined

    const wrapped = (...args: Args): void => {
        if (timer) clearTimeout(timer)              // 每次调用都把上一次计时掐掉，重新等安静
        timer = setTimeout(() => {
            timer = undefined
            fn(...args)                             // 安静期满，用最后一次的参数执行
        }, wait)
    }
    wrapped.cancel = () => {
        if (timer) clearTimeout(timer)              // 取消：到点的执行不再发生
        timer = undefined
    }
    return wrapped
}

// --- 源形状 ---

/** store 源的形状：四种 store 句柄的公共部分（types.ts 的 StoreHandle：name / scope / onChange / snapshot）。
 *  load 只有 json 另有，可选：initial 读当前值 load 优先、snapshot 兜底（snapshot 是 StoreHandle 契约，四种都有）。 */
export interface StoreLike extends StoreHandle {
    load?: () => unknown
}

/** when 的句柄：Handle 加 ready——文件源在 chokidar 初始扫描完成（布防完成）时 resolve，
 *  此时写 / 删文件必被收到（测试拿它替代 sleep 赌时间）；其余源订阅后立即 resolve。 */
export type WhenHandle<T = unknown> = Handle<unknown, T | Error> & { ready: Promise<void> }

/** 文件源 payload：event 是 'init'（initial）/ 'add' / 'change' / 'unlink'；content 读不出内容（unlink、或读取失败）时 undefined。
 *  定义单一来源，types.ts 转出口，调用方从 'agent-sdk' 进口。 */
export type FilePayload = { path: string; event: 'init' | 'add' | 'change' | 'unlink'; content: string | undefined }

// --- 源识别与四路订阅：when() 本体只管记录、状态表和 promise 收尾 ---

/** when() 认的四种订阅形状。 */
type SourceKind = 'store' | 'file' | 'cron' | 'event'

// 源识别（单一来源，三条规则依次判，见文件头）：非字符串 → store；路径形状（/ . \ ~ 开头、含 \、或 Windows 盘符）→ 文件；
// 含空格或 @ 开头 → cron；其余 → 生命周期事件名。路径形状先于 cron 判：含空格的 Windows / 类 Unix 路径不会误进 cron。
function identifySource(source: WhenSource): SourceKind {
    if (typeof source !== 'string') return 'store'
    // Windows 盘符路径（C:/notes.md、C:\notes.md）：盘符 + : 后跟 / 或 \，不判成事件名
    if (/^[A-Za-z]:[\\/]/.test(source)) return 'file'
    if (/^[/.\\~]/.test(source) || source.includes('\\')) return 'file'
    if (source.includes(' ') || source.startsWith('@')) return 'cron'
    return 'event'
}

// 订阅状态表：源分支和 cancel 都在这里读写。markReady / end / fail 由 when() 的 promise executor 同步赋值
// （executor 同步执行），源分支和 cancel 在那之后跑，用到时必已赋值——
// 声明处的 undefined cast 吸收这条边界，调用处没有 !。
type SubState = {
    stopped: boolean                                       // 订阅已结束：之后的残留触发（chokidar close 异步窗口 / 进行中的 emit）一律吞掉
    off: (() => void) | undefined                         // store / 事件订阅的拆除
    closeSource: (() => void) | undefined                 // 文件 watcher 关闭 / cron 停止
    cancelWait: () => void                                // debounce 定时器取消；不带 debounce 时是空操作
    markReady: () => void                                 // 布防信号：文件源由 chokidar ready 叫，其余源订阅后立即叫
    end: () => void                                       // promise 正常收尾 resolve（cancel）
    fail: (error: unknown) => void                        // run 抛错：停掉所有源再 reject
}

// 四路订阅共用：状态表（拆除 / 布防信号写回它）、触发电路（配了 debounce 就走它）、
// fire（跑一次 run，错误进流和 promise），加订阅要消费的三个 opts 字段（agent / matcher / initial，都与载荷类型 T 无关）。
type SubscribeContext = {
    sub: SubState
    trigger: (payload: unknown) => void
    fire: (payload: unknown) => Promise<unknown>
    opts: Pick<WhenOpts, 'agent' | 'matcher' | 'initial'>
}

// store 源：onChange 盯变更；initial 立刻用当前值跑一轮（load 优先（json），snapshot 兜底（StoreHandle 契约，四种句柄都有））。
// 分支调用不抽方法引用：load / snapshot 是句柄的方法，抽出来调用丢 this（手写句柄可能依赖它）。
function subscribeStore(source: StoreLike, context: SubscribeContext): void {
    const { opts, sub, trigger, fire } = context
    sub.off = source.onChange(payload => trigger(payload))                 // store 变更 → 触发
    sub.markReady()                                                        // 订阅即生效：立即布防
    if (opts.initial) fire(source.load ? source.load() : source.snapshot()).catch(error => sub.fail(error))
}

// 文件路径源：chokidar 监听 change / add / unlink；ignoreInitial 只关心订阅后的变更，不关心文件当前存在。
function subscribeFile(path: string, context: SubscribeContext): void {
    const { opts, sub, trigger } = context
    const watcher = watch(path, { ignoreInitial: true })
    // FSWatcher 'error' 没有监听者会直接抛炸进程（Node EventEmitter 语义），和"丢句柄 ≠ 炸进程"矛盾：
    // 挂上走统一失败路径——停掉订阅、错误进 events 流和 promise，显式 await h.promise 收得到。
    watcher.on('error', error => sub.fail(error))
    watcher.on('ready', () => sub.markReady())                             // chokidar 初始扫描完成 = 布防好：此时写 / 删文件必被收到
    const onFileEvent = async (event: FilePayload['event'], changed: string) => {
        // 顺手读当前内容。unlink 是文件已不在；change / add 也可能赶上文件读完前被删、无权限、
        // 路径变成目录这些失败，此时 content 为 undefined（utf8 读二进制不会失败，只会是乱码）
        const text = event === 'unlink' ? undefined : await readFile(changed, 'utf8').catch(() => undefined)
        trigger({ path: changed, event, content: text })
    }
    watcher.on('change', changed => onFileEvent('change', changed))
    watcher.on('add', changed => onFileEvent('add', changed))
    watcher.on('unlink', changed => onFileEvent('unlink', changed))
    if (opts.initial) onFileEvent('init', path)                            // initial：读当前内容跑一轮
    // close 失败吞掉有原因：订阅已在结束，watcher 的 close 错误没人接（挂成 unhandled 反而炸进程）。
    sub.closeSource = () => { watcher.close().catch(() => {}) }
}

// cron 源：croner 校验，不合法直接抛；@daily 这类宏也收。到点触发，payload 是触发时的时间戳。
// 带空格的相对文件名（'my notes.md'）会被误判成 cron：接住 Cron 构造失败，给事件源同款的文件指路。
function subscribeCron(expression: string, context: SubscribeContext): void {
    const { sub, trigger } = context
    let job: Cron
    try {
        job = new Cron(expression, () => trigger(Date.now()))
    } catch (error) {
        throw new Error(`when: '${expression}' 不是合法的 cron 表达式（带空格的相对文件名？想监听文件请加 ./ 前缀或绝对路径）；croner 原错误：${error}`)
    }
    sub.closeSource = () => job.stop()
    sub.markReady()                                                        // Cron 构造同步：立即布防
}

// 生命周期事件源：名字必须在 LIFECYCLE_EVENTS 全集里（types.ts 单一来源），拼错立刻抛清晰错误（不静默当事件源）。
function subscribeEvent(name: string, context: SubscribeContext): void {
    const { opts, sub, fire } = context
    // name 是 string：LIFECYCLE_EVENTS 是 readonly 字面量元组，includes 要加宽才认。
    if (!(LIFECYCLE_EVENTS as readonly string[]).includes(name)) {
        throw new Error(`when: '${name}' 不是生命周期事件名（拼错了？）；想监听文件请加 ./ 前缀或绝对路径，事件全集见 types.ts 的 LifecycleEvent`)
    }
    sub.markReady()                                                         // bus 订阅即生效：立即布防
    sub.off = bus.on({
        name,
        agent: opts.agent,
        matcher: opts.matcher,
        // 事件源和 store / 文件 / cron 走同一套 fire/fail：抛错订阅结束（off），错误进流和 promise；
        // 再把错抛回 bus——emit 方（decision 路径）也看到
        run: async payload => {
            try {
                return await fire(payload)
            } catch (error) {
                sub.fail(error)
                throw error
            }
        },
    })
}

/**
  * 订阅变化：store / 文件路径 / cron 表达式 / 生命周期事件名，四种源。
  * WhenOpts（订阅选项）定义在 types.ts，泛型 T 是 run 回调的 payload 类型，不写默认 unknown，要收窄写 when<载荷类型>(...)。
  * @returns WhenHandle：cancel() 取消订阅；promise 在订阅结束时 resolve（run 抛错 → 以该错误 reject，
  *          句柄被丢弃也不会炸进程，见文件头错误语义）；events 流出每次触发的 payload（T）和 run 抛的 Error（T | Error，诚实）；
  *          ready 在源布防完成时 resolve（文件源 = chokidar 初始扫描完，其余源 = 订阅后立即）。
  */
export function when<T = unknown>(source: WhenSource, opts: WhenOpts<T>): WhenHandle<T> {
    // agent instance 引用：顺手记 agent 节点——instance 从没跑过时 run 包装不会记它，
    // 重放的 when 订阅（run: agent.run(payload)）要靠 IR 里的 agent 节点按名字找回实例。
    if (opts.agent) recordAgent(opts.agent)

    // 记录：一个 when 节点。matcher 记字符串（通配符）形：RegExp 进不了 JSON——flow 内（记录中）直接抛，
    // 逼字符串 matcher，重放不静默丢；flow 外没有 IR，RegExp 原样用于订阅。
    if (opts.matcher instanceof RegExp && isRecording()) {
        throw new Error('when: flow 内的 RegExp matcher 进不了 IR（重放只认字符串通配符 matcher），改用字符串')
    }
    const kind = identifySource(source)                                     // 源识别（单一来源，三条规则见 identifySource）
    // store 源记成 { store: 句柄名 }（qualified，唯一）；解析契约在 blueprint.ts 的 resolveStore。
    const sourceRef: string | { store: string } = typeof source === 'string' ? source : { store: source.name }
    const node = {
        kind: 'when' as const,
        source: sourceRef,
        matcher: typeof opts.matcher === 'string' ? opts.matcher : undefined,
        // 事件源不走 trigger 的 debounce（bus.emit 要立即等 decision，契约见 types.ts 的 WhenOpts.debounce）：不记死数据
        debounce: kind === 'event' ? undefined : opts.debounce,
        initial: opts.initial,
        agent: opts.agent?.name,
    }
    recordNode(node)

    // 订阅生命周期状态：一份状态表，源分支和 cancel 都在这里读写（类型与字段含义见上方 SubState）。
    const sub: SubState = {
        stopped: false,
        off: undefined,
        closeSource: undefined,
        cancelWait: () => {},
        markReady: undefined as unknown as () => void,
        end: undefined as unknown as () => void,
        fail: undefined as unknown as (error: unknown) => void,
    }
    const ready = new Promise<void>(resolve => { sub.markReady = resolve })
    const stream = eventStream<unknown>()             // 触发 payload 流（run 的错误也进），挂 Handle.events

    // 订阅结束：正常（cancel）走 resolve；出错（run 抛）停掉所有源再 reject。
    const stop = () => { sub.stopped = true; sub.off?.(); sub.closeSource?.(); sub.cancelWait(); stream.close() }
    const promise = new Promise<void>((resolve, reject) => {
        sub.end = resolve
        sub.fail = error => { stop(); reject(error) }
    })
    // 丢弃句柄不能炸进程（examples/artex.ts 直接 when(...) 不接句柄）：出生就挂一个空 catch，
    // 拒绝不再是"未处理"；promise 本身照样 reject，显式 await h.promise 还收得到错误。
    promise.catch(() => {})

    // 一次触发：先记进事件流，再跑 run；run 抛错 → 订阅结束，错误进事件流和 promise（见文件头错误语义）。
    // 返回值是 run 的结果（事件源的 decision 聚合要用）；payload 形状随源变、由 userland 定
    // （WhenOpts 的 T 就是调用方收窄的那个），这里 as T 交给 run
    const fire = async (payload: unknown): Promise<unknown> => {
        if (sub.stopped) return undefined                         // 取消后的残留触发：不跑 run、不记录（诚实处理 chokidar close 的异步窗口）
        stream.push(payload)
        try {
            return await opts.run(payload as T)
        } catch (error) {
            stream.push(error)                            // 错误也进事件流：for await 的消费者直接看到
            throw error
        }
    }

    // 触发电路：store / 文件 / cron 源走 trigger——带 debounce 静默期结束后 trailing 跑一次（本文件的 debounce），不带立即跑。
    // 事件源不走 trigger（bus.emit 要立即等 decision）：契约见 types.ts 的 WhenOpts.debounce。
    const triggerOnce = (payload: unknown) => { fire(payload).catch(error => sub.fail(error)) }
    let trigger: (payload: unknown) => void = triggerOnce
    if (opts.debounce !== undefined) {
        const debounced = debounce(triggerOnce, opts.debounce)
        trigger = debounced
        sub.cancelWait = debounced.cancel                    // cancel() 时把还没到点的调用也丢掉
    }

    // 源分支按 kind 走（识别的单一来源在 identifySource）：store 分支用 typeof 判（要用句柄的方法，需要类型收窄），其余三个用 kind。
    // 四路订阅的实现各自一个 subscribeXxx（本文件上方），状态表（拆除 / 布防信号）由它们写回 sub。
    const context: SubscribeContext = { sub, trigger, fire, opts }
    if (typeof source !== 'string') subscribeStore(source, context)
    else if (kind === 'file') subscribeFile(source, context)
    else if (kind === 'cron') subscribeCron(source, context)
    else subscribeEvent(source, context)

    return {
        promise,
        cancel: () => { stop(); sub.end() },
        // 流里既有触发 payload（T）也有 run 抛的 Error：对外按 T | Error 诚实。
        // stream 运行时形状就是这两者，eventStream<unknown> 的 iterable cast 是边界。
        events: stream.iterable as AsyncIterable<T | Error>,
        ready,
    }
}