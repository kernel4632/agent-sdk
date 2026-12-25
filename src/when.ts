/*
 when——唯一订阅 API：响应变化。四种源：store 变更 / 文件 / cron / 生命周期事件。

 调用示例：
   import { when } from '@kernel4632/agent-sdk'

   // 示例里的 world / done 是 store 句柄（store.json(...) 等工厂产出，见 store.ts）；
   // planner / reporter / cc 是 agent(...) 产出的 agent，instance 是 agent 实例，spec 是它的新 AgentSpec。
   when(world, { debounce: 2000, initial: true, run: snap => planner.run(snap) })  // store 变更唤醒（debounce 2 秒）
   when(done, { run: async value => { if (value) await reporter.run(value) } })    // json store：run 拿到当前值
   when('/path/AGENTS.md', { debounce: 500, run: () => instance.swap(spec) })      // 文件变更
   when('0 8,20 * * *', { run: () => reflect.run({ tick: Date.now() }) })          // cron 定时
   when('PreToolUse', { agent: cc, matcher: 'Bash', run: e => ({ effect: 'deny', reason: 'rm blocked' }) })
                                                                                       // 生命周期事件：run 返回值就是 decision

   const h = when(world, { run: snap => planner.run(snap) })
   await h.ready     // 文件源：chokidar 布防完成（初始扫描完），此时写 / 删文件必被收到；其余源订阅后立即 resolve
   h.cancel()        // 取消订阅；h.promise 在订阅结束时 resolve；h.events 流出每次触发的 payload，run 抛的错也进流

 错误语义（句柄可以丢：没人 await promise，出生挂的空 catch 担保进程不死；收着句柄统一取消的形状见 examples/artex.ts 的 wakes）：
   - run 抛错 → 这次订阅结束（停掉源），错误进两处：h.events（for await 的消费者直接看到
     Error 对象）和 h.promise（以该错误 reject）。四种源同一套 fire/fail。
   - 事件源订阅抛错时 bus.emit 分两条路（单一来源：bus.emit 第四参 opts.throwOnError）：
     通用路（agent.emit / 探针 / Stop 等，不传 flag）——warn 后继续跑后面的订阅，不再抛回 emit 方，
     decision 路径拿到的只是其余订阅聚合出的返回值；
     卡片路（ask.ts 传 throwOnError: true）——没人拍板（decision 为 undefined）且有订阅抛错时，
     把第一个订阅错误直接抛给 emit 方（ask 的 .catch 接住，错误直达调用方）；有 decision 则吞错。
   - 句柄被丢弃（没人 await promise）也安全：promise 出生时就挂了一个空 catch，
     拒绝不再是"未处理"，进程不死；显式 await h.promise 照样收到错误。
   - 丢句柄 ≠ 取消订阅：订阅会一直活着——store 一直盯着、事件源一直在 bus 上，run 随变更
     持续触发。要停：拿着句柄 cancel()，或让 run 抛一次错（抛错 = 订阅结束）。

 事件源是宿主驱动的：SDK 只在 run 生命周期里自动发少数几个——Stop / StopFailure /
 PermissionRequest / PermissionDenied（agent.ts 的 run 和 permissions 引擎）、Elicitation
 （ask 的卡片）。其余事件名（全集见 LIFECYCLE_EVENTS，如 SessionStart / PreToolUse /
 TaskCreated / ...）全靠宿主 / userland 用 agent.emit(name, payload) 发；when(事件名) 对它们一样有效，只是默认没人发。

 源的识别（source 是字符串时，规则依次判）：
   生命周期事件名：在 LIFECYCLE_EVENTS 全集里 → 事件源。先判：全集可扩展，
                             将来带点的事件名（如 File.Watched）不会被 .扩展名 启发式抢进文件路径
   路径形状：/ . \ ~ 开头、含 \、或单字母盘符开头（C: 打头，含 C:notes.md 这种盘符相对形）→ 文件路径（chokidar 监听 change / add / unlink）
   裸相对文件名（AGENTS.md / notes.md，没 ./ 前缀）：以 .扩展名 结尾 → 文件路径
   其余含空格 或 @ 开头           → cron 表达式（croner 校验，不合法直接抛；@daily 这类宏也收）
   其余                    → 生命周期事件名：必须在 LIFECYCLE_EVENTS 全集里
                             （types.ts 单一来源，类型从它推导），
                             拼错（'PreToolUsee'）立刻抛清晰错误，不静默当事件源

 initial 只有 store / 文件源有"当前值"可跑：store 立刻用当前值跑一轮（load 优先、snapshot 兜底）；
  文件订阅后立刻读当前内容跑一轮（payload 形状见 FilePayload，event 是 'init'；文件不存在时 content 为 undefined，照样跑一轮）；cron / 事件源 initial: true 入口抛（false 等于没传）。

 跨文件契约：
   - 本文件导出 bus（生命周期事件总线）：agent.ts 的 emit(event, payload) 内部调
     bus.emit(event, payload, this)——按注册顺序串行跑匹配的订阅，第一个非 undefined 的 run 返回值就是 decision。
     bus 对 decision 诚实返回 unknown（各事件形状各异，SDK 不校验），收窄是 agent.ts emit 边界的职责。
   - store 实例须提供 onChange(cb) → off 和 snapshot()（payload 正典：types.ts 的 StoreHandle）；
     initial 跑第一轮用 load()（json 另有它）优先、snapshot() 兜底。name 必填（类型契约）：
     qualified 句柄名，IR 里的源标识。
   - Handle / AgentContract / LifecycleEvent / LIFECYCLE_EVENTS / WhenOpts 来自 types.ts（单一来源）；
     WhenHandle（Handle + ready 布防信号）定义在本文件，types.ts 转出口。
   - 文件源在 IR 里记的是路径字符串原样，重放按路径监听：重放时文件不存在，
     chokidar 等它出现后发 add（绝对路径跨机器不移植，相对路径看重放进程的 cwd）。
   - eventStream（队列 + 异步迭代器）住 utils/event-stream.ts，spawn.ts 也 import 它。
   - matcher（通配符 / regex + subject 提取）住 utils/match.ts，permissions.ts / tools.ts / memory.ts 也用（数据一个来源）。
   - 记录（recordNode / recordStore / recordAgent）来自 utils/recording.ts：一次 when 调用记一个 when 节点，
     store 源记成 { store: 句柄名 }，blueprint.ts 的 resolveStore 解析回 store 句柄；
     store 源跨 flow 补记：句柄带声明（StoreHandle.decl，四工厂产出）时在订阅所在的记录会话补记 store 节点
     （和 store.ts 的 trackOp 同一套），手写句柄没有 decl、只记名字；matcher 只记字符串（通配符）形：
     RegExp 在 flow 内直接抛（进不了 IR），flow 外原样用；
     agent 选项的实例经 recordAgent 登记（重放端按名字找得到实例）。重放靠记下的 agent 再驱动
     （run 回调丢成 agent.run(payload)，agent 过滤跟着重放）：
     没记 agent 的 when 节点重放抛清晰错——run 是闭包进不了 JSON，没 agent 就没驱动者（blueprint.ts）。
*/

import { watch } from 'chokidar'                                             // 文件监听（文件源）
import { Cron } from 'croner'                                                // cron 调度（cron 源）
import { readFile } from 'node:fs/promises'                                  // 文件触发时读当前内容（payload.content）
import { LIFECYCLE_EVENTS } from './types.js'                                // 事件名全集（运行时校验用）；类型 LifecycleEvent 从它推导
import type { AgentContract, Handle, StoreHandle, WhenOpts, WhenSource } from './types.js'
import { eventStream } from './utils/event-stream.js'                        // Handle.events 的触发 payload 流
import { matches } from './utils/match.js'                                   // matcher 按 subject 过滤（通配符 / regex）
import { recordNode, recordStore, recordAgent, isRecording } from './utils/recording.js'  // 蓝图记录：when 节点 + 跨 flow 补记 store 节点 + agent 登记 + RegExp matcher 判定

// --- when() 入口：源识别 → checkOpts → 记 IR → 分派四路订阅（bus / debounce / 四路订阅实现和 createSubscription 在下方，函数声明提升不怕顺序） ---

/**
 * 订阅变化：store / 文件路径 / cron 表达式 / 生命周期事件名，四种源。
 * WhenOpts（订阅选项）定义在 types.ts，泛型 T 是 run 回调的 payload 类型，不写默认 unknown，要收窄写 when<载荷类型>(...)。
 * @returns WhenHandle：cancel() 取消订阅；promise 在订阅结束时 resolve（run 抛错 → 以该错误 reject，
 *          句柄被丢弃也不会炸进程，见文件头错误语义）；events 流出每次触发的 payload（T）和 run 抛的 Error（T | Error，诚实）；
 *          ready 在源布防完成时 resolve（文件源 = chokidar 初始扫描完，其余源 = 订阅后立即）。
 */
export function when<T = unknown>(source: WhenSource, opts: WhenOpts<T>): WhenHandle<T> {
    const kind = identifySource(source)                                     // 源识别（单一来源，规则见 identifySource）
    checkOpts(kind, source, opts)                                           // 源与选项合法性：坏源 / 坏选项在记 IR 之前抛（明细见 checkOpts）
    // store 源记成 { store: 句柄名 }（qualified，唯一）；解析契约在 blueprint.ts 的 resolveStore。
    const sourceRef: string | { store: string } = typeof source === 'string' ? source : { store: source.name }
    // store 源跨 flow 补记（和 store.ts 的 trackOp 对跨 flow 句柄的处理同一套）：句柄建在别的 flow（或 flow 外），
    // 本记录会话还没有这个 store 节点——用句柄带的声明（decl，四工厂的 trackStore 产出）在本会话补记一个 store 节点，
    // 本 flow 的 IR 自动长出属于自己的节点，deserialize / 重放不会报「store 源不存在」。
    // 手写句柄没有 decl：只记 { store: name }，没建这个 store 的 flow 的 IR 缺对应节点（validateIR 点名）。
    // recordStore 按 qualified 名在会话内去重：本会话已记过同一 store 时是空操作，重复补记无害。
    if (typeof source !== 'string' && source.decl !== undefined) recordStore(source.name, source.decl)
    // agent 登记放在所有校验之后：recordAgent 若先跑、后面校验再抛（拼错事件名 / 坏 cron / 坏选项），
    // IR 会留一个没人引用的孤儿 agent 节点，重放白建实例。instance 从没跑过时 run 包装不会记它，
    // 重放的 when 订阅（run: agent.run(payload)）要靠 IR 里的 agent 节点按名字找回实例。
    if (opts.agent) recordAgent(opts.agent)
    recordNode({
        kind: 'when' as const,                       // IR 节点类型：when 订阅
        source: sourceRef,                           // 源引用：字符串原样；store 句柄记成 { store: 句柄名 }（上一行）
        matcher: typeof opts.matcher === 'string' ? opts.matcher : undefined,
        debounce: opts.debounce,   // 非事件源的 debounce 要进 IR；事件源恒 undefined（checkOpts 已抛），JSON 丢键无妨
        // || undefined：IR 只记 true 不记 false，和 spawn / repeat / flow 同纪律（false 和不传等价：订阅本体按 truthy 判）
        initial: opts.initial || undefined,           // 重放的 initial：用 store 当前值跑一轮
        agent: opts.agent?.name,                     // 只记名字：重放按名找回实例驱动（见文件头）
    })

    // 订阅本体（状态表 + promise + fire / trigger / debounce）由 createSubscription 一次建好；
    // 本函数只做源识别、checkOpts、记 IR、分派 subscribeXxx（四路实现在下方）。
    const { state, promise, ready, events, fire, trigger, cancel } = createSubscription(opts)
    const context: SubscribeContext = { state, trigger, fire, opts }
    // 源分支按 kind 走（识别的单一来源在 identifySource）：store 分支用 typeof 判（要用句柄的方法，需要类型收窄），其余三个用 kind。
    if (typeof source !== 'string') subscribeStore(source, context)
    else if (kind === 'file') subscribeFile(source, context)
    else if (kind === 'cron') subscribeCron(source, context)
    else subscribeEvent(source, context)

    return {
        promise,
        cancel,
        // 流里既有触发 payload（T）也有 run 抛的 Error：对外按 T | Error 诚实。
        // stream 运行时形状就是这两者，eventStream<unknown> 的 iterable cast 是边界。
        events: events as AsyncIterable<T | Error>,
        ready,
    }
}

// --- 源识别：when() 认的四种订阅形状（规则依次判，见文件头） ---

/** when() 认的四种订阅形状。 */
type SourceKind = 'store' | 'file' | 'cron' | 'event'

// 源识别（单一来源，规则依次判，见文件头）：非字符串 → store；在 LIFECYCLE_EVENTS 全集里 → 事件（先判）；
// 路径形状（/ . \ ~ 开头、含 \、或单字母盘符）→ 文件；裸相对文件名（以 .扩展名 结尾）→ 文件；
// 含空格或 @ 开头 → cron；其余 → 生命周期事件名。
// 路径形状先于 cron 判：含空格的 Windows / 类 Unix 路径不会误进 cron。
function identifySource(source: WhenSource): SourceKind {
    if (typeof source !== 'string') return 'store'
    // 全集里的事件名先判：今天的事件名都不带点，但全集可扩展——将来带点的事件名（如 File.Watched）
    // 会被下面的 .扩展名 启发式误判成文件路径，而文件源在 checkWhenSource 直接放行，
    // 拼错或新事件就静默变成监听文件零信号。裸文件名（notes.md）不在全集里，落回原分支，行为不变。
    if ((LIFECYCLE_EVENTS as readonly string[]).includes(source)) return 'event'
    // Windows 盘符路径：单字母 + 冒号就算路径——C:/notes.md、C:\notes.md、连盘符相对的 C:notes.md 都认；
    // 事件名（PreToolUse 等）和 cron 表达式都不含冒号，不会误判。
    if (/^[A-Za-z]:/.test(source)) return 'file'
    if (/^[/.\\~]/.test(source) || source.includes('\\')) return 'file'
    // 裸相对文件名（AGENTS.md / notes.md，没 ./ 前缀）：以 .扩展名 结尾就当文件路径。
    // 全集里的名字已被上面的事件分支接走；走到这里的是不在全集里的裸文件名，cron 带空格或 @ 开头，不会误判进这条。
    if (/\.\w+$/.test(source)) return 'file'
    if (source.includes(' ') || source.startsWith('@')) return 'cron'
    return 'event'
}

/** 源字符串校验（单一来源，两个消费者）：事件名对 LIFECYCLE_EVENTS 全集、cron 用 croner 校验，
 *  文件源直接放行（路径存在性离线校验不了，重放 / 订阅时才检查）。
 *  消费者：when() 入口的 checkOpts（记录端，坏源不进 IR）；blueprint.ts 的 validateIR
 *  （手写 IR 的 when 节点在 deserialize 就校验，错误不等到 run() 重放才抛）。
 *  @param where 错误前缀：when() 入口默认 'when'；blueprint 传 `when ${节点 id}` 带上位置。 */
export function checkWhenSource(source: string, where = 'when'): void {
    const kind = identifySource(source)
    if (kind === 'event' && !(LIFECYCLE_EVENTS as readonly string[]).includes(source)) {
        // LIFECYCLE_EVENTS 是 readonly 字面量元组，includes 要加宽才认。
        throw new Error(
            `${where}: '${source}' 不是生命周期事件名（拼错了？）` +
            `；想监听文件请加 ./ 前缀或绝对路径，事件全集看包导出的 LIFECYCLE_EVENTS`,
        )
    }
    if (kind === 'cron') {
        // croner 校验：带空格的相对文件名（'my notes'）和 @ 开头的目录路径（@scope/pkg，没 ./ 前缀）落进 cron，不合法立刻抛。
        const checked = Cron.validate(source)
        if (!checked.valid) {
            throw new Error(
                `${where}: '${source}' 不是合法的 cron 表达式（带空格的相对文件名、@ 开头的目录路径？）` +
                `；想监听文件请加 ./ 前缀或绝对路径（@scope/pkg 这类 @ 开头的路径加 ./ 前缀）；croner 原错误：${checked.message}`,
            )
        }
    }
}

// --- 选项校验：when() 入口在记 IR 之前跑一次，坏源 / 坏选项都在这里抛 ---

// 源与选项合法性：源合法性在 recordNode 之前校验——拼错的事件名 / 不合法的 cron 先抛，坏源不进 IR
//（否则 serialize 出带垃圾 source 的节点）；会被订阅本体静默吞掉的选项（事件源不吃 debounce、
// 非事件源不吃 matcher、cron / 事件源不吃 initial）在这里点名，不静默。
// opts 只收校验用到的三个字段：run 与校验无关，不进签名。
function checkOpts(
    kind: SourceKind, source: WhenSource, opts: Pick<WhenOpts, 'matcher' | 'debounce' | 'initial'>,
): void {
    // 记录：一个 when 节点。matcher 记字符串（通配符）形：RegExp 进不了 JSON——flow 内（记录中）直接抛，
    // 逼字符串 matcher，重放不静默丢；flow 外没有 IR，RegExp 原样用于订阅。
    if (opts.matcher instanceof RegExp && isRecording()) {
        throw new Error('when: flow 内的 RegExp matcher 进不了 IR（重放只认字符串通配符 matcher），改用字符串')
    }
    // 字符串源（事件名 / 文件路径 / cron）的校验和 blueprint.ts 的 validateIR 共用同一份（checkWhenSource）：
    // 拼错的事件名 / 不合法的 cron 在记 IR 之前抛，坏源不进 IR（否则 serialize 出带垃圾 source 的节点）。
    if (typeof source === 'string') checkWhenSource(source)
    // debounce 范围：负数 / NaN 进 setTimeout 约等于立即触发，静默误导。入口点名，和下面几条选项校验同待遇。
    if (opts.debounce !== undefined && (!Number.isFinite(opts.debounce) || opts.debounce < 0)) {
        throw new Error(`when: debounce 要有限非负的毫秒数，收到 ${opts.debounce}`)
    }
    // 事件源 + debounce：事件源的 decision 要立即回（bus.emit 拿 run 的返回值聚合 decision），
    // debounce 的静默期会让 emit 收到 undefined 像没人拍板——选项被静默吞掉。入口点名，和 RegExp matcher 进不了 IR 同待遇。
    if (kind === 'event' && opts.debounce !== undefined) {
        throw new Error(`when: 事件源 '${source}' 要立即等 decision，不吃 debounce；去掉 debounce 或换 store / 文件 / cron 源`)
    }
    // 非事件源不吃 matcher：只有事件源在 bus 上按 subject 过滤（subscribeEvent），store / 文件 / cron 源
    // 传了会被静默丢弃——选项撒谎。入口点名，和事件源 + debounce 同待遇。
    if (kind !== 'event' && opts.matcher !== undefined) {
        // store 源的 source 是句柄对象，插值给名字；文件 / cron 源是字符串原样
        const shown = typeof source === 'string' ? source : `store ${source.name}`
        throw new Error(`when: '${shown}' 是 store / 文件 / cron 源，不吃 matcher（只有事件源按 subject 过滤）；去掉 matcher 或换事件源`)
    }
    // initial 只有 store / 文件源有"当前值"可跑：store 立刻用当前值跑一轮，文件读当前内容跑一轮；
    // cron / 事件源没有当前值，initial: true 静默不跑是选项撒谎。入口点名，和上面两条同待遇。
    // initial: false 不抛：订阅本体（subscribeStore / subscribeFile）按 truthy 判断，false 和不传完全等价，
    // 是无害 no-op——和上面 debounce 0 放行同待遇，只有真的会撒谎的取值才拦。
    if ((kind === 'cron' || kind === 'event') && opts.initial === true) {
        throw new Error(`when: '${source}' 是 cron / 事件源，不吃 initial: true（没有当前值可先跑）；去掉 initial 或换 store / 文件源`)
    }
}

// --- 生命周期事件总线：emit 方（agent.ts）和订阅方（when）在这里会合 ---

type BusSubscription = {
    name: string                    // 事件名
    agent?: AgentContract               // 只响应这个 instance 的 emit
    matcher?: string | RegExp       // 按 subject 过滤（utils/match.ts 的 matches）
    run: (payload: unknown) => unknown  // 触发回调；返回值参与 decision 聚合
}

const subscriptions: BusSubscription[] = []    // 线性扫描就够：事件订阅只有几十个

export const bus = {
    /** 订阅生命周期事件，返回 off 函数 */
    on(subscription: BusSubscription): () => void {
        subscriptions.push(subscription)                            // 订阅进表：emit 按注册顺序跑
        return () => {
            const index = subscriptions.indexOf(subscription)      // off：找自己的位置
            if (index >= 0) subscriptions.splice(index, 1)         // 摘掉；已摘掉（index < 0）不重复摘
        }
    },

    /** 清空整张订阅表：测试隔离入口（tests/helpers.ts 的 resetTestIsolation 调它）。
     *  when('Stop') / when('Notification') 这类事件订阅挂在模块级 subscriptions 上，不清就跨测试文件存活——
     *  哪个测试忘 cancel，后面的测试就收幽灵订阅，"偶发多触发一次"最难查。 */
    clearAll(): void { subscriptions.length = 0 },

    /**
    * 触发一次生命周期事件，由 agent.ts 的 emit 调用。
    * @param name 事件名（PreToolUse / SessionStart / ...）
    * @param payload 事件载荷，原样传给匹配订阅的 run
    * @param source 发出事件的 agent instance，供订阅的 agent 过滤
    * @param opts throwOnError：卡片路（ask.ts）传 true——没人拍板（decision 为 undefined）且有订阅抛错时，
    *        循环结束后把第一个订阅错误直接抛给 emit 方（ask 的 .catch 接住，错误直达调用方）；有 decision 则吞错。
    *        不传（agent.emit 等通用路）：warn 后继续跑后面的订阅，吞错，一个订阅的失败不中止整次 emit。
    * @returns 第一个非 undefined 的 run 返回值（decision）：形状由事件和 userland 订阅决定，SDK 不校验字段，
    *          所以诚实返回 unknown——收窄是 emit 方的边界（agent.ts 的 emit 收窄成 PermissionDecision | undefined）；
    *          没人匹配或都返回 undefined 则为 undefined。
    *          单个订阅的 run 抛错不中止 emit：错进该订阅自己的 events 流和 promise，warn 后继续跑后面的订阅。
    */
    async emit(name: string, payload: unknown, source?: AgentContract, opts?: { throwOnError?: boolean }): Promise<unknown> {
        let decision: unknown
        let firstError: unknown                                       // 第一个订阅错误（warn 全部照旧，抛出只抛第一个）
        let hasError = false                                         // 是否记过错：错误本身可能是 undefined，不能拿 firstError === undefined 判
        // 快照遍历：回调里取消自己或别人（off 会 splice 活数组）不会跳过下一个订阅
        for (const subscription of [...subscriptions]) {
            if (subscription.name !== name) continue                          // 事件名不对：跳过
            if (subscription.agent && subscription.agent !== source) continue // agent 过滤：只认这个 instance 的 emit
            if (subscription.matcher && !matches(subscription.matcher, payload)) continue
            let result: unknown
            try {
                result = await subscription.run(payload)                      // 串行跑：decision 语义要有顺序
            } catch (error) {
                // 单个订阅抛错只影响它自己：错已进它自己的 events 流和 promise（fire 的失败路径 + state.fail），
                // 这里 warn 后继续后面的订阅——一个订阅的失败不该中止整次 emit。
                // 记下第一个错：卡片路（throwOnError）循环结束后抛给 emit 方。
                if (!hasError) { firstError = error; hasError = true }
                console.warn(`when：事件 ${name} 的订阅 run 抛错，emit 继续后面的订阅`, error)
                continue
            }
            // 第一个非 undefined 是 decision：形状由 userland 的 run 返回决定，SDK 不校验字段，emit 方按需收窄。
            // 后面的订阅照跑，但不再改 decision。
            if (decision === undefined && result !== undefined) decision = result
        }
        // 卡片路（ask.ts 传 throwOnError）：没人拍板且有订阅抛错 → 卡片没送到，第一个错误直达 emit 方。
        // 有 decision 吞错（已拍板）。通用路（不传 flag）保持 warn 后继续的吞错语义。
        // undefined 兜底包装：订阅方抛 undefined 是 userland 的错，但 ask 的 .catch 把错误直达调用方，
        // 原样抛 undefined 调用方 catch 到 undefined，isAskTimeout / instanceof Error 全失灵，原因彻底消失。
        if (opts?.throwOnError && decision === undefined && hasError) {
            throw firstError ?? new Error(`when: 事件 ${name} 的订阅抛了 undefined`)
        }
        return decision
    },
}

// --- debounce：安静下来才动（when() 的静默期；唯一消费者是本文件，按"单一消费者回主体"内联在这） ---

/** debounce 包出来的函数：多一个 cancel()，丢掉还没到点的调用（when 停止订阅时用）。
 *  返回值恒 void：安静期满执行 fn 时返回值被丢掉（唯一调用方传的 triggerOnce 自己就用 .catch 接走 run 的错）。 */
interface Debounced<Args extends unknown[]> {
    (...args: Args): void
    cancel(): void   // 清掉待执行的定时器，当前这次调用不受影响
}

/** 停手 wait 毫秒后执行一次；期间每次调用重新计时。适合"等变更稳定再处理"。 */
function debounce<Args extends unknown[]>(
    fn: (...args: Args) => unknown,
    wait: number,
): Debounced<Args> {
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

// --- 源形状类型 ---

/** store 源的形状：四种 store 句柄的公共部分（types.ts 的 StoreHandle：name / scope / onChange / snapshot）。
 *  load 只有 json 另有，可选：initial 读当前值 load 优先、snapshot 兜底（snapshot 是 StoreHandle 契约，四种都有）。 */
export interface StoreLike extends StoreHandle {
    load?: () => unknown
}

/** when 的句柄：Handle 加 ready——文件源在 chokidar 初始扫描完成（布防完成）时 resolve，
 *  此时写 / 删文件必被收到（测试拿它替代 sleep 赌时间）；其余源订阅后立即 resolve。 */
export type WhenHandle<T = unknown> = Handle<unknown, T | Error> & { ready: Promise<void> }

/** 文件源 payload：event 是 'init'（initial）/ 'add' / 'change' / 'unlink'；content 读不出内容（unlink、或读取失败）时 undefined。
 *  定义单一来源，types.ts 转出口，调用方从 '@kernel4632/agent-sdk' 进口。 */
export type FilePayload = { path: string; event: 'init' | 'add' | 'change' | 'unlink'; content: string | undefined }

// --- 订阅零件：四路订阅（subscribeXxx）+ 订阅本体（createSubscription） ---

// 订阅状态表：源分支和 cancel 都在这里读写。markReady / end / fail 由 createSubscription 的 promise executor 同步赋值
// （executor 同步执行），源分支和 cancel 在那之后跑，用到时必已赋值——
// 声明处的 undefined cast 吸收这条边界，调用处没有 !。
type SubscriptionState = {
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
    state: SubscriptionState
    trigger: (payload: unknown) => void
    fire: (payload: unknown) => Promise<unknown>
    opts: Pick<WhenOpts, 'agent' | 'matcher' | 'initial'>
}

// store 源：onChange 盯变更；initial 立刻用当前值跑一轮（load 优先（json），snapshot 兜底（StoreHandle 契约，四种句柄都有））。
// 分支调用不抽方法引用：load / snapshot 是句柄的方法，抽出来调用丢 this（手写句柄可能依赖它）。
function subscribeStore(source: StoreLike, context: SubscribeContext): void {
    const { opts, state, trigger, fire } = context
    state.off = source.onChange(payload => trigger(payload))                 // store 变更 → 触发
    state.markReady()                                                        // 订阅即生效：立即布防
    if (opts.initial) {
        fire(source.load ? source.load() : source.snapshot())              // initial 第一轮：load 优先（json）、snapshot 兜底
            .catch(error => state.fail(error))                               // run 抛错：订阅结束，错误进 promise
    }
}

// 文件路径源：chokidar 监听 change / add / unlink；ignoreInitial 只关心订阅后的变更，不关心文件当前存在。
function subscribeFile(path: string, context: SubscribeContext): void {
    const { opts, state, trigger } = context
    const watcher = watch(path, { ignoreInitial: true })
    // FSWatcher 'error' 没有监听者会直接抛炸进程（Node EventEmitter 语义），和"丢句柄 ≠ 炸进程"矛盾：
    // 挂上走统一失败路径——停掉订阅、错误进 events 流和 promise，显式 await h.promise 收得到。
    watcher.on('error', error => state.fail(error))
    watcher.on('ready', () => state.markReady())                             // chokidar 初始扫描完成 = 布防好：此时写 / 删文件必被收到
    const onFileEvent = async (event: FilePayload['event'], changed: string) => {
        // 顺手读当前内容。unlink 是文件已不在，content 恒 undefined；change / add 也可能赶上
        // 文件读完前被删、无权限、路径变成目录这些失败（utf8 读二进制不会失败，只会是乱码）。
        // 和 memory.ts 的 readFile 同款：只静默 ENOENT（文件没了就是空内容），其余失败 console.warn
        // 点名——全吞成 undefined 的话，"没权限读"和"文件是空的"分不开，system 少一段没人知道。
        let text: string | undefined
        if (event !== 'unlink') {
            try {
                text = await readFile(changed, 'utf8')
            } catch (error) {
                if ((error as { code?: string }).code !== 'ENOENT') console.warn(`when：读取 ${changed} 失败`, error)
            }
        }
        trigger({ path: changed, event, content: text })
    }
    watcher.on('change', changed => onFileEvent('change', changed))
    watcher.on('add', changed => onFileEvent('add', changed))
    watcher.on('unlink', changed => onFileEvent('unlink', changed))
    if (opts.initial) onFileEvent('init', path)                            // initial：读当前内容跑一轮
    // close 失败吞掉有原因：订阅已在结束，watcher 的 close 错误没人接（挂成 unhandled 反而炸进程）。
    state.closeSource = () => { watcher.close().catch(() => {}) }
}

// cron 源：表达式合法性已在 when() 入口用 Cron.validate 校验过（坏源不进 IR），这里只管构造订阅。
// 到点触发，payload 是触发时的时间戳。
// 没扩展名的带空格相对文件名（'my notes'）仍会落进 cron（带扩展名的已由 identifySource 认成文件源）：入口校验不合法时已给文件指路。
function subscribeCron(expression: string, context: SubscribeContext): void {
    const { state, trigger } = context
    const job = new Cron(expression, () => trigger(Date.now()))
    state.closeSource = () => job.stop()
    state.markReady()                                                        // Cron 构造同步：立即布防
}

// 生命周期事件源：名字合法性已在 when() 入口对着 LIFECYCLE_EVENTS 全集校验过（坏源不进 IR），这里只管订阅 bus。
function subscribeEvent(name: string, context: SubscribeContext): void {
    const { opts, state, fire } = context
    state.markReady()                                                         // bus 订阅即生效：立即布防
    state.off = bus.on({
        name,
        agent: opts.agent,
        matcher: opts.matcher,
        // 事件源和 store / 文件 / cron 走同一套 fire/fail：抛错订阅结束（off），错误进流和 promise；
        // 再把错抛回 bus：bus.emit 接住（warn 后继续跑后面的订阅）——该订阅自己的失败不中止整次 emit
        run: async payload => {
            try {
                return await fire(payload)
            } catch (error) {
                state.fail(error)
                throw error
            }
        },
    })
}

// --- 订阅本体：状态表 + promise 收尾 + fire / trigger 电路，四路源共用 ---

type Subscription = {
    state: SubscriptionState                                // 状态表：源分支写回拆除 / 布防信号，cancel 读它
    promise: Promise<void>                         // 订阅结束：cancel → resolve；run 抛错 → 以该错误 reject
    ready: Promise<void>                           // 布防信号：文件源 = chokidar 初始扫描完，其余源 = 订阅后立即
    events: AsyncIterable<unknown>                 // 触发 payload 流（run 的错误也进）
    fire: (payload: unknown) => Promise<unknown>   // 跑一次：记进流再跑 run；run 抛错 → 错误进流并抛出
    trigger: (payload: unknown) => void            // 触发电路：带 debounce 静默期结束后跑一次（store / 文件 / cron 源）
    cancel: () => void                             // 取消订阅：停掉所有源 + promise resolve
}

// 订阅本体一次建好：状态表、ready / promise、fire（跑一次 run）、trigger（debounce 电路）。
// 四个 subscribeXxx 经 SubscribeContext 拿到它，写回拆除 / 布防信号；when() 从它拼句柄。
function createSubscription<T>(opts: WhenOpts<T>): Subscription {
    // 状态表在此建，字段含义见 SubscriptionState 类型定义。三个 undefined cast 由 promise executor
    // 同步赋值担保：executor 同步执行，markReady / end / fail 在源分支和 cancel 跑之前就已赋值。
    const state: SubscriptionState = {
        stopped: false,                                  // 订阅还没结束：结束后的残留触发一律吞掉
        off: undefined,                                  // store / 事件订阅的拆除函数：源分支订阅后写回
        closeSource: undefined,                          // 文件 watcher 关闭 / cron 停止：源分支订阅后写回
        cancelWait: () => {},                            // debounce 定时器取消：配了 debounce 时换成 debounced.cancel
        markReady: undefined as unknown as () => void,   // 布防信号：下面 ready promise 的 executor 赋值
        end: undefined as unknown as () => void,         // 正常收尾 resolve（cancel）：下面 promise executor 赋值
        fail: undefined as unknown as (error: unknown) => void, // 出错收尾：停掉所有源再 reject，executor 赋值
    }
    const ready = new Promise<void>(resolve => { state.markReady = resolve })
    const stream = eventStream<unknown>()             // 触发 payload 流（run 的错误也进），挂 Handle.events

    // 订阅结束：正常（cancel）走 resolve；出错（run 抛）停掉所有源再 reject。五步一行一个动作。
    const stop = () => {
        state.stopped = true          // 标记已结束：之后的残留触发一律吞掉
        state.off?.()                 // 摘 store / 事件订阅
        state.closeSource?.()         // 关文件 watcher / 停 cron
        state.cancelWait()            // 丢掉还没到点的 debounce 定时器
        stream.close()                // 收掉触发事件流
    }
    const promise = new Promise<void>((resolve, reject) => {
        state.end = resolve
        state.fail = error => { stop(); reject(error) }
    })
    // 句柄可以丢（没人 await promise）也不炸进程：出生就挂一个空 catch，拒绝不再是"未处理"；
    // promise 本身照样 reject，显式 await h.promise 还收得到错误。收着句柄统一取消的形状见 examples/artex.ts 的 wakes。
    promise.catch(() => {})

    // 一次触发：先记进事件流，再跑 run；run 抛错 → 订阅结束，错误进事件流和 promise（见文件头错误语义）。
    // 返回值是 run 的结果（事件源的 decision 聚合要用）；payload 形状随源变、由 userland 定
    // （WhenOpts 的 T 就是调用方收窄的那个），这里 as T 交给 run
    const fire = async (payload: unknown): Promise<unknown> => {
        if (state.stopped) return undefined                         // 取消后的残留触发：不跑 run、不记录（诚实处理 chokidar close 的异步窗口）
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
    const triggerOnce = (payload: unknown) => { fire(payload).catch(error => state.fail(error)) }
    let trigger: (payload: unknown) => void = triggerOnce
    if (opts.debounce !== undefined) {
        const debounced = debounce(triggerOnce, opts.debounce)
        trigger = debounced
        state.cancelWait = debounced.cancel                    // cancel() 时把还没到点的调用也丢掉
    }

    return { state, promise, ready, events: stream.iterable, fire, trigger, cancel: () => { stop(); state.end() } }
}