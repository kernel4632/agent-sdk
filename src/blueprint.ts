/*
 blueprint：蓝图的存档与执行。一个 Blueprint 三合一——可执行（run）、可序列化 JSON（serialize / deserialize）、可可视化（toGraph）。

 为什么三件住一个文件：一次改动常横跨三件——加一个 op 要同时动多处（清单只写一处，见 OP_DEFS 处注释）；
 改一个 spec 字段要动 AgentSpecSchema + serializeSpec / rebuildSpec + 编译期哨兵。拆成三个文件会让同一份改动散在三处，
 OP_DEFS / 哨兵 / validateIR 还得各架转出口桥。九个 ---------- 分区块划清边界，这个长度的翻页成本比跨文件跳小。

 调用示例：
   import { flow, blueprint, agent } from '@kernel4632/agent-sdk'
   const bp = flow('artex', async context => {
     const worker = agent('worker').model({ model: 'claude-sonnet-4-5' })   // 建 agent：.model() 必给
     return (await worker.run(context.input)).text                          // run 一轮全循环，取 Answer 的文本
   })
   await bp.run({ target: 'example.com' })        // 跑 body 并记录结构（IR 刷新）
   const json = bp.serialize()                     // JSON IR，进 git / store / 喂模型
   const restored = blueprint.deserialize(json)    // 从 JSON 重建
   await restored.run({ target: 'example.com' })   // 重放记录的结构，照样能跑
   restored.cancelSubscriptions()                  // 取消重放创建的 when 订阅（重复 run 也会自动先取消旧的）
   const graph = bp.toGraph()                      // { nodes, edges, params } 给块编辑器

   手写字面 IR 走同一条执行路径（plan：blueprint.run / serialize / toGraph 都可用）：
   const ir = {
     kind: 'blueprint', version: IR_VERSION, name: 'hand',   // 版本号单一来源 = 下方 IR_VERSION const（agent-sdk 有导出）
     nodes: [
       { id: 'a1', kind: 'agent', spec: { name: 'worker', model: { model: 'm' } } },   // agent 节点：spec 是可序列化配置
       { id: 'r1', kind: 'run', agent: 'worker', input: 'go' },                         // run 节点：agent 引用 spec.name
     ],
     edges: [{ from: 'r1', to: 'a1', kind: 'ref' }],           // ref 边：run → agent
   }
   await blueprint.run(ir, input)                   // IR 对象或 serialize 出的 JSON 字符串都收
   blueprint.serialize(ir)
   blueprint.toGraph(ir)

 IR（公开 JSON，简单直观）：
   { kind:'blueprint', version:IR_VERSION, name, nodes:[...], edges:[...] }
   节点 kind：store / agent / run / spawn / repeat / when / ask / op
     store  带声明：name 是基名、scope 另记一个字段；json/queue/log 的 schema、graph 的 nodes/edges
            （zod 转 JSON Schema / 纯数据，store.ts 的 trackStore 自带）。
     agent  带 spec（可序列化配置）；spec.source 是原始配置原文（Roo mode frontmatter / opencode agent Markdown），逐字保留。
            serialize 包含 source；SDK 不解析它（导出 YAML → 改 slug → 导入、rules 路径更新是 userland 的事）。
             apiKey 由 stripApiKey（utils/api-key.ts，递归剥所有 apiKey 键）剥掉：serializeSpec 剥 spec 的、
             store.ts trackStore 剥 json default 的、ask.ts 剥 ask default 的；重放要 key 由宿主从 env / spec 合并补回。
     run    agent 是 agent 的 spec.name；input 是这次 run 收到的输入。
     op     store 是 store 节点 id；value 是操作参数——元组长度就是参数个数、append 是 [{ id, value }] 对，
            形状由 zod 按 op 强制；append 记 [{ id, value }] 对（重放把 ids 回喂 append，复用原 id），
             update 记实际应用的补丁（importance 给了才折回），updateNode 记合并终值（重放合并 / 替换精确还原）。
   节点引用契约：agent 引用一律 spec.name（run.agent / when.agent）；op.store 一律 store 节点 id；
   op ↔ store 类型对应由 validateIR 查（OP_DEFS 单一表）。
   when.source.store：qualified 句柄名（handle.name 原样，唯一）或 store 节点 id（手写 IR）；解析见 resolveStore。
   when.source 字符串：事件名 / cron 在 deserialize 就校验（checkWhenSource，和 when() 入口同一份规则）；
   文件源路径离线校验不了，重放时才检查。
   边 kind：ref（run→agent）/ control（spawn/repeat→子结构）。

 运行时边界（闭包不硬序列化）：
   flow 的 body、spawn 子函数、repeat 的 task/until/fallback、when 的 run 回调、ask 的 schema、工具的 run 实现、
   log 的 embedder 都是闭包，进不了 JSON。IR 只记数据影子：值、名字、有无（until?/fallback? 记 true）。
   重放 = 按记录顺序线性重跑：store 先按记录的声明重建，agent 用 Agent.from(spec) 重建，op / run 依次重放，
   when 按 source/matcher/agent 重订阅（run 回调丢成 agent.run(payload)），ask 用 passthrough schema + 记录的
   default / timeout / comment / event 落地（卡片语义不静默变）。when 节点必须记了 agent（when() 调用的 opts.agent）：重放没有 run 回调，
   没记 agent 的 when 节点重放抛清晰错——不静默空跑。
   run 节点重跑规则：warm 是实例级标记——context.warm(agent) 标实例，标记之前发生的 run 照记录重跑；
   标记之后该实例的所有 run 重放都跳过（when 订阅接管驱动）。手写 IR 没有 warm 标记，全部重跑；
   手写 IR 标了 warm 就必须有 when 节点（validateIR 点名，没有驱动者会静默跳过）。
   run 节点的 input 是记录时的快照：hasInput true（记录时显式传参，哪怕是 undefined）照传；
   没有 hasInput：记了 input 就用记的，没记落 flow 的 input。不按新的 flow input 重算。
   take op 空队列：记录端 take 阻塞等 push（消息循环语义），重放侧空队列当取不到（undefined），不挂死重放。
   take op 非空队列：按当前队头顺序取（IR 记了当时取走的值，重放不读它）；和活 flow 共享队列时，
   活 flow 可能已消费掉或推入了新条目，重放取到的值可能和记录的不同。
   重放返回值是 run / ask / op 里最后一个非 undefined 的产出（body 的返回值是 runtime 算的，不进 IR）。
   嵌在外层 flow body 里 run（ADAS 的 deserialize().run()）：重放跑在记录会话外（Recorder 的 withoutRecording），
   重放的 store / agent / op / when 节点不双记进外层 IR。
   同一蓝图重复 run：先取消上一次重放的 when 订阅再订阅新的，不翻倍；cancelSubscriptions() 手动取消。
   命名空间调用（blueprint.run / blueprint.toGraph）每次建一次性蓝图，没人持有：run 重放建的 when 订阅也就
   没人拿、活到进程结束；要取消订阅用 blueprint.deserialize(json) 拿实例，自己调 cancelSubscriptions()。
   并发 run：重放代号（generation）分新旧，只有最新一代的 when 订阅存活，旧一代跑完即取消，不漏订阅。
   deserialize / blueprint.run 是系统边界：IR 进这里先过 zod 完整校验（节点 / 边 / 引用 / op 白名单 / 参数形状），坏 IR 报错带位置。
   重放的 store 走同一份 name+scope 注册表：和正在跑的 flow 共享黑板（store 的核心契约），重放写入对活 flow 可见；
   要隔离就换 scope，或 useBackend 换后端。
   原生 JS（let / for 静态展开 / Promise.all / Math.random）是 runtime，不在 IR 里；运行时变量在执行 trace 里。
*/

import { z } from 'zod'                                     // IR 全部 schema：类型由 z.infer 推导（单一来源）
import { Agent } from './agent.js'                          // 重放用 Agent.from(spec) 重建 agent 实例
import { store, DEFAULT_SCOPE, qualify } from './store.js'  // 重放重建四种 store / scope 兜底 / qualified 名拼接
import { when, checkWhenSource } from './when.js'           // 重放重订阅 when 节点；validateIR 复用 when() 入口的源字符串校验（单一来源）
import { ask } from './ask.js'                              // 重放重发 ask 卡片（passthrough schema）
import { toolSchemaOf } from './utils/json-schema.js'       // use 序列化：zod → JSON Schema（三步策略单一来源）
import { stripApiKey } from './utils/api-key.js'            // spec 进 IR 前递归剥 apiKey（和 store default / ask default 共用一份）
import { withoutRecording } from './utils/recording.js'     // 重放跑在记录会话外：节点不双记进外层 IR
// 枚举全集（运行时单一来源）；类型走下面的 type import
import {
    SCOPES, ASK_EVENTS, MODEL_PROTOCOLS, PERMISSION_ORDERS, PERMISSION_EFFECTS,
    PERMISSION_MODES, ASK_DECISIONS, RECALL_MODES,
} from './types.js'
import type {
    AgentSpec, GraphStore, Handle,
    JsonStore, LogStore, QueueStore, Scope, UseInput,
} from './types.js'

// ---------- 蓝图三合一：createBlueprint（flow 传 execute 跑记录；deserialize 传 ir 走重放） ----------

/**
  * createBlueprint：造一个 Blueprint。flow() 传 execute（跑 body 并记录），
  * deserialize() 传 ir（重放记录的结构）。两者共用 run / serialize / toGraph。
  */
export function createBlueprint(opts: BlueprintOptions): Blueprint {
    // current = 这个 Blueprint 此刻持有的 IR。flow 出生是空信封（nodes / edges 空数组）：
    // 首次 run 之前 serialize 给的就是它，首次 run 用记录的结构刷新；反序列化的蓝图出生带记录的 IR。
    let current = opts.ir ?? { kind: 'blueprint' as const, version: IR_VERSION, name: opts.name, nodes: [], edges: [] }
    let replayHandles: Handle[] = []                  // 上一次重放创建的 when 订阅
    let generation = 0                                // 重放代号：并发 run 时只有最新一代的订阅存活
    const cancelReplay = () => {
        for (const handle of replayHandles) {                       // 逐个取消上次重放创建的 when 订阅
            handle.cancel()
        }
        replayHandles = []                                          // 表清空：重复调幂等
    }
    const blueprint: Blueprint = {
        name: opts.name,
        get ir() { return current },
        async run(input) {
            if (opts.execute) {
                const out = await opts.execute(input)   // 跑 body，拿到结果（或错误）+ 记录的节点 / 边
                // IR 信封一处造：version 从 IR_VERSION（本文件单一 const）；每次 run 刷新结构（input 不同，静态展开可能不同）。
                // 失败 run 照常刷新：错误前记下的结构进 IR，刷新后错误原样抛出。
                // 并发 run：IR 被后跑完的那次覆盖（结构是快照，不是历史）。
                current = {
                    kind: 'blueprint', version: IR_VERSION, name: opts.name, nodes: out.nodes, edges: out.edges,
                }
                if ('error' in out) throw out.error
                return out.result
            }
            const thisGeneration = ++generation
            cancelReplay()                            // 先取消上次重放的订阅：重复 run 不翻倍
            // 重放跑在记录会话外：嵌在外层 flow body 里 run 时（ADAS 形状），重放节点不双记进外层 IR。
            const out = await withoutRecording(() => replay(current, input))
            // 并发 run：重放期间有更新的一代起跑，这批订阅已被取代——立即取消，不漏订阅。
            if (thisGeneration !== generation) {
                for (const handle of out.handles) {
                    handle.cancel()
                }
                return out.result
            }
            replayHandles = out.handles
            return out.result
        },
        /** 序列化当前持有的 IR。flow 首次 run 之前拿到的是空信封（nodes / edges 空数组），首次 run 刷新。 */
        serialize() { return JSON.stringify(current, null, 2) },  // 缩进 2 格，进 git 好读 diff
        toGraph() { return toGraph(current) },
        cancelSubscriptions: cancelReplay,
    }
    return blueprint
}

// ---------- Blueprint 的两个类型定义（放业务后面，和文件尾的 IR 类型同一原则：打开文件先读调用示例和 createBlueprint） ----------

export interface Blueprint {
    name: string
    readonly ir: BlueprintIR        // 实现是 getter：current 随 run 刷新，对外只读
    run(input?: unknown): Promise<unknown>
    serialize(): string
    toGraph(): { nodes: GraphNode[]; edges: GraphEdge[]; params: { name: string; version: number } }
    /** 取消上一次重放创建的 when 订阅。幂等；run 重放时也会自动先取消旧的，重复 run 不翻倍。 */
    cancelSubscriptions(): void
}

// Blueprint 的两种来源是判别联合：flow 传 execute（跑 body + 记节点 / 边，IR 信封由 createBlueprint 造）；
// 反序列化蓝图传 ir，run 走重放。另一成员的 execute?: undefined / ir?: undefined 让属性访问合法，
// run() 里的真值判断收窄到对应来源。
type BlueprintOptions = {
    name: string
    // 成功回 { result, nodes, edges }；body 抛错回 { error, nodes, edges }（nodes / edges 是失败前记下的结构）。
    // run() 两种都照常刷新 IR，error 在刷新后原样抛出——失败 run 不丢记录。
    execute: (input: unknown) => Promise<
        { result: unknown; nodes: IRNode[]; edges: IREdge[] } | { error: unknown; nodes: IRNode[]; edges: IREdge[] }
    >
    ir?: undefined
} | {
    name: string
    ir: BlueprintIR
    execute?: undefined
}

// ---------- IR 校验（系统边界） ----------

// scope 兜底单一来源：IR store 节点没记 scope 就是 DEFAULT_SCOPE（和 store.ts 四工厂同一规则）。
// validateIR 的 qualified 名表、replay 的 storeIds 名字表、replayStore 的工厂重建三处共用。
function scopeOf(node: Extract<IRNode, { kind: 'store' }>): Scope {
    return node.scope ?? DEFAULT_SCOPE
}

// validateIR：IR 进重放引擎前的唯一关口。先 zod 校验结构（坏字段报位置；op 的参数形状 / 个数由 schema 按 op 强制），
// 再交叉校验四步，顺序读下来：① 建去重表（节点 id / store 限定名 / agent 名）② 查边端点 ③ 逐节点查引用（op / run / when）
// ④ 有 warm run 时 IR 里必须有 when 节点（驱动者）。
function validateIR(raw: unknown): BlueprintIR {
    const parsed = IRSchema.safeParse(raw)                              // 先 zod 校验结构：坏字段在这里报位置
    if (!parsed.success) {
        const issues = parsed.error.issues.map(issue => `${issue.path.join('.') || '(根)'}: ${issue.message}`).join('; ')
        throw new Error(`IR 校验失败：${issues}`)                       // 所有 issue 拼一条报出，不只报第一个
    }
    const ir = parsed.data                            // z.infer 就是 BlueprintIR，无 cast
    const tables = nameTables(ir)                     // 第一步：建去重表，重复的在这里点名
    checkEdgeEndpoints(ir, tables.ids)                // 第二步：边端点必须是已声明的节点
    checkNodeRefs(ir, tables)                         // 第三步：逐节点查引用（op / run / when）
    checkWarmDrivers(ir)                              // 第四步：有 warm run 时必须有 when 节点驱动
    return ir
}

// 建去重表：节点 id（边端点和各类引用按它查）、store 节点 id + store 类型（op.store 引用和
// op ↔ store 类型对应按它们查）、store 限定名（when.source.store 的 qualified 形按它解析）、
// agent 名（run.agent / when.agent 按它查）。
// 重复在建表时就点名：重复 id / 限定名 / agent 名是同一个东西的两份声明，重放的名字表先到先得
// 会静默吞掉后一份（agent 名记录端已去重——flow.ts recordAgentInstance，重名只会来自手写 IR）。
function nameTables(ir: BlueprintIR) {
    const ids = new Set(ir.nodes.map(n => n.id))                    // 节点 id 集合：边端点和各类引用按它查
    if (ids.size !== ir.nodes.length) throw new Error('IR 有重复的节点 id')   // 重复 id 在建表时就点名
    const storeNodes = ir.nodes.filter(n => n.kind === 'store')     // 挑出 store 节点：op.store 引用和类型对应按下面两张表查
    const storeIds = new Set(storeNodes.map(n => n.id))                  // store 节点 id 集合：op.store 引用按它查
    const storeTypes = new Map(storeNodes.map(n => [n.id, n.type]))     // 节点 id → store 类型：op ↔ store 类型对应按它查
    // qualified 名表（与重放 resolveStore 同一拼接规则：store.ts 的 qualify + scopeOf）。
    const storeQualified = new Set<string>()
    for (const node of storeNodes) {
        const qualified = qualify(node.name, scopeOf(node))         // 拼 qualified 名（基名@scope）：when.source.store 的 qualified 形按它解析
        if (storeQualified.has(qualified)) throw new Error(`IR 有重复的 store 限定名 ${qualified}`)   // 重复限定名在建表时就点名
        storeQualified.add(qualified)                               // 进 qualified 名表
    }
    const agentNames = new Set<string>()                            // agent 名集合：run.agent / when.agent 按它查
    for (const node of ir.nodes) {
        if (node.kind !== 'agent') continue                         // 只看 agent 节点
        if (agentNames.has(node.spec.name)) throw new Error(`IR 有重复的 agent 名 ${node.spec.name}`)   // 重复 agent 名在建表时就点名
        agentNames.add(node.spec.name)                              // 进 agent 名表
    }
    return { ids, storeIds, storeTypes, storeQualified, agentNames }   // 五张表交给调用方：validateIR 的四步按它们查
}

// 边端点必须是已声明的节点：ref 边指 agent 节点，control 边指 spawn / repeat 的子结构。
function checkEdgeEndpoints(ir: BlueprintIR, ids: Set<string>): void {
    for (const edge of ir.edges) {                                  // 每条边都查
        if (!ids.has(edge.from) || !ids.has(edge.to)) throw new Error(`IR 边 ${edge.from} → ${edge.to} 引用不存在的节点`)   // 边的两端必须是已声明的节点：悬空引用在这点名
    }
}

// 逐节点查引用（表已由 nameTables 建好、重复已拒，这里只查"引用存在、类型对应"）：
// op 的 store 引用和 op ↔ store 类型对应、run / when 的 agent 引用、when 的源。
function checkNodeRefs(ir: BlueprintIR, tables: ReturnType<typeof nameTables>): void {
    for (const node of ir.nodes) {
        if (node.kind === 'op') {
            if (!tables.storeIds.has(node.store)) throw new Error(`op ${node.id} 引用的 store 节点 ${node.store} 不存在`)
            // op ↔ store 类型对应（OP_DEFS 单一表）：json save / queue push 族 / log append 族 / graph 节点边族，坏组合在这里点名。
            const storeType = tables.storeTypes.get(node.store)
            if (storeType !== OP_DEFS[node.op].store) {
                throw new Error(`op ${node.id}（${node.op}）应引用 ${OP_DEFS[node.op].store} store，实际 ${storeType}`)
            }
        }
        // run.agent 必须指向已声明的 agent（spec.name）：重放按名字找实例，名字表里没有就在这里点名
        if (node.kind === 'run' && !tables.agentNames.has(node.agent)) {
            throw new Error(`run ${node.id} 引用的 agent ${node.agent} 不存在`)
        }
        if (node.kind === 'when') {
            // when.agent 可选（事件 / 文件 / cron 源不需要驱动者）；给了就必须存在：重订阅靠 agent.run(payload) 驱动
            if (node.agent !== undefined && !tables.agentNames.has(node.agent)) {
                throw new Error(`when ${node.id} 引用的 agent ${node.agent} 不存在`)
            }
            if (typeof node.source === 'string') {
                // 字符串源（事件名 / 文件路径 / cron）和 when() 入口共用同一份校验（checkWhenSource，when.ts 单一来源）：
                // 拼错的事件名 / 不合法的 cron 在 deserialize 就点名，不等到 run() 重放重订阅时才炸。
                // 文件源路径离线校验不了，重放时才检查（见文件头 IR 说明）。
                checkWhenSource(node.source, `when ${node.id}`)
            } else {
                // store 源两级解析（和重放的 resolveStore 同一套）：节点 id 或 qualified 名，都查不到就点名
                const ref = node.source.store
                if (!tables.storeIds.has(ref) && !tables.storeQualified.has(ref)) {
                    // 常见原因：store 句柄建在别的 flow，本 IR 没长出对应的 store 节点——四工厂的句柄带 decl，
                    // when() 会自动补记；手写句柄没有 decl，手写 IR 得自己写这个 store 节点。
                    throw new Error(
                        `when ${node.id} 的 store 源 ${ref} 不存在（应是 store 节点 id 或 qualified 名）；` +
                        `store 句柄建在别的 flow 时本 IR 需要它自己的 store 节点（四工厂的句柄带 decl、when() 自动补记，手写句柄要自己写）`,
                    )
                }
            }
        }
    }
}

// warm run 的驱动者交叉校验：warm run 重放时跳过、靠 when 订阅接管驱动（replay 的 warm 分支）。
// 整份 IR 一个 when 节点都没有时，这些 run 重放静默跳过、没有任何信号——手写 IR 也能标 warm，
// 在边界点名：要么补一个 when 节点，要么别标 warm。
function checkWarmDrivers(ir: BlueprintIR): void {
    if (!ir.nodes.some(node => node.kind === 'run' && node.warm === true)) return   // 没有 warm run：不用管
    if (ir.nodes.some(node => node.kind === 'when')) return                          // 有 when 节点驱动
    throw new Error('IR 有 warm 的 run 节点但没有 when 节点：warm run 重放跳过、靠 when 订阅驱动，缺驱动者会静默跳过这些 run')
}

/**
  * deserialize(json)：从 serialize 的 JSON 重建 Blueprint。系统边界：validateIR 完整校验
  * （kind / version 字面量由 zod 强制，坏字段报位置）。
  * 重建出来的蓝图 run() 走重放——store 重建声明、agent 用 Agent.from(spec) 重建（source 原文在 spec 里逐字保留）、
  * op / run / when / ask 按记录重跑。
  */
export function deserialize(json: string): Blueprint {
    const ir = validateIR(JSON.parse(json))
    return createBlueprint({ name: ir.name, ir })
}

// ---------- 重放引擎 ----------

// store 句柄聚合：联合是诚实的——句柄是四种之一，不是交叉类型"都有方法"的谎言。
type AnyStore = JsonStore<unknown> | QueueStore<unknown> | LogStore<unknown> | GraphStore

// 重放的 store 条目：type 是 store 节点的类型（replayStore 填），handle 是具体类型的句柄。
// 判别联合：op switch 经 storeHandleOf 按目标类型收窄到具体句柄，cast 只剩 storeHandleOf 里那一处。
type ReplayStoreEntry =
    | { type: 'json'; handle: JsonStore<unknown> }
    | { type: 'queue'; handle: QueueStore<unknown> }
    | { type: 'log'; handle: LogStore<unknown> }
    | { type: 'graph'; handle: GraphStore }

// op 的目标句柄：entry.type 由 replayStore 按 store 节点填；validateIR 保证 op ↔ store 对应（OP_DEFS 单一表）。
// 重载按目标类型给具体句柄，实现只交回联合——cast 零处（TS 连不起"op 字面量 ⇒ entry.type ⇒ 句柄具体类型"这两层，重载就是那座桥）。
function storeHandleOf(entry: ReplayStoreEntry, type: 'json'): JsonStore<unknown>
function storeHandleOf(entry: ReplayStoreEntry, type: 'queue'): QueueStore<unknown>
function storeHandleOf(entry: ReplayStoreEntry, type: 'log'): LogStore<unknown>
function storeHandleOf(entry: ReplayStoreEntry, type: 'graph'): GraphStore
function storeHandleOf(entry: ReplayStoreEntry, _type: StoreType): AnyStore {
    return entry.handle
}

// 重放上下文：节点 id → store 条目；agent 名 → 实例（validateIR 拒重复 agent 名，一名一实例）。
interface ReplayContext {
    stores: Map<string, ReplayStoreEntry>
    agents: Map<string, Agent>
    storeIds: Map<string, string>        // qualified 名（基名@scope）→ store 节点 id（when.source 的 qualified 形按它解析）
    result: unknown                      // run / ask / op 里最后一个非 undefined 的产出，当 body 的返回值
    handles: Handle[]                    // 本次重放创建的 when 订阅
}

async function replay(ir: BlueprintIR, input: unknown): Promise<{ result: unknown; handles: Handle[] }> {
    const context: ReplayContext = {
        stores: new Map(),               // 节点 id → store 句柄（第一遍建好）
        agents: new Map(),               // spec.name → agent 实例（第一遍建好）
        storeIds: new Map(),             // qualified 名 → 节点 id（when 的 store 源按它解析）
        result: undefined,               // 最后一个非 undefined 产出，当重放返回值
        handles: [],                     // 本次重放创建的 when 订阅
    }
    // 第一遍：store 句柄和 agent 实例全部先建好，名字表一起建——when 的 initial 触发、op 引用都可能赶在对应节点走到之前。
    for (const node of ir.nodes) {
        if (node.kind === 'store') {
            replayStore(node, context)
            // qualified 名（与 validateIR 同一拼接规则：store.ts 的 qualify + scopeOf）→ 节点 id。
            const qualified = qualify(node.name, scopeOf(node))
            context.storeIds.set(qualified, node.id)   // validateIR 已拒重复 qualified 名：直接 set
        } else if (node.kind === 'agent') {
            // spec 已过 AgentSpecSchema 完整校验：直接重建可跑 spec（use 经 useEntry rebuild 端补回 run 占位）。
            const spec = node.spec
            // validateIR 已拒重复 agent 名（记录端也按名字去重）：一名一实例，直接 set。
            context.agents.set(spec.name, Agent.from(rebuildSpec(spec)))
        }
    }
    // 第二遍：按记录顺序线性重放。spawn / repeat 的子结构已经按执行顺序排在节点序列里（flow.ts 的 forkRecording），
    // 走到就重放，不用再展开；并发时序不还原，操作顺序还原。
    for (const node of ir.nodes) {
        if (node.kind === 'run' && node.warm) continue     // warm run：调用方 context.warm 显式标的，when 订阅接管驱动，不重跑
        const value = await replayNode(node, input, context)
        if (value !== undefined) context.result = value
    }
    return { result: context.result, handles: context.handles }
}

// 穷尽 switch 的编译哨兵：参数类型是 never，传非 never 就是编译错。
// OP_DEFS（op 单一表）增长时 replayOp 的 switch 必须跟着长；IRNode 的 kind 增长时 replayNode 的必须跟着长——不许静默空跑。
function assertNever(value: never): never {
    throw new Error(`未处理的分支：${String(value)}`)
}

// 重放单个节点。
async function replayNode(node: IRNode, input: unknown, context: ReplayContext): Promise<unknown> {
    switch (node.kind) {
        case 'store':
        case 'agent':
            return                                        // 第一遍已经建好
        case 'run': {
            // agent 引用 = spec.name：validateIR 保证它在名字表里（agentNames 和 context.agents 同一套）。
            const agent = context.agents.get(node.agent)!
            // input 是记录时快照：hasInput true（记录时显式传参，哪怕是 undefined）照传；
            // 没有 hasInput：记了 input 就用记的，没记落 flow 的 input。
            const useRecorded = node.hasInput === true || node.input !== undefined
            return agent.run(useRecorded ? node.input : input)
        }
        case 'op':
            return replayOp(node, context)                // op 分派在下面的 replayOp（validateIR 保证 op ↔ store 对应）
        case 'spawn':
        case 'repeat':
            return                                        // 子结构在节点序列里线性重放；count/times/until/fallback 只是记录信息
        case 'when': {
            // run 回调是闭包进不了 JSON，重放只有 agent.run(payload) 一条驱动：没记 agent 的 when 节点
            // 没有驱动者——抛清晰错，不静默空跑。（手写 IR 可以不记 agent；flow 记录端 opts.agent 原样透传。）
            if (node.agent === undefined) {
                throw new Error(`when 节点 ${node.id} 没有记 agent：重放只能靠 agent.run(payload) 再驱动，调用 when 时传 { agent }`)
            }
            // agent 过滤跟着重放（和原订阅同语义）：事件源只认这个 instance 自己的 emit；
            // store / 文件 / cron 源不读这个字段，传着无害。
            const agent = context.agents.get(node.agent)!              // validateIR 保证 when.agent 在名字表里，第一遍已建实例
            // source 是 store 引用时解析回第一遍建好的句柄；事件 / 文件 / cron 源是字符串原样。
            const source = typeof node.source === 'string' ? node.source : resolveStore(context, node.source.store)
            context.handles.push(when(source, {
                matcher: node.matcher, debounce: node.debounce, initial: node.initial, agent,
                run: payload => agent.run(payload),
            }))
            return                                                 // 订阅随重放存活；下次重放 / cancelSubscriptions() 取消
        }
        case 'ask':
            // schema 是闭包，进不了 JSON：passthrough（原样返回回答值，不校验）；
            // default / timeout / comment / event / tool 原样记：重放的卡片语义不和原调用静默变。
            // 挂死警告：手写 IR 的 ask 既无 default 又无 timeout 时，重发卡片后没人答就永久挂在这里
            //（ask 无超时兜底，等人拍到板为止）——重放前给这两个字段至少给一个。
            return ask(node.prompt, { parse: (value: unknown) => value }, {
                default: node.default, options: node.options, timeout: node.timeout,
                comment: node.comment, event: node.event, tool: node.tool,
            })
        default: return assertNever(node)                // IRNode 加了 kind 而这里没分支：编译错
    }
}

// op 节点重放：按 op 分派到对应 store 句柄的方法。storeHandleOf 按目标类型收窄到具体句柄；
// value 形状由 zod 按 op 在边界强制，这里按 op 收窄直接拿 typed value，无元组 cast。
function replayOp(node: Extract<IRNode, { kind: 'op' }>, context: ReplayContext): unknown {
    const entry = context.stores.get(node.store)!         // validateIR 保证 store 引用存在
    switch (node.op) {
        case 'save': return storeHandleOf(entry, 'json').save(node.value)   // json 覆写：value 就是当时存的值
        case 'push': return storeHandleOf(entry, 'queue').push(node.value)  // queue 单条投递：value 是那条
        case 'pushAll': return storeHandleOf(entry, 'queue').pushAll(node.value)   // queue 批量投递：value 是数组
        case 'take': {
            const queue = storeHandleOf(entry, 'queue')
            return queue.empty() ? undefined : queue.take()                                 // 空队列当取不到，不挂死重放
        }
        case 'append': {
            // 记录是 [{ id, value }]：展开 values，ids 回喂 append 复用原 id，update(id) 不断。
            // at（append 时间戳）不进 IR：重放时 store 给每条重新 Date.now()，条目带的是重放时刻的时间戳——
            // 按 at 排序 / 算 recency 时和记录端漂移。
            const entries = node.value
            const log = storeHandleOf(entry, 'log')
            return log.append(entries.map(item => item.value), entries.map(item => item.id))
        }
        case 'update': {
            // IR 记 [id, 实际应用的补丁]（store.ts 记录端：rest 是拆掉 importance 的补丁，importance 给了才折回）：
            // 重放的 log.update(id, patch) 和活端走同一份补丁的三条路——普通对象浅合并 rest、非对象整体替换、空补丁不动原值——精确还原；
            // 条目级 importance（补丁的 importance 键）被 update 拆进 entry.importance，value 自带的 importance 字段留在 value，两端不分叉。
            // 手写 IR 给非对象：当空补丁，原值不动。
            const [id, patch] = node.value
            const log = storeHandleOf(entry, 'log')
            return typeof patch === 'object' && patch !== null
                ? log.update(id, patch as Record<string, unknown>)
                : log.update(id, {})
        }
        case 'updateNode': {
            // store.ts 记的是 [type, id, 合并后过 schema 的完整节点]：三参展开，重放合并结果一致
            const [type, id, patch] = node.value
            return storeHandleOf(entry, 'graph').updateNode(type, id, patch)
        }
        case 'addNode': {
            const [type, value] = node.value
            return storeHandleOf(entry, 'graph').addNode(type, value)
        }
        case 'addEdge': {
            const [type, fromId, toId] = node.value
            return storeHandleOf(entry, 'graph').addEdge(type, fromId, toId)
        }
        case 'removeEdge': {
            const [type, fromId, toId] = node.value
            return storeHandleOf(entry, 'graph').removeEdge(type, fromId, toId)
        }
        default: return assertNever(node)        // OP_DEFS 加了 op 而这里没分支：编译错（node 已收窄到 never）
    }
}

// store 节点重建：name 是基名，scope 走 scopeOf 兜底（没记就是 DEFAULT_SCOPE）——工厂里
// qualify 无条件拼回 qualified 名（和记录端同一规则）。
// graph 按记录的 nodes 声明建类型表（passthrough { parse }——store.ts 只用 parse，重放不重新校验；
// GraphOptions.nodes 收 SchemaDecl，无 cast），edges 纯数据原样；其余三种只带 scope（json 另带 default）。
// schema 在 IR 里，重放不重建校验。
function replayStore(node: Extract<IRNode, { kind: 'store' }>, context: ReplayContext): void {
    const scope = scopeOf(node)
    switch (node.type) {
        case 'graph': {
            const nodes: Record<string, { parse: (value: unknown) => unknown }> = {}
            for (const type of Object.keys(node.nodes ?? {})) {
                nodes[type] = { parse: value => value }
            }
            const handle = store.graph(node.name, { scope, nodes, edges: node.edges })
            context.stores.set(node.id, { type: 'graph', handle })   // 重建 graph 句柄（passthrough 节点声明）
            return
        }
        case 'json': {
            const handle = store.json(node.name, { scope, default: node.default })
            context.stores.set(node.id, { type: 'json', handle })   // 重建 json 句柄（带 default）
            return
        }
        case 'queue': {
            const handle = store.queue(node.name, { scope })
            context.stores.set(node.id, { type: 'queue', handle })   // 重建 queue 句柄
            return
        }
        case 'log': {
            const handle = store.log(node.name, { scope })
            context.stores.set(node.id, { type: 'log', handle })   // 重建 log 句柄
            return
        }
        default:
            return assertNever(node.type)                 // STORE_TYPES 加了类型而这里没分支：编译错（node.type 收窄到 never）
    }
}

// when.source.store 的两级解析，第一级：ref → store 节点 id。先按节点 id 直查；
// 查不到再按 qualified 名查名字表（storeIds，第一遍为全部 store 节点建好）。
// validateIR 保证 ref 是两者之一，storeIds.get 这里不会 miss。
function storeNodeIdOf(context: ReplayContext, ref: string): string {
    if (context.stores.has(ref)) return ref
    return context.storeIds.get(ref)!
}

// 第二级：节点 id → 句柄（validateIR 保证 op ↔ store 对应，stores 表必有这个 id）。
function resolveStore(context: ReplayContext, ref: string): AnyStore {
    return context.stores.get(storeNodeIdOf(context, ref))!.handle
}

// ---------- IR 类型（单一来源：zod schema，TS 类型全部 z.infer 推导） ----------
// 放业务后面是故意的：打开文件先读调用示例和 createBlueprint；上面 createBlueprint / validateIR / 重放引擎
// 引用的 IR_VERSION / IRSchema / OP_DEFS / 各 *Schema / 编译期哨兵全在这面墙里（运行时才消费，定义顺序不影响）。

// 四种 store 类型（IR store 节点 type 字段的取值全集）；StoreType 由它推导
const STORE_TYPES = ['json', 'queue', 'log', 'graph'] as const
export type StoreType = (typeof STORE_TYPES)[number]

// op 单一表：op 名 → 目标 store 类型 + value 形状。TS 类型 / OpNodeSchema 成员的 value 形状 /
// validateIR 的 op ↔ store 对应（坏组合在这里点名）/ 重放 switch 穷尽性都从这张表推导。
// 内部单一表（不进包出口，宿主要用再说）；check-imports 规则 6 正则读源码核对 op 全集。
// 加 op 清单（以此一处为准）：① 下面表里加一条 ② OpNodeSchema 加一个成员（opSchemaSentinel 编译哨兵逼着跟）
// ③ replayOp 的 switch 加分支（assertNever 编译哨兵逼着跟，漏了编译错）
// ④ store.ts 对应工厂方法没调 trackOp 的补上调用（check-imports 规则 6 守着：OP_DEFS 每个键必须在
//   store.ts 源码出现 op: '<键>'，漏补直接红）：
//   save→json() 的 save、push / pushAll / take→queue() 的 push / pushAll / take、append / update→log() 的 append / update、
//   addNode / updateNode / addEdge / removeEdge→graph() 的对应方法。
const OP_DEFS = {
    save:       { store: 'json',  value: z.unknown() },
    // push / take 记下的值可能是 undefined（queue<unknown> push undefined / take 到 undefined）：
    // JSON.stringify 会丢 undefined 键，IR 里就没这个键——z.unknown() 本身接受 undefined、键天然可缺，照常过；
    // 重放时缺键即 value undefined，语义不变。
    push:       { store: 'queue', value: z.unknown() },
    pushAll:    { store: 'queue', value: z.array(z.unknown()) },
    take:       { store: 'queue', value: z.unknown() },
    append:     { store: 'log',   value: z.array(z.object({ id: z.string(), value: z.unknown() })) },
    update:     { store: 'log',   value: z.tuple([z.string(), z.unknown()]) },
    updateNode: { store: 'graph', value: z.tuple([z.string(), z.string(), z.record(z.string(), z.unknown())]) },
    addNode:    { store: 'graph', value: z.tuple([z.string(), z.looseObject({ id: z.string() })]) },
    addEdge:    { store: 'graph', value: z.tuple([z.string(), z.string(), z.string()]) },
    removeEdge: { store: 'graph', value: z.tuple([z.string(), z.string(), z.string()]) },
} as const
export type OpName = keyof typeof OP_DEFS

// 边的两种 kinds：ref / control（含义见文件头 IR 说明）；EdgeKind 由它推导
const EDGE_KINDS = ['ref', 'control'] as const
export type EdgeKind = (typeof EDGE_KINDS)[number]

// IR 版本：单一 const，导出给测试和手写 IR 的调用方用。
// IRSchema 的 version 字面量和 createBlueprint 造 IR 信封都用它（flow.ts 不碰版本号），升版本只改这里。
export const IR_VERSION = 1

const ScopeSchema = z.enum(SCOPES)   // scope 枚举单一来源：types.ts 的 SCOPES

// when 节点的 source：字符串当事件名 / 文件路径 / cron；{ store: 引用 } 当 store 变更源
// （qualified 句柄名或 store 节点 id，两级解析见 resolveStore）。
const WhenSourceSchema = z.union([z.string(), z.object({ store: z.string() })])
export type WhenNodeSource = z.infer<typeof WhenSourceSchema>

// op 节点：value 形状取 OP_DEFS 表（单一来源；元组长度就是参数个数，append 是 [{ id, value }] 对）。
// 成员数组显式列出而非 map 生成——zod 判别联合的类型推导要每个成员的 op 字面量互不相同，
// map 生成会把所有成员压成同一形状（op: OpName、value: 平铺联合），op ↔ value 的对应就丢了
// （store.ts trackOp 的 OpCall 和重放 switch 的按 op 收窄都靠这份对应）。
const opBase = { id: z.string(), kind: z.literal('op'), store: z.string() }
// 成员与上方 OP_DEFS 一一对应（加 op 清单在 OP_DEFS 处）；每行右注释 = 目标 store + 动作。
const OpNodeSchema = z.discriminatedUnion('op', [
    z.object({ ...opBase, op: z.literal('save'), value: OP_DEFS.save.value }),          // json 覆写
    z.object({ ...opBase, op: z.literal('push'), value: OP_DEFS.push.value }),          // queue 单条投递（value 可缺：undefined / 缺键都行）
    z.object({ ...opBase, op: z.literal('pushAll'), value: OP_DEFS.pushAll.value }),    // queue 批量投递
    z.object({ ...opBase, op: z.literal('take'), value: OP_DEFS.take.value }),          // queue 单条取走（value 可缺）
    z.object({ ...opBase, op: z.literal('append'), value: OP_DEFS.append.value }),      // log 追加一条
    z.object({ ...opBase, op: z.literal('update'), value: OP_DEFS.update.value }),      // log 更新一条
    z.object({ ...opBase, op: z.literal('updateNode'), value: OP_DEFS.updateNode.value }), // graph 更新节点
    z.object({ ...opBase, op: z.literal('addNode'), value: OP_DEFS.addNode.value }),    // graph 加节点
    z.object({ ...opBase, op: z.literal('addEdge'), value: OP_DEFS.addEdge.value }),    // graph 加边
    z.object({ ...opBase, op: z.literal('removeEdge'), value: OP_DEFS.removeEdge.value }), // graph 删边
])

// SerializedUse 的 tool 成员（schema 是单一来源）：run 闭包不进 JSON，parameters 是 JSON Schema。
const SerializedToolSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()),
    timeout: z.number().optional(),
})

/** 序列化工具成员：parameters 是 JSON Schema（useEntry serialize 端从 zod 转）；agent.ts 认得这个形状，原样喂 core。 */
export type SerializedTool = z.infer<typeof SerializedToolSchema>

// spec.use 的完整校验（递归联合）：手写 IR 的脏 use 在系统边界就被点名。
// 成员顺序即解析语义：tool 成员排在组选项成员前——{name,...} 先命中 tool；{fileRegex} / {} 没有 name，落到组选项。
// 四个成员与 SerializedUse 的手写联合一一对应（编译期哨兵守着，分叉即编译错）。
const UseGroupSchema = z.string()                                          // 组名 / 通配符
const UseNestedSchema = z.array(z.lazy(() => SerializedUseSchema))         // 工具数组 / 组选项数组 / 嵌套
// 组选项：strict——{name: 42} 这类缺 parameters 的坏工具在这里被点名，不当组选项吞掉
const UseOptionsSchema = z.object({ fileRegex: z.string().optional() }).strict()
const SerializedUseSchema: z.ZodType<SerializedUse> = z.union(
    [UseGroupSchema, UseNestedSchema, SerializedToolSchema, UseOptionsSchema],
)

// agent spec 的完整校验：字段和 AgentSpec（types.ts）一一对应，use 是 SerializedUse 数组（递归过 SerializedUseSchema）。
// model / permissions 用 looseObject：ModelConfig / PermissionsConfig 本来就带宿主扩展字段（索引签名），已知字段按形状校验，其余原样透传。
const ModelConfigSchema = z.looseObject({
    // model 是透传位（同 ModelConfig）：字符串模型名或模型实例对象，SDK 不查内部
    model: z.unknown().optional(),
    baseURL: z.string().optional(),
    apiKey: z.string().optional(),
    protocol: z.enum(MODEL_PROTOCOLS).optional(),
})

const SystemSpecSchema = z.looseObject({
    prompt: z.string(),
    memory: z.looseObject({
        project: z.string().optional(), user: z.string().optional(),
        rules: z.string().optional(), auto: z.boolean().optional(),
    }).optional(),
})

const PermissionsSchema = z.looseObject({
    order: z.enum(PERMISSION_ORDERS).optional(),
    rules: z.array(z.looseObject({
        action: z.string(), resource: z.string(), effect: z.enum(PERMISSION_EFFECTS),
    })).optional(),
    defaultMode: z.enum(PERMISSION_MODES).optional(),
    askTimeout: z.number().optional(),
    askDefault: z.looseObject({ decision: z.enum(ASK_DECISIONS), reason: z.string().optional() }).optional(),
})

const AgentSpecSchema = z.looseObject({
    name: z.string(),
    description: z.string().optional(),
    model: ModelConfigSchema.optional(),
    system: z.union([z.string(), SystemSpecSchema]).optional(),
    use: z.array(SerializedUseSchema).optional(),
    recall: z.enum(RECALL_MODES).optional(),
    permissions: PermissionsSchema.optional(),
    workingDir: z.string().optional(),
    source: z.string().optional(),
})

/** IR agent 节点的 spec 类型（AgentSpecSchema 推导）：serializeSpec 序列化进去的松散形。 */
export type AgentSpecIR = z.infer<typeof AgentSpecSchema>

const NodeSchema = z.discriminatedUnion('kind', [
    // store：记 store 声明（基名 / scope / 类型；json/queue/log 的 schema、json 的 default、graph 的 nodes/edges）。
    // 丢 embedder / metric 这些运行时闭包。重放按声明重建句柄，和活 flow 共享 name+scope 注册表。
    z.object({
        id: z.string(), kind: z.literal('store'), type: z.enum(STORE_TYPES),
        name: z.string(), scope: ScopeSchema.optional(),
        default: z.unknown().optional(), schema: z.unknown().optional(),
        nodes: z.record(z.string(), z.unknown()).optional(),
        edges: z.record(z.string(), z.object({ from: z.string(), to: z.string() })).optional(),
    }),
    // agent：记 spec（纯数据配置，逐字段过 AgentSpecSchema 校验：name / description / model / system / recall /
    // permissions / workingDir / source）；宿主扩展字段 looseObject 透传（ModelConfig 本来就带索引签名）。重放用 Agent.from(spec) 重建。
    z.object({
        id: z.string(), kind: z.literal('agent'),
        spec: AgentSpecSchema,
    }),
    // run：记 agent 名（spec.name，引用键）和 input 快照（hasInput 表示记录时显式传参，哪怕是 undefined）；
    // 丢 run 闭包。重放按快照重跑 agent.run；warm 的跳过（when 订阅接管驱动）。
    z.object({
        id: z.string(), kind: z.literal('run'), agent: z.string(),
        input: z.unknown().optional(), hasInput: z.boolean().optional(), warm: z.boolean().optional(),
    }),
    // spawn：只记 count / limit / sync 信息；丢子函数闭包——子结构已按执行顺序排在节点序列里，重放线性重跑，并发时序不还原。
    z.object({
        id: z.string(), kind: z.literal('spawn'), count: z.number(),
        limit: z.number().optional(), sync: z.boolean().optional(),
    }),
    // repeat：记 times / until / fallback 的有无；丢 task / until / fallback 闭包。重放按记录顺序跑，不重新决定循环次数。
    z.object({
        id: z.string(), kind: z.literal('repeat'),
        times: z.number().optional(), until: z.boolean().optional(), fallback: z.boolean().optional(),
    }),
    // when：记 source（事件名 / 文件路径 / cron 字符串，或 { store: 引用 }）、matcher / debounce / initial / agent 名；
    // 丢 run 闭包。重放重订阅，靠 agent.run(payload) 驱动。
    z.object({
        id: z.string(), kind: z.literal('when'),
        source: WhenSourceSchema, matcher: z.string().optional(), debounce: z.number().optional(),
        initial: z.boolean().optional(), agent: z.string().optional(),
    }),
    // ask：记 prompt 和卡片语义（tool / options / default / timeout / comment / event）；丢 schema 闭包。
    // 重放用 passthrough（回答不重新校验），按记录的语义落地。
    z.object({
        id: z.string(), kind: z.literal('ask'), prompt: z.string(),
        tool: z.string().optional(),
        options: z.array(z.string()).optional(), default: z.unknown().optional(), timeout: z.number().optional(),
        comment: z.boolean().optional(), event: z.enum(ASK_EVENTS).optional(),
    }),
    // op（OpNodeSchema）：记 op + store 节点 id + value（形状由 OP_DEFS 按 op 强制）。重放按 op 分派到对应 store 句柄方法（replayOp）。
    OpNodeSchema,
])

// 一条边：from / to 节点 id + kind
const EdgeSchema = z.object({ from: z.string(), to: z.string(), kind: z.enum(EDGE_KINDS) })

// 整份蓝图的顶层校验：kind / version / name / nodes / edges，deserialize 的唯一关口
const IRSchema = z.object({
    kind: z.literal('blueprint'), version: z.literal(IR_VERSION), name: z.string(),
    nodes: z.array(NodeSchema),
    edges: z.array(EdgeSchema),
})

// TS 类型全部从 zod schema 推导（单一来源）；字段语义的注释在上面的 schema 成员处。
export type IRNode = z.infer<typeof NodeSchema>
export type IREdge = z.infer<typeof EdgeSchema>
export type BlueprintIR = z.infer<typeof IRSchema>

// agent 侧的 wire 类型（IRSchema 里 agent spec 逐字段校验，见 AgentSpecSchema）。
// 序列化进 IR 的 .use() 条目：工具对象转 SerializedTool（run 闭包不进 JSON），组名 / 组选项原样。
// 递归绕不开：递归 schema 的 z.infer 循环推导是 TS2502/2456（实测），所以联合手写在先、schema 注解它；
// 手写联合和 SerializedUseSchema 的四成员由下方编译期哨兵看守（一边加减成员另一边没跟 = 编译错）。
export type SerializedUse = SerializedTool | string | { fileRegex?: string } | SerializedUse[]

// agent 节点的 spec：纯数据部分原样（含 source 原文），use 转可序列化形。
export type SerializedAgentSpec = Omit<AgentSpec, 'use'> & { use?: SerializedUse[] }

// ---------- 编译期哨兵：手写类型和 zod schema 是同一契约的两份表示，分叉 = 编译错 ----------

// AgentSpec（types.ts 运行时形状）↔ AgentSpecSchema（IR 逐字段校验）：比键集合。
// looseObject 的 z.infer 带索引签名（keyof 被吞成 string），键集取 schema 的 shape 属性（ZodObject 契约：shape 就是字段表）。
type SchemaShape<S> = S extends { shape: infer Shape } ? Shape : never
type SpecKeyDivergence =
    | Exclude<keyof AgentSpec, keyof SchemaShape<typeof AgentSpecSchema>>
    | Exclude<keyof SchemaShape<typeof AgentSpecSchema>, keyof AgentSpec>
// 哨兵：键集分叉 → 声明类型变成非 never 的键联合，true 不再可赋值，编译错在这里（报错信息带着分叉的键）。
const specSchemaSentinel: [SpecKeyDivergence] extends [never] ? true : SpecKeyDivergence = true

// SerializedUse（手写递归联合）↔ SerializedUseSchema（四成员）：比成员形状，双向。
// schema 成员 infer 是单一来源：组名 / 通配符 | 嵌套数组 | SerializedTool | 组选项（.strict()）。
type SchemaUseMember =
    | z.infer<typeof UseGroupSchema> | z.infer<typeof UseNestedSchema> | SerializedTool | z.infer<typeof UseOptionsSchema>
type UseDivergence = [SerializedUse] extends [SchemaUseMember]
    ? ([SchemaUseMember] extends [SerializedUse] ? never : SchemaUseMember)
    : SerializedUse
const useSchemaSentinel: [UseDivergence] extends [never] ? true : UseDivergence = true

// OP_DEFS（op 单一表）的键 ↔ OpNodeSchema 成员的 op 字面量集合：比键集，双向。
// OP_DEFS 加了 op 忘加 schema 成员（或反之）= 编译错；trackOp 调用点编译期守不了，靠上方加 op 清单；
// replayOp 的 assertNever 是第三道关。
type OpSchemaLiteral = z.infer<typeof OpNodeSchema>['op']
type OpDivergence = Exclude<OpName, OpSchemaLiteral> | Exclude<OpSchemaLiteral, OpName>
const opSchemaSentinel: [OpDivergence] extends [never] ? true : OpDivergence = true

/** toGraph 的节点：id / kind 来自 IR 原文；label 是给块编辑器显示的人话标签（见 label()）；data 是 IR 原文，供展开节点详情。 */
export interface GraphNode { id: string; kind: IRNode['kind']; label: string; data: IRNode }
/** toGraph 的边：source / target 是两端节点 id（IR 的 from / to 按块编辑器习惯改名），kind 原样（ref / control）。 */
export interface GraphEdge { source: string; target: string; kind: EdgeKind }

// ---------- 记录端序列化与重放端还原（一份规则：两端是 useEntry 的两个 mode） ----------

// 单函数两端：mode 'serialize'（记录端：spec → 可序列化形）/ 'rebuild'（重放端：可序列化形 → 可跑 spec）。
// 分类判定只此一处，两端消费同一判定：
//   string = 组名 / 通配符，原样；
//   array  = 工具数组 / 组选项数组，逐项递归；
//   tool   = 有名对象：serialize 把 parameters 转 JSON Schema（toolSchemaOf 三步策略）、run 闭包不进 JSON；
//            rebuild 补回 run 占位（宿主没补实现在调用时报清楚）；
//   group  = 组选项（{fileRegex}），纯数据原样。
// 分工：useEntryDeep 是递归本体（无重载，mode 是运行时联合，嵌套递归不会挑错重载）；
// useEntry 的重载只管最外层形状：serialize 端出 SerializedUse，rebuild 端出 UseInput。
function useEntryDeep(entry: unknown, mode: 'serialize' | 'rebuild'): unknown {
    if (typeof entry === 'string') return entry                                          // 组名 / 通配符：原样
    if (Array.isArray(entry)) return entry.map(item => useEntryDeep(item, mode))         // 数组：逐项递归
    if (entry === null || typeof entry !== 'object' || !('name' in entry)) return entry  // 组选项（{fileRegex}）：纯数据原样
    if (mode === 'rebuild') {
        // rebuild 补回 run 占位：原实现是闭包进不了 JSON，调用时报清楚怎么补
        return {
            ...entry,
            run: () => { throw new Error(`工具 ${entry.name} 的实现是闭包，重放丢失：宿主重新 .use() 真实对象或 Agent.Tool.load`) },
        }
    }
    // 'name' in entry 收窄后 TS 不认联合成员（ToolDefinition 和 SerializedTool 是两种形状），
    // cast 到两者共有的松散形状：parameters 是 zod 或现成 JSON Schema，toolSchemaOf 都认。
    const tool = entry as {
        name: string; description?: string; parameters: z.ZodType | Record<string, unknown>; timeout?: number
    }
    return {
        name: tool.name,
        description: tool.description,
        parameters: toolSchemaOf(tool.name, tool.parameters),   // zod → JSON Schema；现成的 JSON Schema 原样（三步策略）
        timeout: tool.timeout,
    }
}
function useEntry(entry: UseInput, mode: 'serialize'): SerializedUse
function useEntry(entry: SerializedUse, mode: 'rebuild'): UseInput
function useEntry(entry: unknown, mode: 'serialize' | 'rebuild'): unknown {
    return useEntryDeep(entry, mode)
}

/**
  * serializeSpec：spec → 可序列化形：纯数据部分原样（source 原文逐字保留），use 逐项过 useEntry serialize 端。
  * use 没给就不写字段（不造空数组，保持 IR 的"原样"契约；rebuildSpec 同样对齐）。
  * AgentSpecIR 的 cast：SystemSpec / PermissionRule 这类公共接口没有索引签名，IR 的 looseObject 有；
  * 序列化值逐字相同（纯数据原样），类型差异只在索引签名这一层。
  */
export function serializeSpec(spec: AgentSpec): AgentSpecIR {
    const { use, ...rest } = spec
    // apiKey 不进 IR：明文密钥不该进 git / 喂模型。stripApiKey 递归剥掉所有 apiKey 键
    //（和 store json default / ask default 的剥离同一份，utils/api-key.ts）；复制着剥，不动运行时 spec。
    // 重放端 Agent.from 拿到的是没 key 的 spec：宿主从 env 或 spec 合并补回（apiKey 是运行时凭据，不是结构）。
    const plain = stripApiKey(rest) as Omit<AgentSpec, 'use'>
    return (use === undefined ? plain : { ...plain, use: use.map(item => useEntry(item, 'serialize')) }) as AgentSpecIR
}

// 序列化 spec → 可跑的 AgentSpec：use 逐项过 useEntry rebuild 端（补回 run 占位）；
// 重载把 rebuild 端产出绑成 UseInput，不用再 cast。
function rebuildSpec(spec: SerializedAgentSpec): AgentSpec {
    const { use, ...rest } = spec
    return use === undefined ? rest : { ...rest, use: use.map(item => useEntry(item, 'rebuild')) }
}

// ---------- 可视化出口 ----------

function toGraph(ir: BlueprintIR) {
    // op 节点只记 store 节点 id（记录器流水号 n17，人读不出是哪个 store）：先扫 store 节点建 id → 名字表，
    // op 标签就能显示 store 名（和 store 分支的 store:名字 同一人话口径），见 label()。
    const storeNames = new Map(ir.nodes.filter(n => n.kind === 'store').map(n => [n.id, n.name]))
    return {
        // 节点：人话标签（label()）给块编辑器显示，data 是 IR 原文供展开节点详情
        nodes: ir.nodes.map(n => ({ id: n.id, kind: n.kind, label: label(n, storeNames), data: n })),
        // 边：from / to 改名 source / target（块编辑器的习惯叫法），kind 原样保留
        edges: ir.edges.map(e => ({ source: e.from, target: e.to, kind: e.kind })),
        // 蓝图名和 IR 版本：编辑器标题栏用
        params: { name: ir.name, version: ir.version },
    }
}

// 节点的人话标签，给块编辑器显示。run 的 agent 字段本来就是名字，直接用。布局（position）是编辑器的事，库不管。
// storeNames：store 节点 id → 名字（toGraph 扫一遍建好），op 标签靠它把流水号换回 store 名。
function label(n: IRNode, storeNames: Map<string, string>): string {
    switch (n.kind) {
        case 'store': return `store:${n.name}`
        case 'agent': return n.spec.name
        case 'run': return `run:${n.agent}`
        case 'spawn': return `spawn×${n.count}`
        case 'repeat': return `repeat×${n.times ?? '?'}`
        case 'when': return `when:${typeof n.source === 'string' ? n.source : n.source.store}`
        case 'ask': {
            let end = Math.min(20, n.prompt.length)                          // 截前 20 个码元：prompt 可能很长，标签是给编辑器的短标
            // 截点落在代理对中间（前一个字符是高代理、配对没取全）就退一位：不留半个代理对的乱码。
            // end = 0 时 charCodeAt(-1) 给 NaN，NaN 比较恒 false，不会误退。
            const prev = n.prompt.charCodeAt(end - 1)
            if (end < n.prompt.length && prev >= 0xd800 && prev <= 0xdbff) end--
            return `ask:${n.prompt.slice(0, end)}`
        }
        case 'op': return `${n.op}:${storeNames.get(n.store)!}`             // validateIR（checkNodeRefs）保证 op.store 命中 store 节点，! 就是那条边界
        default: return assertNever(n)                  // IRNode 加了 kind 而这里没分支：编译错
    }
}

// ---------- 包入口命名空间 ----------

// plan 的公共 API：blueprint.run / serialize / deserialize / toGraph 都在。
// deserialize 重建 Blueprint；run / serialize / toGraph 让手写字面 IR（对象或 JSON 字符串）直接走同一条执行路径。
export const blueprint = {
    deserialize,
    run: (source: BlueprintIR | string, input?: unknown): Promise<unknown> => toBlueprint(source).run(input),
    serialize: (source: BlueprintIR | string): string => toBlueprint(source).serialize(),
    toGraph: (source: BlueprintIR | string) => toBlueprint(source).toGraph(),
}

// 字面 IR 对象或 serialize 出的 JSON 字符串 → Blueprint。对象也过 validateIR：手写 IR 同样是系统边界。
function toBlueprint(source: BlueprintIR | string): Blueprint {
    if (typeof source === 'string') return deserialize(source)
    return createBlueprint({ name: source.name, ir: validateIR(source) })
}
