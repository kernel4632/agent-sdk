/*
 store——跨 agent 共享的黑板：json / queue / log / graph 四种，name+scope 跨 flow 解析；
 两个 flow 里同名同 scope 就是同一个 store（模块级注册表），scope 不传默认 DEFAULT_SCOPE（'session'）。

 共享状态、选项各自生效：注册表按 name+scope 共享状态（两次 store.log('x') 写的是同一份 entries）；
 schema / default / embedder / metric 是每次工厂调用的闭包参数，互不影响——校验和变换走正在写的那个句柄。

 调用示例：
   import { store } from 'agent-sdk'
   import { z } from 'zod'

   const done = store.json('done', { scope: 'task', default: false })   // 覆写快照：状态位、产物、配置
   done.save(true); done.load()                                         // true

   const inbox = store.queue('inbox', { scope: 'task' })                // 原子投递：任务/消息 id 流
   inbox.push('m1')
   const msg = await inbox.take()       // 空队列等下一条（裸 repeat 消息循环靠它）；非空同步原子取走
   const peeked = inbox.tryTake()       // 非阻塞：空时立即 undefined，配 repeat 的 until 做排空循环

   const activity = store.log('activity', { scope: 'task' })            // append + 检索：过程流、记忆流
   activity.append({ kind: 'error', text: 'nmap timeout' })
   activity.append('第二条', ['e2'])                             // 第二参 ids：条目用给定的 id（重放复用原 id，update 不断）
   activity.search('timeout', { topK: 5, recency: 0.3 }) // 不带 embedder：关键词+加权打分；带：相似度

   const world = store.graph('artex', { scope: 'task',                   // 类型化节点 + 类型化边 + 遍历
     nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) },
     edges: { prereq: { from: 'intent', to: 'intent' } } })             // i1 --prereq--> i2 = i1 依赖 i2
   world.addNode('intent', { id: 'i1', status: 'pending' })
   world.addEdge('prereq', 'i1', 'i2')
   world.ready('intent', { edge: 'prereq' })             // prereq 指向的节点全 done 的本类节点（field / value 默认 status / done）
   world.subgraph('i1')              // 整棵子树 { nodes, edges }，喂模型靠它
   world.outgoing('i1', 'prereq')    // ['i2']；to 可以是另一张图的节点 id（字符串，不校验同库）

 持久化后端：默认 memory，插件实现 StoreBackend（整值读写，key 是 kind/name@scope）：
   useBackend({ load: key => db.read(key), save: (key, value) => db.write(key, value) })
   json 存信封 { hasValue, value }：save(undefined) 也要把「写过」标记带过进程；其余三种存裸值。

 对调用方要紧的契约：
   - 身份带 scope：qualified 名 = `基名@scope`（拼接规则 = 本文件导出的 qualify），handle.name 和 when 记的源都是它；IR store 节点记基名 + scope 两字段，
     重放按同一规则拼回（如 done@task）——同名不同 scope 不会拿错图。
   - IR 记 parse 后的值：push / addNode / updateNode / update 记的是 schema 校验+变换后的值（update 记 [id, 合并终值]），重放不分叉；
     append 多记 id：值是 [{ id, value }] 对（单值/数组统一形状），id 给了就用 append 给的，没给 randomUUID；
     重放把记下的 id 回喂 append 复用原 id，后续 update(id) 不会因 UUID 重新生成而找不到记录。
     op 顺序 = 执行顺序（push 先记自己的 op，再唤醒等着的 taker）。
   - when() 靠 onChange 订阅：payload 正典在 types.ts 的 StoreHandle.onChange。
   - snapshot / children / parents / subgraph 给的是活视图：数组每次新建，元素（节点值 / entries / 边记录）
     和 store 内部是同一引用——之后 update / addNode 的改动从已返回的值看得见；要隔离快照自己 structuredClone。
   - 四种 store 的全量出口只有 snapshot()（json 是原始值 / queue / log 是条目拷贝 / graph 是 { nodes, edges }）；
     按类型查走 query({ node })；返回形状以 types.ts 为准。
*/

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { jsonSchemaOf } from './utils/json-schema.js'
import { recordNode } from './utils/recording.js'
import type {
    GraphChange, GraphEdgeDef, GraphEdgeRecord, GraphOptions, GraphStore, GraphValue, JsonOptions,
    JsonStoreWithDefault, LogEntry, LogOptions, LogStore, Metric, NodeInput, QueueOptions,
    QueueStore, SampleOptions, SchemaDecl, Scope, ScoredEntry, SearchOptions, StoreFactory, StoreType,
} from './types.js'

// --- 持久化后端接口 ---
/** 整值镜像后端：load 读一个 key 的整个值（没写过给 undefined），save 写整个值。
 *  故意同步：四种 store 都是 json.load / queue.peek 这类同步方法形状，后端异步就得全链路异步，不划算。
 *  memory 是默认实现；sqlite 用 better-sqlite3（天然同步）；postgres 用同步驱动或启动时预缓存。
 *  json 的值是信封 { hasValue, value }（save(undefined) 的「写过」标记要活过进程），其余三种存裸值。 */
export interface StoreBackend {
    load(key: string): unknown
    save(key: string, value: unknown): void
}

const memory = new Map<string, unknown>()                   // 默认 memory 后端的存储：key → 整值
let active: StoreBackend = {                                // 当前生效的后端；useBackend 整个换掉
    load: key => memory.get(key),
    save: (key, value) => { memory.set(key, value) },
}

/** 换持久化后端。立即生效：之后所有写入都走新后端；已创建 store 里的存量值不迁移。 */
export function useBackend(backend: StoreBackend): void { active = backend }

// --- name+scope 注册表：同 key 同状态，跨 flow 共享 ---
type Subscriber = (payload: unknown) => void

// 四种工厂的状态形状（key = `kind/name@scope`）。
interface JsonState<T = unknown> { value: T | undefined; hasValue: boolean; subscribers: Set<Subscriber> }
interface QueueState<T = unknown> { items: T[]; waiters: ((value: T) => void)[]; subscribers: Set<Subscriber> }
interface LogState<T = unknown> {
    entries: LogEntry<T>[]
    vectors: Map<string, number[]>       // entry id → 向量（后台 embed 填）
    queries: Map<string, number[]>       // query 文本 → 向量（后台 embed 填，有上限）
    subscribers: Set<Subscriber>
}
interface GraphState {
    nodes: Map<string, GraphValue>        // id → 节点值
    types: Map<string, string>            // id → 节点类型名（value 里不存，schema 可能自带 type 字段）
    out: Map<string, GraphEdgeRecord[]>   // 邻接表：id → 出边
    inc: Map<string, GraphEdgeRecord[]>   // 邻接表：id → 入边
    edges: GraphEdgeRecord[]              // 全部边，snapshot 用
    subscribers: Set<Subscriber>
}

const states = new Map<string, unknown>()                    // 异质袋子：四种状态形状共用一个 key 空间

/** 取共享状态；第一次创建时从后端读回持久化值（后端契约整值读写：save 什么 load 回什么）交给 create。
 *  states 袋子的 unknown→S cast 只此一处；持久化值的 unknown→类型化 cast 在四工厂的 create 里各一次
 *  （四家的 stored 形状不同：json 信封 { hasValue, value } / T[] / LogEntry<T>[] / 图记录，各 cast 带各的类型参数）。 */
function sharedState<S>(key: string, create: (stored: unknown) => S): S {
    let state = states.get(key) as S | undefined
    if (state === undefined) { state = create(active.load(key)); states.set(key, state) }
    return state
}

/** 身份带 scope：qualified 名 = `基名@scope`。handle.name、when 记进 IR 的源、重放拼回的都是这一种形状。
 *  IR store 节点记基名 + scope 两个字段，重放把基名和 scope 传回工厂，无条件拼接。
 *  公共导出：blueprint 的 validateIR / 重放和测试都用它，拼法只此一处。 */
export function qualify(name: string, scope: Scope): string {
    return `${name}@${scope}`
}

/** 不传 scope 时的默认：'session'（同会话）。四工厂的单一来源；blueprint 重放拼 qualified 名和手写 IR 的调用方也用它（包入口导出）。 */
export const DEFAULT_SCOPE: Scope = 'session'

/** 后端 key 同构：kind/name@scope——useBackend、持久化后端、测试都认这个形状。 */
const backendKey = (kind: string, qualified: string): string => `${kind}/${qualified}`

/** 四种句柄的公共部分：name（带 scope）/ scope / onChange（when() 靠它订阅）。 */
function handle(name: string, scope: Scope, state: { subscribers: Set<Subscriber> }) {
    return {
        name, scope,
        onChange: (callback: Subscriber) => {
            state.subscribers.add(callback)
            return () => { state.subscribers.delete(callback) }
        },
    }
}

// 通知类分发：订阅方抛错只影响它自己——warn 后继续下一个，不炸穿已经写成功的写入方法（数据已进 store，错在订阅方）。
function notify(state: { subscribers: Set<Subscriber> }, payload: unknown): void {
    for (const callback of state.subscribers) {
        try {
            callback(payload)
        } catch (error) {
            console.warn('store：onChange 订阅方抛错，写入本身不受影响', error)
        }
    }
}

// --- 蓝图记录：工厂调用记成 store 节点，变更记成 op 节点（flow 外空操作） ---
// zod → JSON Schema 的转换在 utils/json-schema.js（单一通道）：store 节点声明用 jsonSchemaOf，
// agent 工具参数和蓝图 use 序列化用 toolSchemaOf。

// recordNode 来自 utils/recording.ts 注册表（叶子模块）：flow.ts 顶层装实现，组合子从这里读。
// store.ts 不静态 import flow.ts——flow ↔ store 的环靠注册表消，任意入口顺序都安全。

/** 工厂选项里进 IR 的子集：json/queue/log 带 schema（json 另带 default），graph 带 nodes/edges。
 *  其余字段不进 IR：scope 四工厂已消费（qualify 拼接），embedder / metric 是运行时参数，trackStore 不读。 */
type StoreDecl = {
    schema?: SchemaDecl
    default?: unknown
    nodes?: Record<string, SchemaDecl>
    edges?: Record<string, GraphEdgeDef>
}

// schema 转不动就抛：IR 里的校验声明静默消失 = 重放和记录端形状分叉，宁可记录时点名
// （jsonSchemaOf 转不动给 undefined，比如自定义 zod schema）。
// SchemaDecl 是诚实联合：zod 实例转 JSON Schema 进 IR；passthrough（普通对象 { parse }，重放的 replayStore 和手写声明给的）
// 不转——重放不重建校验，且重放的工厂调用跑在记录会话外（Recorder 的 withoutRecording），节点本来就不进 IR；
// instanceof 判别只服务 flow 内手写的 passthrough。
function irSchemaOf(schema: SchemaDecl, where: string): unknown {
    if (!(schema instanceof z.ZodType)) return undefined
    const converted = jsonSchemaOf(schema)
    if (converted === undefined) throw new Error(`store ${where}：schema 转不成 JSON Schema，IR 记不了校验声明`)
    return converted
}

function trackStore(type: StoreType, name: string, scope: Scope, options: StoreDecl): string | undefined {
    // 声明直接进 store 节点：json/queue/log 带 schema（json 另带 default），graph 带 nodes（类型名 → JSON Schema）+ edges（纯数据）。
    const node: Extract<NodeInput, { kind: 'store' }> = { kind: 'store', type, name, scope }
    if (type === 'graph') {
        const schemas: Record<string, unknown> = {}
        for (const [typeName, schema] of Object.entries(options.nodes ?? {})) {
            schemas[typeName] = irSchemaOf(schema, `${name} (${typeName})`)
        }
        node.nodes = schemas
        node.edges = options.edges
    } else {
        if (options.schema !== undefined) node.schema = irSchemaOf(options.schema, name)
        if (type === 'json') node.default = options.default
    }
    return recordNode(node)
}

// op → value 配对进编译期：OpCall = IR op 节点去掉 kind / store（kind / store 由 trackOp 补上）。
// extends unknown 分发（types.ts NodeInput 同一习语）：联合逐成员 Omit，op 特有字段（value 按 op 的形状）
// 不被磨平；op 和 value 形状绑在一起，配错对（如 append 传三元组）是编译错。
type OpCall = Extract<NodeInput, { kind: 'op' }> extends infer M
    ? M extends unknown ? Omit<M, 'kind' | 'store'> : never
    : never

function trackOp(storeNode: string | undefined, call: OpCall): void {
    if (storeNode === undefined) return                      // flow 外不记录
    recordNode({ kind: 'op', store: storeNode, ...call })   // spread 对联合分发：每个成员落回自己的 IR 形状
}

// --- 小工具：文本、排序取值、乱序、相似度、写入校验 ---
/** 写入边界校验：有 schema 就校验 + 变换（parse：unknown 进、T 出），没有原样通过。四种 store 共用这一份。
 *  值收 unknown：log.update 的合并结果和非对象值的整体替换都来自运行时补丁，只有 schema 边界能担保 T。
 *  schema 收结构类型：zod 实例和重放 passthrough { parse } 都认（store 只用 parse）。 */
function parseWith<T>(schema: { parse: (value: unknown) => T } | undefined, value: unknown): T {
    return schema ? schema.parse(value) : value as T
}

/** 打分和 embedding 都吃文本：string 原样；对象取顶层字符串字段值拼接——embedder 要干净文本，
 *  JSON 壳（'{"text":"cat"}'）会污染相似度；没有字符串字段才序列化兜底。 */
function textOf(value: unknown): string {
    if (typeof value === 'string') return value
    if (typeof value === 'object' && value !== null) {
        const strings = Object.values(value).filter((field): field is string => typeof field === 'string')
        if (strings.length > 0) return strings.join(' ')
    }
    // JSON.stringify 对 undefined / 函数给的是 undefined（不是字符串）：String 兜底，返回恒是 string
    return JSON.stringify(value) ?? String(value)
}

/** orderBy 取值器：函数直接用；字段名先查 entry（score 这类附加字段）再查 value，没有当 0。
 *  泛型 T 是调用方给的条目形状：search 传 ScoredEntry（带 score），sample 传 LogEntry。 */
function orderPicker<T extends { value?: unknown }>(orderBy: string | ((entry: T) => number) | undefined) {
    if (typeof orderBy === 'function') return orderBy
    const field = orderBy ?? 'score'
    return (entry: T): number => {
        const onEntry = (entry as Record<string, unknown>)[field]              // 字段名是参数：entry / value 都得查，只有 cast 能动态取
        if (typeof onEntry === 'number') return onEntry
        const onValue = (entry.value as Record<string, unknown> | undefined)?.[field]
        return typeof onValue === 'number' ? onValue : 0
    }
}

/** Fisher-Yates 乱序（原地）：log.sample 不带排序时用。 */
function shuffle<T>(items: T[]): void {
    for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[items[i], items[j]] = [items[j], items[i]]
    }
}

// 维度不齐（embedder 输出长度不一）时缺的维度按 0 算，检索不炸：dot 和 euclidean 都靠这个 ?? 0。
const dot = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0)

/** 向量相似度 → 0~1 的 relevance：dot 原样（无界）；euclidean 压成 1/(1+距离)；cosine 负值截 0。 */
function similarity(a: number[], b: number[], metric: Metric): number {
    if (metric === 'dot') return dot(a, b)
    if (metric === 'euclidean') {
        const distance = Math.sqrt(a.reduce((sum, x, i) => sum + (x - (b[i] ?? 0)) ** 2, 0))
        return 1 / (1 + distance)
    }
    const norm = Math.sqrt(dot(a, a)) * Math.sqrt(dot(b, b))
    return norm === 0 ? 0 : Math.max(0, dot(a, b) / norm)
}

/** query 向量缓存（log 的 queries map）上限：长跑进程踢最旧的防无界增长；entry 向量跟条目同生命周期，不设限。
 *  256 的取舍：够覆盖典型会话的重复查询词（命中就省一次 embed 调用）；踢最旧只多花一次重 embed 的代价，
 *  调大只是拿内存换更低命中率，调小浪费缓存。 */
const QUERY_VECTOR_LIMIT = 256

// --- json：覆写快照（状态位、产物、配置） ---
// 重载声明单一来源在 types.ts 的 StoreFactory.json（调用方看到的形状：给了 default 的 load() 是 T；没给是 T | undefined）。
// 这里只留实现签名：取最强形状 JsonStoreWithDefault<T>——它对两个重载都可赋值
// （JsonStoreWithDefault extends JsonStore），联合返回反而配不上重载。load 的 cast 原因见里面。
function json<T>(name: string, options: JsonOptions<T> = {}): JsonStoreWithDefault<T> {
    const scope = options.scope ?? DEFAULT_SCOPE
    const qualified = qualify(name, scope)
    const key = backendKey('json', qualified)
    // 后端存信封 { hasValue, value}：save(undefined) 也要把「写过」标记带过进程——裸值做不到
    //（读回的 undefined 和没写过分不开，load 会落 default）。其余三种 store 的值自带形状，存裸值。
    const state = sharedState<JsonState<T>>(key, stored => {
        const envelope = stored as { hasValue: boolean; value: T } | undefined   // 后端给回的是信封（undefined = 没写过）
        return { value: envelope?.value, hasValue: envelope?.hasValue === true, subscribers: new Set<Subscriber>() }
    })
    const storeNode = trackStore('json', name, scope, options)
    return {
        ...handle(qualified, scope, state),
        // hasValue 区分「存过 undefined」和「没写过」：前者 load 给 undefined，不落 default。
        // cast 原因：hasValue ⇒ value 是 T；没写过 ⇒ 重载一的调用形状保证 default 在（重载二的 T | undefined 由 StoreFactory 声明承担）。
        load: () => (state.hasValue ? state.value : options.default) as T,
        save: (value: T) => {
            state.value = parseWith(options.schema, value)                      // schema 在写入边界校验
            state.hasValue = true                                               // save(undefined) 也算「写过」
            active.save(key, { hasValue: true, value: state.value })            // 信封落盘：hasValue 标记活过进程
            notify(state, state.value)
            trackOp(storeNode, { op: 'save', value: state.value })
        },
        snapshot: () => state.value,                                              // 原始值，不套 default（没写过就是 undefined）
    }
}

// --- queue：原子投递（任务/消息 id 流） ---

function queue<T>(name: string, options: QueueOptions<T> = {}): QueueStore<T> {
    const scope = options.scope ?? DEFAULT_SCOPE
    const qualified = qualify(name, scope)
    const key = backendKey('queue', qualified)
    const state = sharedState<QueueState<T>>(key, stored => ({
        items: (stored as T[] | undefined) ?? [],
        waiters: [],                                    // 空队列时 take 的等待者，push 来的时候递条目
        subscribers: new Set<Subscriber>(),
    }))
    const storeNode = trackStore('queue', name, scope, options)
    const persist = () => active.save(key, state.items)
    // push 把条目当场递给等待者：条目同步取出再 resolve，单线程执行，并发 take 各拿不同的。
    const wake = () => {
        // while 条件担保此刻两队列都非空：shift()! 就是那条边界。
        while (state.waiters.length > 0 && state.items.length > 0) state.waiters.shift()!(state.items.shift()!)
    }
    const check = (value: T) => parseWith(options.schema, value)   // schema 在 push 边界校验+变换
    // 原子取走一个并记变更（take / tryTake 共用）：调用方先保证非空再进来。
    const takeOne = (): T => {
        const value = state.items.shift()!                    // 长度已查非空：断言就是那条边界
        persist()
        trackOp(storeNode, { op: 'take', value })              // take 也是变更：记 op（蓝图重放消息循环靠它）、落盘
        return value
    }
    return {
        ...handle(qualified, scope, state),
        push: (value: T) => {
            const checked = check(value)                          // IR 记 parse 后的值：重放和活行为不分叉
            state.items.push(checked)
            persist()
            notify(state, [...state.items])
            trackOp(storeNode, { op: 'push', value: checked })
            wake()                                                 // 先记 push op 再唤醒等待者：IR 顺序 = 执行顺序
        },
        pushAll: (values: T[]) => {
            const checked = values.map(check)
            state.items.push(...checked)
            persist()
            notify(state, [...state.items])
            trackOp(storeNode, { op: 'pushAll', value: checked })
            wake()
        },
        async take(): Promise<T> {
            // 空队列等下一条：Roo / Claude 的裸 repeat 消息循环靠它；非阻塞探测用 peek / empty / tryTake。
            if (state.items.length > 0) return takeOne()      // 非空：同步原子取走
            return new Promise<T>(resolveItem => state.waiters.push(item => {
                persist()
                trackOp(storeNode, { op: 'take', value: item })   // 唤醒递条目的当场记（wake 在 push op 之后，顺序不乱）
                resolveItem(item)
            }))
        },
        // tryTake 配 repeat 的 until 做排空循环：undefined → 这轮 body 返回 → until(empty) 成真 → worker 干净退出。
        tryTake: () => state.items.length > 0 ? takeOne() : undefined,
        peek: () => state.items[0],                          // 看队头但不取走（空队列给 undefined）
        empty: () => state.items.length === 0,               // 队列是否为空（repeat 的 until 排空循环用它）
        size: () => state.items.length,                      // 当前条目数
        snapshot: () => [...state.items],                // 当前全部条目的拷贝：when initial 用它跑第一轮；全量出口唯一名字
    }
}

// --- log：append + 检索（过程流、记忆流；append-only，update 只打补丁） ---
function log<T>(name: string, options: LogOptions<T> = {}): LogStore<T> {
    const scope = options.scope ?? DEFAULT_SCOPE
    const qualified = qualify(name, scope)
    const key = backendKey('log', qualified)
    const state = sharedState<LogState<T>>(key, stored => ({
        entries: (stored as LogEntry<T>[] | undefined) ?? [],
        vectors: new Map(),
        queries: new Map(),
        subscribers: new Set<Subscriber>(),
    }))
    const storeNode = trackStore('log', name, scope, options)
    const persist = () => active.save(key, state.entries)
    // embedding 异步、search 签名同步：append/search 时后台 embed 填缓存，没缓存就退回关键词；embedder 失败只是降级。
    // query 向量缓存上限在模块级 QUERY_VECTOR_LIMIT；entry 向量跟条目同生命周期，不设限。
    const embed = (text: string, into: Map<string, number[]>, id: string, limit?: number): void => {
        if (!options.embedder || into.has(id)) return
        void options.embedder.embed(text).then(vector => {
            if (limit !== undefined && !into.has(id) && into.size >= limit) {
                into.delete(into.keys().next().value!)       // Map 保持插入序：踢最冷的那个；size ≥ limit 担保非空，! 就是那条边界
            }
            into.set(id, vector)
        }).catch(error => {
            // 失败出口契约正典在 types.ts 的 LogOptions.onEmbedError（宿主接走；没给 console.warn 兜底）。
            if (options.onEmbedError) options.onEmbedError(error)
            else console.warn(`log ${qualified}：embed 失败，降级关键词打分`, error)
        })
    }
    // relevance：query 和 entry 向量都缓存了 → 相似度；否则关键词命中率（0~1）。
    const relevanceOf = (entry: LogEntry<T>, terms: string[], queryVector: number[] | undefined): number => {
        const vector = state.vectors.get(entry.id)
        if (queryVector && vector) return similarity(queryVector, vector, options.metric ?? 'cosine')
        const text = textOf(entry.value).toLowerCase()
        return terms.length === 0 ? 1 : terms.filter(term => text.includes(term)).length / terms.length
    }

    return {
        ...handle(qualified, scope, state),
        append: (value: T | T[], ids?: string[]) => {
            const values = Array.isArray(value) ? value : [value]
            const checked = values.map(item => parseWith(options.schema, item))   // schema 校验+变换
            // ids 与 values 一一对应：给了就用（重放复用原 id），没给 randomUUID；条数不符是用户输入错，边界报错。
            // 重复允许：条目顺序 = append 顺序，update / read 用 find 命中第一条。
            if (ids !== undefined && ids.length !== checked.length) {
                throw new Error(`log ${qualified}：append 的 ids 个数 ${ids.length} 与值个数 ${checked.length} 不符`)
            }
            const entryIds = ids ?? checked.map(() => randomUUID())
            const entries = checked.map((item, index) => ({ id: entryIds[index], at: Date.now(), value: item }))
            state.entries.push(...entries)
            for (const entry of entries) {
                embed(textOf(entry.value), state.vectors, entry.id)
            }
            persist()
            notify(state, entries)
            // IR 记 [{ id, value }] 对（单值/数组统一形状）：重放复用原 id，后续 update(id) 不会因 UUID 重新生成而找不到记录。
            trackOp(storeNode, { op: 'append', value: entries.map(({ id, value }) => ({ id, value })) })
        },
        snapshot: () => [...state.entries],             // 当前全部条目的拷贝：when initial 用它跑第一轮；全量出口唯一名字
        search: (query: string, opts: SearchOptions<T> = {}): ScoredEntry<T>[] => {
            const terms = query.toLowerCase().split(/\s+/).filter(Boolean)    // 查询拆词
            // 先 filter 再归一：recency 的分母是过滤后条数，否则被 exclude 的条目把位置撑开、recency 失真。
            const candidates = state.entries.filter(entry => !opts.exclude?.(entry))
            const total = candidates.length
            embed(query, state.queries, query, QUERY_VECTOR_LIMIT)             // query 向量后台补（带上限），下次同 query 命中缓存
            const queryVector = state.queries.get(query)
            const weighted = opts.recency !== undefined || opts.importance !== undefined || opts.relevance !== undefined
            const scored = candidates
                .map((entry, index): ScoredEntry<T> => {
                    const relevance = relevanceOf(entry, terms, queryVector)
                    const recency = total > 1 ? index / (total - 1) : 1       // recency：最新为 1、最旧为 0（按过滤后集合内的位置归一）
                    const importance = entry.importance ?? 0
                    // 三项权重都没给：score 就是 relevance；给了：加权和（归一化在实现里定，见 SearchOptions）。
                    const score = weighted
                        ? (opts.relevance ?? 0) * relevance
                            + (opts.importance ?? 0) * importance
                            + (opts.recency ?? 0) * recency
                        : relevance
                    return { ...entry, score }                                // score 挂到 entry 上，orderBy 'score' 才取得到
                })
            const pick = orderPicker(opts.orderBy)                            // 默认按 score，降序（分高在前）
            scored.sort((a, b) => pick(b) - pick(a))
            return opts.topK === undefined ? scored : scored.slice(0, opts.topK)
        },
        sample: (n: number, opts: SampleOptions<T> = {}) => {
            const picked = state.entries.filter(entry => !opts.exclude?.(entry))
            if (opts.orderBy !== undefined) {
                const pick = orderPicker(opts.orderBy)
                // 给排序：取该字段前 n（ADAS sample(1,{orderBy:'score'}) 拿最高分）
                picked.sort((a, b) => pick(b) - pick(a))
            } else {
                shuffle(picked)                                                // 不给排序：随机 n 条
            }
            return picked.slice(0, n)
        },
        update: (id: string, patch: Record<string, unknown>) => {
            const entry = state.entries.find(item => item.id === id)
            if (!entry) throw new Error(`log ${qualified}：没有记录 ${id}`)
            const { importance, ...rest } = patch                              // importance 是 LogEntry 的正式字段，其余进 value
            // importance 直接进 search 打分：字符串之类会算出 NaN 毁掉排序，入口处校验一次。
            if (importance !== undefined) {
                if (typeof importance !== 'number' || Number.isNaN(importance)) {
                    throw new Error(`log ${qualified}：update 的 importance 要给数字，收到 ${JSON.stringify(importance)}`)
                }
                entry.importance = importance
            }
            // 对象值浅合并补丁；非对象值（string/number 等）没法合并字段：非空补丁整体替换 value，
            // 空补丁不动 value（原始值不被抹成 {}）。合并结果重过 schema（parseWith 在写入边界担保 T）。
            let merged: unknown = entry.value
            if (typeof entry.value === 'object' && entry.value !== null) {
                merged = { ...entry.value, ...rest }
            } else if (Object.keys(rest).length > 0) {
                merged = rest
            }
            entry.value = parseWith(options.schema, merged)
            persist()
            notify(state, [entry])
            // IR 记 [id, parse 后的合并终值]（updateNode 记终值同一契约）：重放 update(id, 终值) 浅合并 / 整体替换精确还原。
            // importance 是条目元数据不是 value 字段：给了就必并进记录（重放的 update 认 importance 键）——
            // value 是对象并进终值；非对象只记 { importance }：重放拆出 importance，空补丁不动原值。
            // spread 顺序：value 字段在前、importance 在后——条目级 importance 赢；value 自带的 importance 字段留在 value 里。
            let recorded: unknown = entry.value
            if (importance !== undefined) {
                recorded = typeof entry.value === 'object' && entry.value !== null
                    ? { ...entry.value, importance }
                    : { importance }
            }
            trackOp(storeNode, { op: 'update', value: [id, recorded] })
        },
        read: id => state.entries.find(entry => entry.id === id),
    }
}

// --- graph：类型化节点 + 类型化边 + 遍历（业务图一等公民：资产树、攻击链、依赖、血统） ---
function graph(name: string, options: GraphOptions): GraphStore {
    const scope = options.scope ?? DEFAULT_SCOPE
    const qualified = qualify(name, scope)
    const key = backendKey('graph', qualified)
    const state = sharedState<GraphState>(key, raw => {
        // 后端把节点连类型名一起存（对应 GraphState.types）；水合时重建邻接表。
        const stored = raw as { nodes: { type: string; value: GraphValue }[]; edges: GraphEdgeRecord[] } | undefined
        return {
            nodes: new Map(stored?.nodes.map(item => [item.value.id, item.value])),
            types: new Map(stored?.nodes.map(item => [item.value.id, item.type])),
            out: new Map(),
            inc: new Map(),
            edges: stored?.edges ?? [],
            subscribers: new Set<Subscriber>(),
        }
    })
    const storeNode = trackStore('graph', name, scope, options)
    // persist 整图落盘：nodes 和 types 在 addNode / updateNode / 水合时一起写，
    // nodes 表的每个 id 必在 types 表里，types.get(id)! 就是那条边界。
    const persist = () => active.save(key, {
        nodes: [...state.nodes].map(([id, value]) => ({ type: state.types.get(id)!, value })),   // 节点连类型名一起存
        edges: state.edges,
    })
    // 变更通知：GraphChange（types.ts）四个数组的固定形状，每次只填相关的那个（when() 消费方按形状读）。
    const change = (part: GraphChange) =>
        notify(state, { addedNodes: [], removedNodes: [], addedEdges: [], removedEdges: [], ...part })
    const checkNode = (type: string, value: GraphValue): GraphValue => {
        const schema = options.nodes[type]
        if (!schema) throw new Error(`graph ${qualified}：未声明的节点类型 ${type}`)
        // parse 会剥掉未声明的字段：schema 没声明 id，解析值就丢了 id（nodes 表按 id 做键，丢了就是无键节点）。
        // parseWith 出 unknown（zod 声明和 passthrough { parse } 都给 unknown）：一次 cast 到 GraphValue，
        // id 由下面的检查担保；非字符串 id（schema 输出缺失 / 非字符串）边界抛错，不静默。
        const parsed = parseWith(schema, value) as GraphValue
        if (typeof parsed.id !== 'string') {
            throw new Error(`graph ${qualified}：${type} 节点值没有 id（节点 schema 要有 id: z.string()）`)
        }
        return parsed
    }
    const ofType = (type: string): GraphValue[] =>
        [...state.nodes].filter(([id]) => state.types.get(id) === type).map(([, value]) => value)

    return {
        ...handle(qualified, scope, state),
        addNode: (type: string, value: GraphValue) => {
            const checked = checkNode(type, value)
            state.nodes.set(checked.id, checked)
            state.types.set(checked.id, type)
            persist()
            change({ addedNodes: [checked] })
            trackOp(storeNode, { op: 'addNode', value: [type, checked] })   // IR 记 parse 后的值
            return checked
        },
        readNode: (type: string, id: string) => state.types.get(id) === type ? state.nodes.get(id) : undefined,
        updateNode: (type: string, id: string, patch: Record<string, unknown>) => {
            const current = state.nodes.get(id)
            if (!current) throw new Error(`graph ${qualified}：没有节点 ${id}`)  // 返回类型不含 undefined，缺了就报错
            const updated = checkNode(type, { ...current, ...patch })           // 合并后重新过 schema
            state.nodes.set(id, updated)
            state.types.set(id, type)
            persist()
            change({ addedNodes: [updated] })
            trackOp(storeNode, { op: 'updateNode', value: [type, id, updated] })   // IR 记 parse 后的完整节点：重放合并结果一致
            return updated
        },
        addEdge: (edgeType: string, fromId: string, toId: string) => {
            // 取舍：不声明 edges = 自由图（任意边名，from/to 不查类型）；声明了 = 白名单（未声明边名报错，
            // from/to 端按声明校验）。简单图不强制边类型，业务图要遍历就声明。
            const def = options.edges?.[edgeType]                                  // 查这条边类型的声明（undefined = 没声明）
            if (options.edges && !def) throw new Error(`graph ${qualified}：未声明的边类型 ${edgeType}`)   // 声明了白名单：未声明边名报错
            if (def) {
                // from 端必须在本图且是声明的类型；to 端允许跨图 id（不校验同库），在本图时类型必须对。
                if (state.types.get(fromId) !== def.from) {
                    throw new Error(`graph ${qualified}：${edgeType} 边的 from 端必须是 ${def.from}`)
                }
                const toType = state.types.get(toId)
                if (toType !== undefined && toType !== def.to) {
                    throw new Error(`graph ${qualified}：${edgeType} 边的 to 端必须是 ${def.to}`)
                }
            }
            const record: GraphEdgeRecord = { type: edgeType, from: fromId, to: toId }   // 边是一等记录：类型 + 两端
            const link = (map: Map<string, GraphEdgeRecord[]>, id: string) => {
                const list = map.get(id)
                if (list) list.push(record); else map.set(id, [record])                // 邻接表条目追加；没条目就新建
            }
            link(state.out, fromId)                                                   // 出边表：from → [record]
            link(state.inc, toId)                                                     // 入边表：to → [record]
            state.edges.push(record)                                                  // 全部边列表：snapshot / subgraph 用
            persist()                                                                 // 整图落盘
            change({ addedEdges: [record] })                                          // 通知订阅方（when 的 store 源）
            trackOp(storeNode, { op: 'addEdge', value: [edgeType, fromId, toId] })    // IR 记三参：重放 addEdge 原样还原
            return record
        },
        removeEdge: (edgeType: string, fromId: string, toId: string) => {
            const matches = (record: GraphEdgeRecord) =>
                record.type === edgeType && record.from === fromId && record.to === toId
            const removed = state.edges.filter(matches)
            if (removed.length === 0) return                                    // 没有这条边：安静返回
            state.edges = state.edges.filter(record => !matches(record))
            const trim = (map: Map<string, GraphEdgeRecord[]>, id: string) => {
                const list = map.get(id)
                if (!list) return
                const kept = list.filter(record => !matches(record))
                // 修到空就删条目：邻接表不留空数组残留。
                if (kept.length === 0) map.delete(id)
                else map.set(id, kept)
            }
            trim(state.out, fromId)
            trim(state.inc, toId)
            persist()
            change({ removedEdges: removed })
            trackOp(storeNode, { op: 'removeEdge', value: [edgeType, fromId, toId] })
        },
        // 出边指向的全部节点（所有边类型）；跨图的 to 不在本图，取不到值就跳过。
        children: id => (state.out.get(id) ?? [])
            .map(record => state.nodes.get(record.to))
            .filter((node): node is GraphValue => node !== undefined),
        // 指向 id 的入边来源节点：edgeType 不给取所有边类型，给了只取该边类型。
        parents: (id: string, edgeType?: string) => (state.inc.get(id) ?? [])
            .filter(record => edgeType === undefined || record.type === edgeType)
            .map(record => state.nodes.get(record.from))
            .filter((node): node is GraphValue => node !== undefined),
        // 出边指向的 id：只取 edgeType 这一种边类型的 to，别的边类型不带。
        outgoing: (id: string, edgeType: string) => (state.out.get(id) ?? [])
            .filter(record => record.type === edgeType).map(record => record.to),
        // 入边的来源 id：只取 edgeType 这一种边类型的 from，别的边类型不带。
        incoming: (id: string, edgeType: string) => (state.inc.get(id) ?? [])
            .filter(record => record.type === edgeType).map(record => record.from),
        subgraph: (rootId: string) => {
            // 沿出边 BFS，seen 防环；边留两端都被 travers 到的——跨图 id 的边也带上，节点取不到的不进 nodes。
            const seen = new Set([rootId])
            const pending = [rootId]
            while (pending.length > 0) {
                const id = pending.shift()!                  // while 条件担保 pending 非空
                for (const record of state.out.get(id) ?? []) {
                    if (!seen.has(record.to)) { seen.add(record.to); pending.push(record.to) }
                }
            }
            const nodes = [...seen].map(id => state.nodes.get(id))
                .filter((node): node is GraphValue => node !== undefined)
            return { nodes, edges: state.edges.filter(record => seen.has(record.from) && seen.has(record.to)) }
        },
        // 取舍（只留这一处）：opts 必填、edge 也必填——ARTEX 的 prereq 边名不焊死成默认，
        // 没有 prereq 边的图不再静默全 ready；field / value 默认 status / done（ARTEX 攻击链语义），按需换。
        ready: (type: string, opts: { edge: string; field?: string; value?: string }) => {
            const field = opts.field ?? 'status'
            const value = opts.value ?? 'done'
            return ofType(type).filter(node =>
                (state.out.get(node.id) ?? []).filter(record => record.type === opts.edge)
                    .every(record => state.nodes.get(record.to)?.[field] === value)
            )
        },
        query: (opts: { node?: string; where?: (value: GraphValue) => boolean } = {}) => [...state.nodes]
            .filter(([id, value]) =>
                (opts.node === undefined || state.types.get(id) === opts.node) && (opts.where?.(value) ?? true))
            .map(([, value]) => value),
        // 结构快照只有 snapshot()；按类型查走 query({ node })。
        snapshot: () => ({ nodes: [...state.nodes.values()], edges: [...state.edges] }),
    }
}

// 公共出口：四个工厂收进一张表，调用方只认 store.json / store.queue / store.log / store.graph（StoreFactory 契约在 types.ts）。
export const store: StoreFactory = { json, queue, log, graph }