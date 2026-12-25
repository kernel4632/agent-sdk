/*
 store——跨 agent 共享的黑板：json / queue / log / graph 四种，name+scope 跨 flow 解析；
 两个 flow 里同名同 scope 就是同一个 store（模块级注册表），scope 不传默认 DEFAULT_SCOPE（'session'）。

 共享状态、选项各自生效：注册表按 name+scope 共享状态（两次 store.log('x') 写的是同一份 entries）；
 schema / default / embedder / metric 是每次工厂调用的闭包参数，互不影响——校验和变换走正在写的那个句柄。

 调用示例：
   import { store } from '@kernel4632/agent-sdk'
   import { z } from 'zod'

   const done = store.json('done', { scope: 'task', default: false })   // 覆写快照：状态位、产物、配置
   done.save(true); done.load()                                         // true

   const inbox = store.queue('inbox', { scope: 'task' })                // 原子投递：任务/消息 id 流
   inbox.push('m1')
   const msg = await inbox.take()       // 空队列等下一条（裸 repeat 消息循环靠它）；非空同步原子取走
   const taken = inbox.tryTake()        // 取走队头（消费）；空时立即 undefined，配 repeat 的 until 做排空循环；只看不动用 peek()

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
   log 向量不持久化：重启后条目水合但 vectors / queries 是空的，旧条目 search 退化关键词打分
   （条目向量只在 append 时 embed；query 向量 search 时按需补，首次 search 退化关键词，之后命中缓存）。

 对调用方要紧的契约：
   - 身份带 scope：qualified 名 = `基名@scope`（拼接规则 = 本文件导出的 qualify），handle.name 和 when 记的源都是它；
     IR store 节点记基名 + scope 两字段，重放按同一规则拼回（如 done@task）——同名不同 scope 不会拿错图。
   - IR 记 parse 后的值：push / addNode / updateNode 记的是 schema 校验+变换后的值，update 记 [id, 实际应用的补丁]（importance 给了才折回），重放不分叉；
     append 多记 id：值是 [{ id, value }] 对（单值/数组统一形状），id 给了就用 append 给的，没给 randomUUID；
     重放把记下的 id 回喂 append 复用原 id，后续 update(id) 不会因 UUID 重新生成而找不到记录。
     op 顺序 = 执行顺序：写方法先记自己的 op，再 notify 订阅方、push 再唤醒等着的 taker
     （订阅方同步写别的 store 时，那个 op 记在本 op 之后，重放顺序不分叉）。
     op 所属的 store 节点按 qualified 名在每个记录会话内去重：句柄跨 flow 时 op 记进 op 所在的那个 flow，
     它的 IR 自动长出属于自己的 store 节点（如 queue 的 take 等待者被另一个 flow 的 push 唤醒）。
   - when() 靠 onChange 订阅：payload 正典在 types.ts 的 StoreHandle.onChange。
     when() 的 store 源跨 flow 也自动补记 store 节点：四工厂的句柄带着 IR 声明（commonHandle 的 decl 字段），
     订阅所在的记录会话没有这个 store 节点时 when() 用它补记一个（见 when.ts）——跨 flow 的 IR 自足。
   - snapshot / children / parents / subgraph 给的是活视图：数组每次新建，元素（节点值 / entries / 边记录）
     和 store 内部是同一引用——之后 update / addNode 的改动从已返回的值看得见；要隔离快照自己 structuredClone。
   - 四种 store 的全量出口只有 snapshot()（json 是原始值 / queue / log 是条目拷贝 / graph 是 { nodes, edges }）；
     按类型查走 query({ node })；返回形状以 types.ts 为准。

 文件结构：四个工厂（json / queue / log / graph）紧跟文件头先读业务；
 它们踩的基础设施（持久化后端、states 注册表、句柄公共段）和记录与校验（trackStore / trackOp / parseWith）
 放业务后面是故意的（blueprint.ts 同款声明）——接手者找「json 怎么写」不用先趟五层铺垫。
*/

import { randomUUID } from 'node:crypto'                        // append 没给 ids 时生成条目 id
import { z } from 'zod'                                         // schema 声明和 ZodType instanceof 判定（irSchemaOf）
import { stripApiKey } from './utils/api-key.js'                // json default 进 IR 前递归剥 apiKey（和 ask default / serializeSpec 共用一份）
import { jsonSchemaOf } from './utils/json-schema.js'           // zod → JSON Schema：store 声明的 schema 进 IR 走它（单一通道）
import { integerAtLeast } from './utils/integer-at-least.js'    // 非负整数边界校验（search 的 topK / sample 的 n，和 spawn / repeat 共用一份）
import { METRICS } from './types.js'                            // 相似度度量枚举（运行时单一来源）：log() 工厂入口校验 metric 用（和 Metric 类型同源）
// 蓝图记录：工厂调用记 store 节点、变更记 op 节点（flow 外空操作）；isRecording 判别 flow 内手写 passthrough
import { recordNode, recordStore, isRecording } from './utils/recording.js'
import type {
    DistributiveOmit, GraphChange, GraphEdgeDef, GraphEdgeRecord, GraphOptions, GraphStore, GraphValue, JsonOptions,
    JsonStoreWithDefault, LogEntry, LogOptions, LogStore, Metric, NodeInput, QueueOptions,
    QueueStore, SampleOptions, SchemaDecl, Scope, ScoredEntry, SearchOptions, StoreApi, StoreType,
} from './types.js'

// --- json：覆写快照（状态位、产物、配置） ---
// 重载声明单一来源在 types.ts 的 StoreApi.json（调用方看到的形状：给了 default 的 load() 是 T；没给是 T | undefined）。
// 这里只留实现签名：取最强形状 JsonStoreWithDefault<T>——它对两个重载都可赋值
// （JsonStoreWithDefault extends JsonStore），联合返回反而配不上重载。load 的 cast 原因见里面。
function json<T>(name: string, options: JsonOptions<T> = {}): JsonStoreWithDefault<T> {
    const scope = options.scope ?? DEFAULT_SCOPE                    // scope 没给兜底 'session'
    const qualified = qualify(name, scope)                          // 身份 = 基名@scope（handle.name / when 源 / IR 都用它）
    const key = backendKey('json', qualified)                       // 后端 key = kind/name@scope
    // 后端存信封 { hasValue, value }：save(undefined) 也要把「写过」标记带过进程——裸值做不到
    //（读回的 undefined 和没写过分不开，load 会落 default）。其余三种 store 的值自带形状，存裸值。
    const state = sharedState<JsonState<T>>(key, stored => {        // 共享状态：第一次创建从后端水合
        const envelope = stored as { hasValue: boolean; value: T } | undefined   // 后端给回的是信封（undefined = 没写过）
        return { value: envelope?.value, hasValue: envelope?.hasValue === true, subscribers: new Set<Subscriber>() }
    })
    const storeNode = trackStore('json', name, scope, options)      // IR store 节点声明：句柄捕获它，记 op 时 trackOp 再记（见 trackStore）
    return {
        ...commonHandle(qualified, scope, state, storeNode),
        // hasValue 区分「存过 undefined」和「没写过」：前者 load 给 undefined，不落 default。
        // cast 原因：hasValue ⇒ value 是 T；没写过 ⇒ 重载一的调用形状保证 default 在（重载二的 T | undefined 由 StoreApi 声明承担）。
        load: () => (state.hasValue ? state.value : options.default) as T,
        // 写方法固定步骤：校验 → 写状态表 → persist → trackOp 记 IR → notify 订阅方；
        // json save 是第一处，queue / log / graph 的写方法（push / append / addNode 等）同此顺序；
        // queue 在 notify 后多一步 wake：先记 op 再唤醒等待者，IR 顺序 = 执行顺序。
        // notify 在 trackOp 之后：订阅方同步写别的 store 时，那个 op 记在本 op 后面，IR 顺序不分叉。
        save: (value: T) => {
            state.value = parseWith(options.schema, value)                      // schema 在写入边界校验
            state.hasValue = true                                               // save(undefined) 也算「写过」
            // 信封落盘：hasValue 标记活过进程
            activeBackend.save(key, { hasValue: true, value: state.value })
            // IR 记 save op（flow 外空操作）
            trackOp(qualified, storeNode, { op: 'save', value: state.value })
            notify(state, state.value)                                          // 通知订阅方（when 的 store 源）
        },
        snapshot: () => state.value,                                              // 原始值，不套 default（没写过就是 undefined）
    }
}

// --- queue：原子投递（任务/消息 id 流） ---

function queue<T>(name: string, options: QueueOptions<T> = {}): QueueStore<T> {
    const scope = options.scope ?? DEFAULT_SCOPE                    // scope 没给兜底 'session'
    const qualified = qualify(name, scope)                          // 身份 = 基名@scope（handle.name / when 源 / IR 都用它）
    const key = backendKey('queue', qualified)                      // 后端 key = kind/name@scope
    const state = sharedState<QueueState<T>>(key, stored => ({      // 共享状态：第一次创建从后端水合
        items: (stored as T[] | undefined) ?? [],
        waiters: [],                                    // 空队列时 take 的等待者，push 来的时候递条目
        subscribers: new Set<Subscriber>(),
    }))
    const storeNode = trackStore('queue', name, scope, options)     // IR store 节点声明：句柄捕获它，记 op 时 trackOp 再记（见 trackStore）
    const persist = () => activeBackend.save(key, [...state.items])   // 拷贝落盘：后端存快照，之后的写入改不动它
    // push 把条目当场递给等待者：条目同步取出再 resolve，单线程执行，并发 take 各拿不同的。
    const wake = () => {
        // while 条件担保此刻两队列都非空：shift()! 就是那条边界。
        while (state.waiters.length > 0 && state.items.length > 0) state.waiters.shift()!(state.items.shift()!)
    }
    // take 的落盘+记 IR（take 两条路径共用这一份，记录形状不分叉）：返回 value。调用方先保证值已取到再进来。
    const commitTake = (value: T): T => {
        // 落盘：take 也是变更（persist 和 IR 都记；onChange 只认 push——take 是消费不是生产，取走的人自己就是消费者）
        persist()
        trackOp(qualified, storeNode, { op: 'take', value })              // IR 记 take op（蓝图重放消息循环靠它）
        return value
    }
    return {
        ...commonHandle(qualified, scope, state, storeNode),
        push: (value: T) => {
            const checked = parseWith(options.schema, value)      // push 边界校验+变换 schema（IR 记 parse 后的值：重放和活行为不分叉）
            state.items.push(checked)                             // 写状态表：队尾追加
            persist()                                             // 落盘
            // IR 记 push op（flow 外空操作）
            trackOp(qualified, storeNode, { op: 'push', value: checked })
            notify(state, [...state.items])                       // 通知订阅方（when 的 store 源）
            wake()                                                // 先记 push op 再唤醒等待者：IR 顺序 = 执行顺序
        },
        pushAll: (values: T[]) => {
            const checked = values.map(value => parseWith(options.schema, value))   // 逐条过 push 边界校验+变换（IR 记 parse 后的值）
            state.items.push(...checked)                          // 写状态表：整批队尾追加
            persist()                                             // 落盘
            trackOp(qualified, storeNode, { op: 'pushAll', value: checked }) // IR 记 pushAll op（flow 外空操作）
            notify(state, [...state.items])                       // 通知订阅方（when 的 store 源）
            wake()                                                 // 唤醒等待者：先记 op 再唤醒，IR 顺序 = 执行顺序
        },
        async take(): Promise<T> {
            // 空队列等下一条：Roo / Claude 的裸 repeat 消息循环靠它；非阻塞探测用 peek / empty / tryTake。
            if (state.items.length > 0) return commitTake(state.items.shift()!)   // 非空：原子取走队头（长度已查非空：断言就是那条边界）
            // 空队列进等待者；push 来时 wake 已 shift 好条目递过来，走同一份 commitTake（唤醒递条目在 push op 之后，顺序不乱）。
            return new Promise<T>(resolveItem => state.waiters.push(item => resolveItem(commitTake(item))))
        },
        // tryTake 配 repeat 的 until 做排空循环：undefined → 这轮 body 返回 → until(empty) 成真 → worker 干净退出。
        tryTake: () => state.items.length > 0 ? commitTake(state.items.shift()!) : undefined,
        peek: () => state.items[0],                          // 看队头但不取走（空队列给 undefined）
        empty: () => state.items.length === 0,               // 队列是否为空（repeat 的 until 排空循环用它）
        size: () => state.items.length,                      // 当前条目数
        snapshot: () => [...state.items],                // 当前全部条目的拷贝：when initial 用它跑第一轮；全量出口唯一名字
    }
}

// --- log 专属小工具 ---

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
        const tmp = items[i]                                          // 临时变量交换：不用前置分号的解构交换
        items[i] = items[j]
        items[j] = tmp
    }
}

// 维度不齐（embedder 输出长度不一）时缺的维度按 0 算，检索不炸：dot 和 euclidean 都靠这个 ?? 0。
const dot = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0)

/** 向量相似度 → relevance：三种度量（dot / euclidean / cosine）的行为契约见 types.ts 的 Metric。 */
function similarity(a: number[], b: number[], metric: Metric): number {
    if (metric === 'dot') return dot(a, b)                       // 点积原样（无界）
    if (metric === 'euclidean') {
        const distance = Math.sqrt(a.reduce((sum, x, i) => sum + (x - (b[i] ?? 0)) ** 2, 0))
        return 1 / (1 + distance)                                // 距离压成 1/(1+距离)
    }
    const norm = Math.sqrt(dot(a, a)) * Math.sqrt(dot(b, b))
    return norm === 0 ? 0 : Math.max(0, dot(a, b) / norm)        // cosine 相似度，负值截 0
}

/** query 向量缓存（log 的 queries map）上限：LRU 踢最久没用的防无界增长；entry 向量跟条目同生命周期，不设限。
 *  256 的取舍：够覆盖典型会话的重复查询词（命中就省一次 embed 调用）；踢最久没用的只多花一次重 embed 的代价，
 *  调大只是拿内存换更低命中率，调小浪费缓存。 */
const QUERY_VECTOR_LIMIT = 256

/** 后台 embed 文本填进给定向量缓存（append 填 state.vectors、search 填 state.queries）；没 embedder 空操作。
 *  embedding 异步而 append/search 签名同步：没缓存就退回关键词，embedder 失败只是降级。
 *  opts.limit 是缓存上限（满了踢队头，search 传 QUERY_VECTOR_LIMIT）；不给不设限（entry 向量跟条目同生命周期）。
 *  尾部三项收进对象参数：options / qualified / limit 都是 log 的上下文，位置实参排一排分不清谁是谁。 */
function embed<T>(
    text: string, into: Map<string, number[]>, id: string,
    opts: { options: LogOptions<T>; qualified: string; limit?: number },
): void {
    const { options, qualified, limit } = opts               // 解构开：下面各处直接用，不再背位置参数
    if (!options.embedder) return
    // LRU：Map 保持插入序，队头 = 最久没用。命中先 delete 再 set 挪到队尾，热门 query 缓存满时不会被踢。
    const cached = into.get(id)
    if (cached !== undefined) {
        into.delete(id)
        into.set(id, cached)
        return
    }
    // 调用推迟一拍：Promise.resolve().then 把 embedder 的同步抛也包成 reject，和异步 reject 走同一条 .catch 降级路。
    // 不包的话，同步抛的 embedder 会穿透 embed() 直进 append / search：条目已进内存，落盘 / 记 IR / notify 全被跳过，五步写纪律断在中间。
    // embedder! 的非空断言由函数开头的 if (!options.embedder) return 担保。
    void Promise.resolve().then(() => options.embedder!.embed(text)).then(vector => {
        into.delete(id)                                      // 同 id 并发重复 embed：先摘旧位再插队尾（没有就无操作）
        if (limit !== undefined && into.size >= limit) {
            into.delete(into.keys().next().value!)           // 踢队头（最久没用）；size ≥ limit 担保非空，! 就是那条边界
        }
        into.set(id, vector)
    }).catch(error => {
        // 失败出口契约正典在 types.ts 的 LogOptions.onEmbedError（宿主接走；没给 console.warn 兜底）。
        if (options.onEmbedError) options.onEmbedError(error)
        else console.warn(`log ${qualified}：embed 失败，降级关键词打分`, error)
    })
}

/** 一条条目对 query 的相关性：query 和 entry 向量都缓存了 → 相似度；否则关键词命中率（0~1）。 */
function relevanceOf<T>(
    entry: LogEntry<T>, terms: string[], queryVector: number[] | undefined,
    state: LogState<T>, options: LogOptions<T>,
): number {
    const vector = state.vectors.get(entry.id)
    if (queryVector && vector) return similarity(queryVector, vector, options.metric ?? 'cosine')
    const text = textOf(entry.value).toLowerCase()
    if (terms.length === 0) return 1     // 空查询拆不出词（空串/纯空格）：全部条目 relevance 记 1（空查询匹配一切），排序交给 recency/向量
    return terms.filter(term => text.includes(term)).length / terms.length
}

/** 一条候选条目的分（log.search 的打分）：relevance（向量相似度或关键词命中率，见 relevanceOf）
 *  + recency（过滤后集合内的位置：最新 1、最旧 0）+ importance（条目元数据）三项合成；
 *  searchOptions 给了任一权重走加权和（归一化见 types.ts 的 SearchOptions），都没给 score 就是纯 relevance。
 *  index / total 是候选在过滤后集合里的位置：先 filter 再归一，被 exclude 的条目不把位置撑开。
 *  relevance 那组输入（terms / queryVector / state / log 工厂选项）收进对象参数 scoring：
 *  位置参数排一排分不清谁是谁（embed 尾部三项收对象参数同款手法）。 */
function scoreOf<T>(
    entry: LogEntry<T>,
    scoring: { terms: string[]; queryVector: number[] | undefined; state: LogState<T>; logOptions: LogOptions<T> },
    searchOptions: SearchOptions<T>, index: number, total: number,
): number {
    const { terms, queryVector, state, logOptions } = scoring   // 解构开：下面各处直接用，不再背位置参数
    const relevance = relevanceOf(entry, terms, queryVector, state, logOptions)   // relevance：向量相似度或关键词命中率（0~1）
    const recency = total > 1 ? index / (total - 1) : 1          // recency：最新为 1、最旧为 0
    const importance = entry.importance ?? 0
    // 三项权重都没给：score 就是 relevance；给了：加权和（归一化在实现里定，见 SearchOptions）。
    const weighted = searchOptions.recency !== undefined || searchOptions.importance !== undefined || searchOptions.relevance !== undefined
    return weighted
        ? (searchOptions.relevance ?? 0) * relevance + (searchOptions.importance ?? 0) * importance + (searchOptions.recency ?? 0) * recency
        : relevance
}

// --- log：append + 检索（过程流、记忆流；append-only，update 只打补丁） ---
// 写方法和其它三个 store 同一条纪律：先校验后落状态——schema / importance 校验抛错时条目原样不动。
function log<T>(name: string, options: LogOptions<T> = {}): LogStore<T> {
    const scope = options.scope ?? DEFAULT_SCOPE                    // scope 没给兜底 'session'
    const qualified = qualify(name, scope)                          // 身份 = 基名@scope（handle.name / when 源 / IR 都用它）
    const key = backendKey('log', qualified)                        // 后端 key = kind/name@scope
    // metric 边界：拼错（'cosine2'）会落进 similarity 的 else 分支静默当 cosine，没人知道——工厂入口点名，
    // 和 search 的 topK / sample 的 n 的 integerAtLeast 同待遇。METRICS 是 Metric 类型的单一来源（types.ts）。
    if (options.metric !== undefined && !METRICS.includes(options.metric)) {
        throw new Error(`log ${qualified}：metric 必须是 ${METRICS.join(' / ')} 之一（收到 ${JSON.stringify(options.metric)}）`)
    }
    const state = sharedState<LogState<T>>(key, stored => ({        // 共享状态：第一次创建从后端水合
        entries: (stored as LogEntry<T>[] | undefined) ?? [],
        vectors: new Map(),
        queries: new Map(),
        subscribers: new Set<Subscriber>(),
    }))
    const storeNode = trackStore('log', name, scope, options)       // IR store 节点声明：句柄捕获它，记 op 时 trackOp 再记（见 trackStore）
    const persist = () => activeBackend.save(key, [...state.entries])   // 拷贝落盘：后端存快照，之后的写入改不动它
    return {
        ...commonHandle(qualified, scope, state, storeNode),
        append: (value: T | T[], ids?: string[]) => {
            const values = Array.isArray(value) ? value : [value]     // 单值包成数组：下游形状统一
            const checked = values.map(item => parseWith(options.schema, item))   // schema 校验+变换
            // ids 与 values 一一对应：给了就用（重放复用原 id），没给 randomUUID；条数不符是用户输入错，边界报错。
            // 重复允许：条目顺序 = append 顺序，update / read 用 find 命中第一条。
            if (ids !== undefined && ids.length !== checked.length) {
                throw new Error(`log ${qualified}：append 的 ids 个数 ${ids.length} 与值个数 ${checked.length} 不符`)
            }
            const entryIds = ids ?? checked.map(() => randomUUID())   // ids 没给就生成 UUID
            const entries = checked.map((item, index) => ({ id: entryIds[index], at: Date.now(), value: item }))   // 组条目：id + 时间戳 + 值
            // textOf 也在落状态前算：值带循环引用时 JSON.stringify 抛 TypeError——先落条目再算炸的话
            // 条目已进内存而 persist / trackOp / notify 全跳过，内存和后端、IR 三方分叉。同 schema 校验的纪律。
            const texts = entries.map(entry => textOf(entry.value))   // 每条的检索文本（embed 吃它）
            state.entries.push(...entries)                       // 写状态表：尾部追加
            for (let i = 0; i < entries.length; i++) {
                // 后台 embed 填向量缓存（没 embedder 时空操作）
                embed(texts[i], state.vectors, entries[i].id, { options, qualified })
            }
            persist()                                             // 落盘
            // IR 记 [{ id, value }] 对（单值/数组统一形状）：重放复用原 id，后续 update(id) 不会因 UUID 重新生成而找不到记录。
            trackOp(qualified, storeNode, { op: 'append', value: entries.map(({ id, value }) => ({ id, value })) })
            notify(state, entries)                                // 通知订阅方（when 的 store 源）
        },
        snapshot: () => [...state.entries],             // 当前全部条目的拷贝：when initial 用它跑第一轮；全量出口唯一名字
        search: (query: string, opts: SearchOptions<T> = {}): ScoredEntry<T>[] => {
            // topK 边界：和 sample 的 n 一样的问题——负数走 slice(0,-1) 静默给「除最后一条外全部」，小数静默截断——入口点名。
            // min 0：topK 0 诚实返回空。校验和报错模板共用 utils/integer-at-least.ts（spawn / repeat 同一份）。
            if (opts.topK !== undefined) integerAtLeast(opts.topK, `log ${qualified}：search 的 topK`, 0)
            const terms = query.toLowerCase().split(/\s+/).filter(Boolean)    // 查询拆词
            // 先 filter 再归一：recency 的分母是过滤后条数，否则被 exclude 的条目把位置撑开、recency 失真。
            const candidates = state.entries.filter(entry => !opts.exclude?.(entry))
            const total = candidates.length
            // query 向量后台补（带上限），下次同 query 命中缓存
            embed(query, state.queries, query, { options, qualified, limit: QUERY_VECTOR_LIMIT })
            // 本次 search 一定拿不到（embed 推迟到微任务），这里读到的是上次 search 填好的缓存；没有就退回关键词
            const queryVector = state.queries.get(query)
            // 打分：每条候选合成 score（三项权重与合成规则见 scoreOf）；score 挂到 entry 上，orderBy 'score' 才取得到
            const scored = candidates.map((entry, index): ScoredEntry<T> => ({
                ...entry, score: scoreOf(entry, { terms, queryVector, state, logOptions: options }, opts, index, total),
            }))
            const pick = orderPicker(opts.orderBy)                            // 默认按 score，降序（分高在前）
            scored.sort((a, b) => pick(b) - pick(a))
            return opts.topK === undefined ? scored : scored.slice(0, opts.topK)
        },
        sample: (n: number, opts: SampleOptions<T> = {}) => {
            // n 边界：负数走 slice(0,-1) 会静默给「除最后一条外全部」，小数静默截断——入口点名。n=0 诚实返回空数组。
            integerAtLeast(n, `log ${qualified}：sample 的 n`, 0)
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
            // importance 直接进 search 打分：NaN / Infinity 都毁排序（Infinity 过加权打分，两条相减 Infinity - Infinity = NaN，比较器彻底乱），入口处校验一次。
            if (importance !== undefined && (typeof importance !== 'number' || !Number.isFinite(importance))) {
                throw new Error(`log ${qualified}：update 的 importance 要给数字，收到 ${JSON.stringify(importance)}`)
            }
            // 普通对象浅合并补丁；数组和非对象值（string/number 等）也没法合并字段——
            // 数组 spread 进 {...arr, ...patch} 会把 [1,2] 摊成 { 0:1, 1:2 } 带数字键的对象，元素静默丢失：
            // 非空补丁整体替换 value，空补丁不动 value（原始值不被抹成 {}）。
            let merged: unknown = entry.value
            if (typeof entry.value === 'object' && entry.value !== null && !Array.isArray(entry.value)) {
                merged = { ...entry.value, ...rest }
            } else if (Object.keys(rest).length > 0) {
                merged = rest
            }
            // 和其它三个写方法同一条纪律：先校验后落状态。先 parse（抛错条目原样不动），再把 importance 和 value 一起赋值。
            const parsed = parseWith(options.schema, merged)
            if (importance !== undefined) entry.importance = importance       // importance 是条目元数据，不进 value
            entry.value = parsed
            persist()
            // IR 记 [id, 实际应用的补丁]：rest 是拆掉 importance 的补丁，importance 给了就折回。
            // 重放的 update(id, patch) 和活端走同一份补丁的三条路——普通对象浅合并 rest、非对象整体替换、空补丁不动原值——精确还原；
            // 条目级 importance（补丁的 importance 键，重放的 update 拆进 entry.importance）和 value 自带的 importance 字段
            //（留在 rest 里并进 value）两端不分叉。
            const recorded = importance !== undefined ? { ...rest, importance } : rest
            trackOp(qualified, storeNode, { op: 'update', value: [id, recorded] })
            notify(state, [entry])                                // 通知订阅方（when 的 store 源）
        },
        read: id => state.entries.find(entry => entry.id === id),   // 按 id 查一条条目：没有给 undefined
    }
}

// --- graph 专属小工具 ---

/** 整图落盘（graph 的 persist）：nodes 和 types 一起写，nodes 表的每个 id 必在 types 表里，types.get(id)! 就是那条边界。 */
function persistGraph(state: GraphState, key: string): void {
    activeBackend.save(key, {
        nodes: [...state.nodes].map(([id, value]) => ({ type: state.types.get(id)!, value })),   // 节点连类型名一起存
        edges: [...state.edges],                                 // 拷贝：后端存快照，之后 addEdge 的追加改不动它
    })
}

/** 图变更通知（graph 的 change）：GraphChange（types.ts）四个数组的固定形状，每次只填相关的那个（when() 消费方按形状读）。 */
function notifyGraphChange(state: GraphState, part: GraphChange): void {
    notify(state, { addedNodes: [], updatedNodes: [], addedEdges: [], removedEdges: [], ...part })
}

/** 图节点写入边界校验（graph 的 checkNode）：schema 校验 + 变换；未声明的类型边界抛错。 */
function checkNode(type: string, value: GraphValue, options: GraphOptions, qualified: string): GraphValue {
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

/** 取该类型的全部节点值（graph 的 ofType，ready 用它筛）。 */
function ofType(type: string, state: GraphState): GraphValue[] {
    return [...state.nodes].filter(([id]) => state.types.get(id) === type).map(([, value]) => value)
}

// --- 图的读与遍历（graph 工厂的八个读方法；工厂本体只留五个写方法） ---
// 只吃 state：八个方法全是 state 各表（nodes / types / out / inc / edges）上的查询和遍历，不碰写路径。
function readMethods(state: GraphState) {
    return {
        // 出边指向的全部节点（所有边类型）；跨图的 to 不在本图，取不到值就跳过。
        children: (id: string) => (state.out.get(id) ?? [])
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
            const seen = new Set([rootId])                       // 已展开过的 id：防环，也从这里收节点
            const pending = [rootId]                             // 待展开队列
            while (pending.length > 0) {
                const id = pending.shift()!                      // while 条件担保 pending 非空
                for (const record of state.out.get(id) ?? []) {  // 每条出边：没见过的 to 进队
                    if (!seen.has(record.to)) { seen.add(record.to); pending.push(record.to) }
                }
            }
            const nodes = [...seen].map(id => state.nodes.get(id))   // seen 全部 id 收节点值（跨图取不到的跳过）
                .filter((node): node is GraphValue => node !== undefined)
            // 只留两端都在子树里的边
            const edges = state.edges.filter(record => seen.has(record.from) && seen.has(record.to))
            return { nodes, edges }
        },
        // 取舍（只留这一处）：opts 必填、edge 也必填——ARTEX 的 prereq 边名不焊死成默认；
        // field / value 默认 status / done（ARTEX 攻击链语义），按需换。
        // 语义如实：edge 名必填；没有该 edge 出边的节点 filter 出空集，every 对空集恒真 = ready
        //（没依赖就能干。图里一条 prereq 边都没有时，全部节点都 ready）。
        ready: (type: string, opts: { edge: string; field?: string; value?: string }) => {
            const field = opts.field ?? 'status'
            const value = opts.value ?? 'done'
            return ofType(type, state).filter(node =>
                (state.out.get(node.id) ?? []).filter(record => record.type === opts.edge)
                    .every(record => state.nodes.get(record.to)?.[field] === value)
            )
        },
        // 按类型 / 谓词查节点值：query({ node: 'asset' }) 查某类型的全部节点值，query({ where: v => ... }) 按谓词过滤。
        query: (opts: { node?: string; where?: (value: GraphValue) => boolean } = {}) => [...state.nodes]
            .filter(([id, value]) =>
                (opts.node === undefined || state.types.get(id) === opts.node) && (opts.where?.(value) ?? true))
            .map(([, value]) => value),
        // 结构快照只有 snapshot()；按类型查走 query({ node })。
        snapshot: () => ({ nodes: [...state.nodes.values()], edges: [...state.edges] }),
    }
}

// --- graph：类型化节点 + 类型化边 + 遍历（业务图一等公民：资产树、攻击链、依赖、血统） ---
// 写方法和其它三个 store 同一条纪律：先校验后落状态——schema / 类型 / id 校验抛错时图原样不动。
function graph(name: string, options: GraphOptions): GraphStore {
    const scope = options.scope ?? DEFAULT_SCOPE                    // scope 没给兜底 'session'
    const qualified = qualify(name, scope)                          // 身份 = 基名@scope（handle.name / when 源 / IR 都用它）
    const key = backendKey('graph', qualified)                      // 后端 key = kind/name@scope
    const state = sharedState<GraphState>(key, raw => {             // 共享状态：第一次创建从后端水合
        // 后端把节点连类型名一起存（对应 GraphState.types）；水合时重建邻接表：
        // 遍历存下的边逐条喂进 out / inc，和 addEdge 的 link 同形（没条目新建、有条目追加）。
        const stored = raw as { nodes: { type: string; value: GraphValue }[]; edges: GraphEdgeRecord[] } | undefined  // 后端给回的整图（undefined = 没写过）
        const out = new Map<string, GraphEdgeRecord[]>()             // 出边邻接表：from → [record]
        const inc = new Map<string, GraphEdgeRecord[]>()             // 入边邻接表：to → [record]
        for (const record of stored?.edges ?? []) {                  // 存下的边逐条重建邻接表（没存过边就跳过）
            const outList = out.get(record.from)                     // 查这个 from 已有的出边（没有就下行新建）
            if (outList) outList.push(record); else out.set(record.from, [record])   // 出边表：from → [record]
            const incList = inc.get(record.to)
            if (incList) incList.push(record); else inc.set(record.to, [record])     // 入边表：to → [record]
        }
        return {
            nodes: new Map(stored?.nodes.map(item => [item.value.id, item.value])),   // id → 节点值
            types: new Map(stored?.nodes.map(item => [item.value.id, item.type])),    // id → 类型名（水合时从存储记录还原）
            out,                                                                       // 出边邻接表：from → [record]（上面循环建好）
            inc,                                                                       // 入边邻接表：to → [record]
            edges: stored?.edges ?? [],                                                // 全部边：snapshot / subgraph 用
            subscribers: new Set<Subscriber>(),                                        // 变更订阅者：when() 的 store 源挂这
        }
    })
    const storeNode = trackStore('graph', name, scope, options)     // IR store 节点声明：句柄捕获它，记 op 时 trackOp 再记（见 trackStore）
    return {
        ...commonHandle(qualified, scope, state, storeNode),
        // --- 写方法（五个）；读与遍历八件抽在 readMethods（图的读与遍历） ---
        addNode: (type: string, value: GraphValue) => {
            const checked = checkNode(type, value, options, qualified)   // 写入边界校验 + 变换 schema（id 检查也在里面）
            // id 全局唯一跨类型：同 id 换个类型再 add 会静默改类型，query / 边 from-to 校验全跟着乱——边界点名。
            const existing = state.types.get(checked.id)
            if (existing !== undefined && existing !== type) {
                throw new Error(
                    `graph ${qualified}：节点 ${checked.id} 已是类型 ${existing}，不能再以 ${type} 添加（改字段或换类型走 updateNode）`,
                )
            }
            state.nodes.set(checked.id, checked)                  // 写状态表：节点值
            state.types.set(checked.id, type)                     // 写状态表：类型名（和 nodes 表同行）
            persistGraph(state, key)                              // 整图落盘
            trackOp(qualified, storeNode, { op: 'addNode', value: [type, checked] })   // IR 记 parse 后的值
            notifyGraphChange(state, { addedNodes: [checked] })   // 通知订阅方（when 的 store 源）
            return checked
        },
        // 按类型 + id 读节点值：类型不符或节点不存在给 undefined（读是探测，不抛）
        readNode: (type: string, id: string) => state.types.get(id) === type ? state.nodes.get(id) : undefined,
        updateNode: (type: string, id: string, patch: Record<string, unknown>) => {
            const current = state.nodes.get(id)                   // 读现值（patch 在它上面合并）
            if (!current) throw new Error(`graph ${qualified}：没有节点 ${id}`)  // 返回类型不含 undefined，缺了就报错
            // 节点类型在 addNode 定死：节点在 nodes 表就必在 types 表（两表同行同写），直接比即可；
            // 无条件 types.set 会静默改类型，query / 边 from-to 校验全跟着乱。
            const existing = state.types.get(id)
            if (existing !== type) {
                throw new Error(`graph ${qualified}：节点 ${id} 已是类型 ${existing}，updateNode 不能改类型`)
            }
            // patch 带不同 id：nodes 表按入参 id 做键、值里的 id 却换了——两表分家，readNode / 边类型校验全跟着乱。边界点名。
            if (patch.id !== undefined && patch.id !== id) {
                throw new Error(`graph ${qualified}：updateNode 不改 id，换 id 走删除重加`)
            }
            const updated = checkNode(type, { ...current, ...patch }, options, qualified)   // 合并后重新过 schema
            state.nodes.set(id, updated)                         // 写状态表：节点值覆写
            state.types.set(id, type)                            // 写状态表：类型名（和 nodes 表同行）
            persistGraph(state, key)                              // 整图落盘
            trackOp(qualified, storeNode, { op: 'updateNode', value: [type, id, updated] })   // IR 记 parse 后的完整节点：重放合并结果一致
            notifyGraphChange(state, { updatedNodes: [updated] }) // 通知订阅方：更新进 updatedNodes，不算新增（when 的 store 源）
            return updated
        },
        addEdge: (edgeType: string, fromId: string, toId: string) => {
            // 取舍：不声明 edges = 自由图（任意边名，from/to 不查类型）；声明了 = 白名单（未声明边名报错，
            // from/to 端按声明校验）。简单图不强制边类型，业务图要遍历就声明。
            const def = options.edges?.[edgeType]                                  // 查这条边类型的声明（undefined = 没声明）
            // 声明了白名单：未声明边名报错
            if (options.edges && !def) throw new Error(`graph ${qualified}：未声明的边类型 ${edgeType}`)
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
            persistGraph(state, key)                                                  // 整图落盘
            trackOp(qualified, storeNode, { op: 'addEdge', value: [edgeType, fromId, toId] })    // IR 记三参：重放 addEdge 原样还原
            notifyGraphChange(state, { addedEdges: [record] })                        // 通知订阅方（when 的 store 源）
            return record
        },
        removeEdge: (edgeType: string, fromId: string, toId: string) => {
            const matches = (record: GraphEdgeRecord) =>          // 匹配条件：类型 + 两端全等
                record.type === edgeType && record.from === fromId && record.to === toId
            const removed = state.edges.filter(matches)           // 先挑出要删的边（空 = 没这条边）
            if (removed.length === 0) return                                    // 没有这条边：安静返回
            state.edges = state.edges.filter(record => !matches(record))        // 写状态表：全部边列表剔除
            const trim = (map: Map<string, GraphEdgeRecord[]>, id: string) => {
                const list = map.get(id)
                if (!list) return
                const kept = list.filter(record => !matches(record))
                // 修到空就删条目：邻接表不留空数组残留。
                if (kept.length === 0) map.delete(id)
                else map.set(id, kept)
            }
            trim(state.out, fromId)                                     // 写状态表：出边表剔除匹配边
            trim(state.inc, toId)                                       // 写状态表：入边表剔除匹配边
            persistGraph(state, key)                                     // 整图落盘
            trackOp(qualified, storeNode, { op: 'removeEdge', value: [edgeType, fromId, toId] })   // IR 记三参：重放 removeEdge 原样还原
            notifyGraphChange(state, { removedEdges: removed })          // 通知订阅方（when 的 store 源）
        },
        // --- 读与遍历八件（children / parents / outgoing / incoming / subgraph / ready / query / snapshot） ---
        ...readMethods(state),
    }
}

// ================= 持久化后端与注册表（四工厂踩的基础设施，放业务后面） =================

// --- 持久化后端接口 ---
/** 整值镜像后端：load 读一个 key 的整个值（没写过给 undefined），save 写整个值。
 *  故意同步：四种 store 都是 json.load / queue.peek 这类同步方法形状，后端异步就得全链路异步，不划算。
 *  memory 是默认实现；sqlite 用 better-sqlite3（天然同步）；postgres 用同步驱动或启动时预缓存。
 *  json 的值是信封 { hasValue, value }（save(undefined) 的「写过」标记要活过进程），其余三种存裸值。 */
export interface StoreBackend {
    load(key: string): unknown
    save(key: string, value: unknown): void
}

const memoryBackend = new Map<string, unknown>()             // 默认 memory 后端的存储：key → 整值
let activeBackend: StoreBackend = {                                // 当前生效的后端；useBackend 整个换掉
    load: key => memoryBackend.get(key),
    save: (key, value) => { memoryBackend.set(key, value) },
}

/** 换持久化后端。立即生效：之后所有写入都走新后端；已创建 store 里的存量值不迁移。 */
export function useBackend(backend: StoreBackend): void { activeBackend = backend }

/** 清空 states 注册表和内置 memory 后端；换过后端（useBackend）的存量数据归调用方自己管。
 *  测试隔离入口（tests/helpers.ts 的 resetTestIsolation 调它；调用方自己的测试也用）。
 *  已创建的 store 句柄还拿着旧状态对象——先清再建句柄。 */
export function clearStates(): void {
    states.clear()
    memoryBackend.clear()
}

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

// 状态注册表：clearStates() 清它——测试隔离由代码担保（见 tests/helpers.ts resetTestIsolation），不再靠人记唯一 key 名。
const states = new Map<string, unknown>()                    // 异质袋子：四种状态形状共用一个 key 空间

/** 取共享状态；第一次创建时从后端读回持久化值（后端契约整值读写：save 什么 load 回什么）交给 create。
 *  states 袋子的 unknown→S cast 只此一处；持久化值的 unknown→类型化 cast 在四工厂的 create 里各一次
 *  （四家的 stored 形状不同：json 信封 { hasValue, value } / T[] / LogEntry<T>[] / 图记录，各 cast 带各的类型参数）。 */
function sharedState<S>(key: string, create: (stored: unknown) => S): S {
    let state = states.get(key) as S | undefined               // 查注册表：同 key 同状态
    if (state === undefined) { state = create(activeBackend.load(key)); states.set(key, state) }   // 第一次见：从后端读回持久化值交给 create，注册进表
    return state                                               // 返回共享状态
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
function backendKey(kind: string, qualified: string): string {
    return `${kind}/${qualified}`
}

/** 四种句柄的公共段：name（带 scope）/ scope / decl（IR store 节点声明，when() 跨 flow 补记靠它，见 types.ts 的 StoreHandle.decl）
 *  / onChange（when() 靠它订阅）。四工厂的 return 都展开它。 */
function commonHandle(name: string, scope: Scope, state: { subscribers: Set<Subscriber> }, decl: Extract<NodeInput, { kind: 'store' }>) {
    return {
        name, scope, decl,
        onChange: (callback: Subscriber) => {
            state.subscribers.add(callback)
            return () => { state.subscribers.delete(callback) }
        },
    }
}

// 通知类分发：订阅方抛错只影响它自己——warn 后继续下一个，不炸穿已经写成功的写入方法（数据已进 store，错在订阅方）。
function notify(state: { subscribers: Set<Subscriber> }, payload: unknown): void {
    // 快照遍历（和 when.ts 的 bus.emit 同一招）：订阅方在回调里同步写同一个 store（notify 重入）
    // 或增删订阅者时，遍历活 Set 会让重入通知和外层交错，新订阅者还会收到本轮 payload。
    for (const callback of [...state.subscribers]) {
        try {
            callback(payload)
        } catch (error) {
            console.warn('store：onChange 订阅方抛错，写入本身不受影响', error)
        }
    }
}

// ================= 记录与校验（放业务后面是故意的：打开文件先读四个工厂，blueprint.ts 同款声明） =================

// --- 蓝图记录：工厂调用记成 store 节点，变更记成 op 节点（flow 外空操作） ---
// zod → JSON Schema 的转换在 utils/json-schema.js（单一通道）：store 节点声明用 jsonSchemaOf，
// agent 工具参数和蓝图 use 序列化用 toolSchemaOf。

// recordNode / recordStore 来自 utils/recording.ts 注册表（叶子模块）：flow.ts 顶层装实现，组合子从这里读。
// store.ts 不静态 import flow.ts——flow ↔ store 的环靠注册表消，任意入口顺序都安全。

/** 工厂选项里进 IR 的子集：json/queue/log 带 schema（json 另带 default，default 的 apiKey 由 stripApiKey 剥掉），graph 带 nodes/edges。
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
// instanceof 判别只服务 flow 内手写的 passthrough：flow 内的 passthrough 要进 IR，静默丢不得。
function irSchemaOf(schema: SchemaDecl, where: string): unknown {
    if (!(schema instanceof z.ZodType)) {
        // flow 内手写的 passthrough：store 节点进 IR，schema 不转的话 JSON.stringify 静默丢键 = 校验声明无声消失。记录时点名。
        if (isRecording()) throw new Error(`store ${where}：flow 内的 passthrough schema 进不了 IR（IR 只认 zod 声明），改用 zod`)
        return undefined
    }
    const converted = jsonSchemaOf(schema)
    if (converted === undefined) throw new Error(`store ${where}：schema 转不成 JSON Schema，IR 记不了校验声明`)
    return converted
}

// apiKey 不进 IR 的剥离实现在 utils/api-key.ts（stripApiKey，三处共用一份）：
// 这里剥 json 的 default（常放模型配置对象，examples/opencode.ts 就把 model 存进 default），
// ask.ts 剥 ask 的 default、blueprint.ts serializeSpec 剥 spec，同一契约。
// 重放端的 default 没 key：宿主从 env / spec 合并补回。

function trackStore(type: StoreType, name: string, scope: Scope, options: StoreDecl): Extract<NodeInput, { kind: 'store' }> {
    // 声明直接进 store 节点：json/queue/log 带 schema（json 另带 default），graph 带 nodes（类型名 → JSON Schema）+ edges（纯数据）。
    const node: Extract<NodeInput, { kind: 'store' }> = { kind: 'store', type, name, scope }
    if (type === 'graph') {
        const schemas: Record<string, unknown> = {}
        for (const [typeName, schema] of Object.entries(options.nodes ?? {})) {
            // 节点类型在 IR 里只用键名（重放按 Object.keys(nodes) 建类型表，schema 内容不参与），所以 passthrough
            // 不用像 json/queue/log 的 schema 那样逼 zod：占位 true 保住键（JSON.stringify 丢 undefined 键 = 丢类型）。
            // zod 实例照常转 JSON Schema；转不动 irSchemaOf 点名。
            schemas[typeName] = schema instanceof z.ZodType ? irSchemaOf(schema, `${name} (${typeName})`) : true
        }
        node.nodes = schemas
        node.edges = options.edges
    } else {
        if (options.schema !== undefined) node.schema = irSchemaOf(options.schema, name)
        if (type === 'json') node.default = stripApiKey(options.default)   // default 进 IR：apiKey 剥掉（明文密钥不进 git）
    }
    recordStore(qualify(name, scope), node)                   // 工厂调用当场记 store 节点（按 qualified 名在会话内去重；flow 外空操作）
    return node                                               // 声明交句柄捕获（不是节点 id）：之后记 op 时 trackOp 再 recordStore，
                                                              // id 由 op 所在会话分配——句柄跨 flow 不会把建它那个 flow 的节点 id 带过去
}

// op → value 配对进编译期：OpCall = IR op 节点去掉 kind / store（kind / store 由 trackOp 补上）；
// DistributiveOmit 逐联合成员 Omit，op 特有字段（value 按 op 的形状）不被磨平；
// op 和 value 形状绑在一起，配错对（如 append 传三元组）是编译错。
type OpCall = DistributiveOmit<Extract<NodeInput, { kind: 'op' }>, 'kind' | 'store'>

function trackOp(qualified: string, node: Extract<NodeInput, { kind: 'store' }>, call: OpCall): void {
    // recordStore 按 qualified 名在会话内去重：和工厂调用同一会话 → 复用那个节点；句柄跨 flow（如 queue 的 take 等待者
    // 被另一个 flow 的 push 唤醒）→ 在 op 所在会话新记一个 store 节点，op 落进那个 flow 的 IR，
    // 不拽建句柄那个 flow 的节点 id（那个 id 在对方 IR 里不存在，validateIR 会报悬空引用）。
    const storeNode = recordStore(qualified, node)
    if (storeNode === undefined) return                      // flow 外不记录
    recordNode({ kind: 'op', store: storeNode, ...call })   // spread 对联合分发：每个成员落回自己的 IR 形状
}

// --- 小工具：写入校验（四厂共用；log / graph 专属的在 log / graph 段前） ---
/** 写入边界校验：有 schema 就校验 + 变换（parse：unknown 进、T 出），没有原样通过。四种 store 共用这一份。
 *  值收 unknown：log.update 的合并结果和非对象值的整体替换都来自运行时补丁，只有 schema 边界能担保 T。
 *  schema 收结构类型：zod 实例和重放 passthrough { parse } 都认（store 只用 parse）。 */
function parseWith<T>(schema: { parse: (value: unknown) => T } | undefined, value: unknown): T {
    return schema ? schema.parse(value) : value as T
}

// 公共出口：四个工厂收进一张表，调用方只认 store.json / store.queue / store.log / store.graph（StoreApi 契约在 types.ts）。
export const store: StoreApi = { json, queue, log, graph }