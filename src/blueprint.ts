/*
 blueprint：蓝图的存档与执行。一个 Blueprint 三合一——可执行（run）、可序列化 JSON（serialize / deserialize）、可可视化（toGraph）。

 为什么三件住一个文件：一次改动常横跨三件——加一个 op 要同时动多处（清单只写一处，见 OP_DEFS 处注释）；
 改一个 spec 字段要动 AgentSpecSchema + serializeSpec / rebuildSpec + 编译期哨兵。拆成三个文件会让同一份改动散在三处，
 OP_DEFS / 哨兵 / validateIR 还得各架转出口桥。六个 ---------- 分区块划清边界，700 出头是翻页成本，比跨文件跳小。

 调用示例：
   import { flow, blueprint } from 'agent-sdk'
   const bp = flow('artex', async context => { ... })
   await bp.run({ target: 'example.com' })        // 跑 body 并记录结构（IR 刷新）
   const json = bp.serialize()                     // JSON IR，进 git / store / 喂模型
   const restored = blueprint.deserialize(json)    // 从 JSON 重建
   await restored.run({ target: 'example.com' })   // 重放记录的结构，照样能跑
   restored.cancelSubscriptions()                  // 取消重放创建的 when 订阅（重复 run 也会自动先取消旧的）
   const graph = bp.toGraph()                      // { nodes, edges, params } 给块编辑器

   手写字面 IR 走同一条执行路径（plan：blueprint.run / serialize / toGraph 都可用）：
   const ir = { kind: 'blueprint', version: IR_VERSION, name: 'hand', nodes: [...], edges: [] }   // 版本号单一来源 = 下方 IR_VERSION const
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
     run    agent 是 agent 的 spec.name；input 是这次 run 收到的输入。
     op     store 是 store 节点 id；value 是操作参数——元组长度就是参数个数、append 是 [{ id, value }] 对，
            形状由 zod 按 op 强制；append 记 [{ id, value }] 对（重放把 ids 回喂 append，复用原 id），
             update / updateNode 记合并终值（重放合并 / 替换精确还原）。
   节点引用契约：agent 引用一律 spec.name（run.agent / when.agent）；op.store 一律 store 节点 id；
   op ↔ store 类型对应由 validateIR 查（OP_DEFS 单一表）。
   when.source.store：qualified 句柄名（handle.name 原样，唯一）或 store 节点 id（手写 IR）；解析见 resolveStore。
   边 kind：ref（run→agent）/ control（spawn/repeat→子结构）。

 运行时边界（闭包不硬序列化）：
   flow 的 body、spawn 子函数、repeat 的 fn/until/fallback、when 的 run 回调、ask 的 schema、工具的 run 实现、
   log 的 embedder 都是闭包，进不了 JSON。IR 只记数据影子：值、名字、有无（until?/fallback? 记 true）。
   重放 = 按记录顺序线性重跑：store 先按记录的声明重建，agent 用 Agent.from(spec) 重建，op / run 依次重放，
   when 按 source/matcher/agent 重订阅（run 回调丢成 agent.run(payload)），ask 用 passthrough schema + 记录的
   default / timeout / comment / event 落地（卡片语义不静默变）。when 节点必须记了 agent（when() 调用的 opts.agent）：重放没有 run 回调，
   没记 agent 的 when 节点重放抛清晰错——不静默空跑。
   run 节点重跑规则：调用方用 context.warm(agent) 显式标过的 run 重放跳过（when 订阅接管驱动）；
   没标的 run 照记录重跑。手写 IR 没有 warm 标记，全部重跑。
   run 节点的 input 是记录时的快照：hasInput true（记录时显式传参，哪怕是 undefined）照传；
   没有 hasInput：记了 input 就用记的，没记落 flow 的 input。不按新的 flow input 重算。
   take op 空队列：记录端 take 阻塞等 push（消息循环语义），重放侧空队列当取不到（undefined），不挂死重放。
   重放返回值是 run / ask / op 里最后一个非 undefined 的产出（body 的返回值是 runtime 算的，不进 IR）。
   嵌在外层 flow body 里 run（ADAS 的 deserialize().run()）：重放跑在记录会话外（Recorder 的 withoutRecording），
   重放的 store / agent / op / when 节点不双记进外层 IR。
   同一蓝图重复 run：先取消上一次重放的 when 订阅再订阅新的，不翻倍；cancelSubscriptions() 手动取消。
   并发 run：重放代号（generation）分新旧，只有最新一代的 when 订阅存活，旧一代跑完即取消，不漏订阅。
   deserialize / blueprint.run 是系统边界：IR 进这里先过 zod 完整校验（节点 / 边 / 引用 / op 白名单 / 参数形状），坏 IR 报错带位置。
   重放的 store 走同一份 name+scope 注册表：和正在跑的 flow 共享黑板（store 的核心契约），重放写入对活 flow 可见；
   要隔离就换 scope，或 useBackend 换后端。
   原生 JS（let / for 静态展开 / Promise.all / Math.random）是 runtime，不在 IR 里；运行时变量在执行 trace 里。
*/

import { z } from 'zod'
import { Agent } from './agent.js'
import { store, DEFAULT_SCOPE, qualify } from './store.js'
import { when } from './when.js'
import { ask } from './ask.js'
import { toolSchemaOf } from './utils/json-schema.js'
import { withoutRecording } from './utils/recording.js'
// 枚举全集（运行时单一来源）；类型走下面的 type import
import {
    SCOPES, ASK_EVENTS, MODEL_PROTOCOLS, PERMISSION_ORDERS, PERMISSION_EFFECTS,
    PERMISSION_MODES, ASK_DECISIONS, RECALL_MODES,
} from './types.js'
import type {
    AgentSpec, GraphStore, Handle,
    JsonStore, LogStore, QueueStore, Scope, UseInput,
} from './types.js'

// ---------- IR 类型（单一来源：zod schema，TS 类型全部 z.infer 推导） ----------

const STORE_TYPES = ['json', 'queue', 'log', 'graph'] as const
export type StoreType = (typeof STORE_TYPES)[number]

// op 单一表：op 名 → 目标 store 类型 + value 形状。TS 类型 / OpNodeSchema 成员的 value 形状 /
// validateIR 的 op ↔ store 对应（坏组合在这里点名）/ 重放 switch 穷尽性都从这张表推导。
// 加 op 清单（以此一处为准）：① 下面表里加一条 ② OpNodeSchema 加一个成员
// ③ replayNode 的 switch 加分支（assertNever 编译哨兵逼着跟，漏了编译错）④ store.ts 对应工厂方法没调 trackOp 的补上调用。
const OP_DEFS = {
    save:       { store: 'json',  value: z.unknown().optional() },
    // push / take 的 value optional：记下的值可能是 undefined（queue<unknown> push undefined / take 到 undefined），
    // JSON.stringify 会丢 undefined 键，IR 里就没这个键——optional 让校验过；重放时缺键即 value undefined，语义不变。
    push:       { store: 'queue', value: z.unknown().optional() },
    pushAll:    { store: 'queue', value: z.array(z.unknown()) },
    take:       { store: 'queue', value: z.unknown().optional() },
    append:     { store: 'log',   value: z.array(z.object({ id: z.string(), value: z.unknown() })) },
    update:     { store: 'log',   value: z.tuple([z.string(), z.unknown()]) },
    updateNode: { store: 'graph', value: z.tuple([z.string(), z.string(), z.record(z.string(), z.unknown())]) },
    addNode:    { store: 'graph', value: z.tuple([z.string(), z.looseObject({ id: z.string() })]) },
    addEdge:    { store: 'graph', value: z.tuple([z.string(), z.string(), z.string()]) },
    removeEdge: { store: 'graph', value: z.tuple([z.string(), z.string(), z.string()]) },
} as const
export type OpName = keyof typeof OP_DEFS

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
const OpNodeSchema = z.discriminatedUnion('op', [
    z.object({ ...opBase, op: z.literal('save'), value: OP_DEFS.save.value }),
    z.object({ ...opBase, op: z.literal('push'), value: OP_DEFS.push.value }),
    z.object({ ...opBase, op: z.literal('pushAll'), value: OP_DEFS.pushAll.value }),
    z.object({ ...opBase, op: z.literal('take'), value: OP_DEFS.take.value }),
    z.object({ ...opBase, op: z.literal('append'), value: OP_DEFS.append.value }),
    z.object({ ...opBase, op: z.literal('update'), value: OP_DEFS.update.value }),
    z.object({ ...opBase, op: z.literal('updateNode'), value: OP_DEFS.updateNode.value }),
    z.object({ ...opBase, op: z.literal('addNode'), value: OP_DEFS.addNode.value }),
    z.object({ ...opBase, op: z.literal('addEdge'), value: OP_DEFS.addEdge.value }),
    z.object({ ...opBase, op: z.literal('removeEdge'), value: OP_DEFS.removeEdge.value }),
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
const UseOptionsSchema = z.object({ fileRegex: z.string().optional() }).strict()   // 组选项：strict——{name: 42} 这类缺 parameters 的坏工具在这里被点名，不当组选项吞掉
const SerializedUseSchema: z.ZodType<SerializedUse> = z.union([UseGroupSchema, UseNestedSchema, SerializedToolSchema, UseOptionsSchema])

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
    z.object({
        id: z.string(), kind: z.literal('store'), type: z.enum(STORE_TYPES),
        name: z.string(), scope: ScopeSchema.optional(),
        default: z.unknown().optional(), schema: z.unknown().optional(),
        nodes: z.record(z.string(), z.unknown()).optional(),
        edges: z.record(z.string(), z.object({ from: z.string(), to: z.string() })).optional(),
    }),
    // spec 逐字段校验（AgentSpecSchema）：name / description / model / system / recall / permissions / workingDir / source；
    // 宿主扩展字段 looseObject 透传（ModelConfig 本来就带索引签名）。
    z.object({
        id: z.string(), kind: z.literal('agent'),
        spec: AgentSpecSchema,
    }),
    z.object({
        id: z.string(), kind: z.literal('run'), agent: z.string(),
        input: z.unknown().optional(), hasInput: z.boolean().optional(), warm: z.boolean().optional(),
    }),
    z.object({
        id: z.string(), kind: z.literal('spawn'), count: z.number(),
        limit: z.number().optional(), sync: z.boolean().optional(),
    }),
    z.object({
        id: z.string(), kind: z.literal('repeat'),
        times: z.number().optional(), until: z.boolean().optional(), fallback: z.boolean().optional(),
    }),
    z.object({
        id: z.string(), kind: z.literal('when'),
        source: WhenSourceSchema, matcher: z.string().optional(), debounce: z.number().optional(),
        initial: z.boolean().optional(), agent: z.string().optional(),
    }),
    z.object({
        id: z.string(), kind: z.literal('ask'), prompt: z.string(),
        options: z.array(z.string()).optional(), default: z.unknown().optional(), timeout: z.number().optional(),
        comment: z.boolean().optional(), event: z.enum(ASK_EVENTS).optional(),
    }),
    OpNodeSchema,
])

const EdgeSchema = z.object({ from: z.string(), to: z.string(), kind: z.enum(EDGE_KINDS) })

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
type SchemaUseMember = z.infer<typeof UseGroupSchema> | z.infer<typeof UseNestedSchema> | SerializedTool | z.infer<typeof UseOptionsSchema>
type UseDivergence = [SerializedUse] extends [SchemaUseMember]
    ? ([SchemaUseMember] extends [SerializedUse] ? never : SchemaUseMember)
    : SerializedUse
const useSchemaSentinel: [UseDivergence] extends [never] ? true : UseDivergence = true

export interface GraphNode { id: string; kind: IRNode['kind']; label: string; data: IRNode }
export interface GraphEdge { source: string; target: string; kind: EdgeKind }

// ---------- IR 校验（系统边界） ----------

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
    execute: (input: unknown) => Promise<{ result: unknown; nodes: IRNode[]; edges: IREdge[] }>
    ir?: undefined
} | {
    name: string
    ir: BlueprintIR
    execute?: undefined
}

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
        for (const handle of replayHandles) {
            handle.cancel()
        }
        replayHandles = []
    }
    const blueprint: Blueprint = {
        name: opts.name,
        get ir() { return current },
        async run(input) {
            if (opts.execute) {
                const out = await opts.execute(input)   // 跑 body，拿到结果 + 记录的节点 / 边
                // IR 信封一处造：version 从 IR_VERSION（本文件单一 const）；每次 run 刷新结构（input 不同，静态展开可能不同）。
                current = {
                    kind: 'blueprint', version: IR_VERSION, name: opts.name, nodes: out.nodes, edges: out.edges,
                }
                return out.result
            }
            const gen = ++generation
            cancelReplay()                            // 先取消上次重放的订阅：重复 run 不翻倍
            // 重放跑在记录会话外：嵌在外层 flow body 里 run 时（ADAS 形状），重放节点不双记进外层 IR。
            const out = await withoutRecording(() => replay(current, input))
            // 并发 run：重放期间有更新的一代起跑，这批订阅已被取代——立即取消，不漏订阅。
            if (gen !== generation) {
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

// scope 兜底单一来源：IR store 节点没记 scope 就是 DEFAULT_SCOPE（和 store.ts 四工厂同一规则）。
// validateIR 的 qualified 名表、replay 的 storeIds 名字表、replayStore 的工厂重建三处共用。
function scopeOf(node: Extract<IRNode, { kind: 'store' }>): Scope {
    return node.scope ?? DEFAULT_SCOPE
}

// validateIR：IR 进重放引擎前的唯一关口。先 zod 校验结构（坏字段报位置；op 的参数形状 / 个数由 schema 按 op 强制），
// 再交叉校验：节点 id 唯一、边端点存在、op 的 store 引用和 op ↔ store 类型对应、agent 引用存在、when 的 store 源存在。
function validateIR(raw: unknown): BlueprintIR {
    const parsed = IRSchema.safeParse(raw)                              // 先 zod 校验结构：坏字段在这里报位置
    if (!parsed.success) {
        const issues = parsed.error.issues.map(issue => `${issue.path.join('.') || '(根)'}: ${issue.message}`).join('; ')
        throw new Error(`IR 校验失败：${issues}`)                       // 所有 issue 拼一条报出，不只报第一个
    }
    const ir = parsed.data                            // z.infer 就是 BlueprintIR，无 cast
    const ids = new Set(ir.nodes.map(n => n.id))      // 全部节点 id：边端点和各类引用都按它查
    if (ids.size !== ir.nodes.length) throw new Error('IR 有重复的节点 id')
    const storeNodes = ir.nodes.filter(n => n.kind === 'store')
    const storeIds = new Set(storeNodes.map(n => n.id))          // store 节点 id 集合：op.store 引用按它查
    const storeTypes = new Map(storeNodes.map(n => [n.id, n.type]))   // 节点 id → store 类型：op ↔ store 类型对应按它查
    // qualified 名表（与重放 resolveStore 同一拼接规则：store.ts 的 qualify + scopeOf）：when.source.store 的 qualified 形按它解析。
    // 查重：同名同 scope 是同一个 store 的两份声明，重放的 storeIds 先到先得会静默吞掉后一份，在这里点名。
    const storeQualified = new Set<string>()
    for (const node of storeNodes) {
        const qualified = qualify(node.name, scopeOf(node))
        if (storeQualified.has(qualified)) throw new Error(`IR 有重复的 store 限定名 ${qualified}`)
        storeQualified.add(qualified)
    }
    const agentNames = new Set(ir.nodes.filter(n => n.kind === 'agent').map(n => n.spec.name))   // agent 名字表：run.agent / when.agent 引用按它查

    for (const edge of ir.edges) {
        if (!ids.has(edge.from) || !ids.has(edge.to)) throw new Error(`IR 边 ${edge.from} → ${edge.to} 引用不存在的节点`)
    }
    for (const node of ir.nodes) {
        if (node.kind === 'op') {
            if (!storeIds.has(node.store)) throw new Error(`op ${node.id} 引用的 store 节点 ${node.store} 不存在`)
            // op ↔ store 类型对应（OP_DEFS 单一表）：json save / queue push 族 / log append 族 / graph 节点边族，坏组合在这里点名。
            const storeType = storeTypes.get(node.store)
            if (storeType !== OP_DEFS[node.op].store) {
                throw new Error(`op ${node.id}（${node.op}）应引用 ${OP_DEFS[node.op].store} store，实际 ${storeType}`)
            }
        }
        if (node.kind === 'run' && !agentNames.has(node.agent)) {
            throw new Error(`run ${node.id} 引用的 agent ${node.agent} 不存在`)
        }
        if (node.kind === 'when') {
            if (node.agent !== undefined && !agentNames.has(node.agent)) {
                throw new Error(`when ${node.id} 引用的 agent ${node.agent} 不存在`)
            }
            if (typeof node.source !== 'string') {
                const ref = node.source.store
                if (!storeIds.has(ref) && !storeQualified.has(ref)) {
                    throw new Error(`when ${node.id} 的 store 源 ${ref} 不存在（应是 store 节点 id 或 qualified 名）`)
                }
            }
        }
    }
    return ir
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
// 判别联合：op switch 经 handleOf 按目标类型收窄到具体句柄，cast 只剩 handleOf 里那一处。
type ReplayStoreEntry =
    | { type: 'json'; handle: JsonStore<unknown> }
    | { type: 'queue'; handle: QueueStore<unknown> }
    | { type: 'log'; handle: LogStore<unknown> }
    | { type: 'graph'; handle: GraphStore }

// op 的目标句柄：entry.type 由 replayStore 按 store 节点填；validateIR 保证 op ↔ store 对应（OP_DEFS 单一表）。
// 重载按目标类型给具体句柄，实现只交回联合——cast 零处（TS 连不起"op 字面量 ⇒ entry.type ⇒ 句柄具体类型"这两层，重载就是那座桥）。
function handleOf(entry: ReplayStoreEntry, type: 'json'): JsonStore<unknown>
function handleOf(entry: ReplayStoreEntry, type: 'queue'): QueueStore<unknown>
function handleOf(entry: ReplayStoreEntry, type: 'log'): LogStore<unknown>
function handleOf(entry: ReplayStoreEntry, type: 'graph'): GraphStore
function handleOf(entry: ReplayStoreEntry, _type: StoreType): AnyStore {
    return entry.handle
}

// 重放上下文：节点 id → store 条目；agent 名 → 实例（同名先出现的赢）。
interface ReplayContext {
    stores: Map<string, ReplayStoreEntry>
    agents: Map<string, Agent>
    storeIds: Map<string, string>        // qualified 名（基名@scope）→ store 节点 id（when.source 的 qualified 形按它解析）
    result: unknown                      // run / ask / op 里最后一个非 undefined 的产出，当 body 的返回值
    handles: Handle[]                    // 本次重放创建的 when 订阅
}

async function replay(ir: BlueprintIR, input: unknown): Promise<{ result: unknown; handles: Handle[] }> {
    const context: ReplayContext = {
        stores: new Map(), agents: new Map(), storeIds: new Map(),
        result: undefined, handles: [],
    }
    // 第一遍：store 句柄和 agent 实例全部先建好，名字表一起建——when 的 initial 触发、op 引用都可能赶在对应节点走到之前。
    for (const node of ir.nodes) {
        if (node.kind === 'store') {
            replayStore(node, context)
            // qualified 名（与 validateIR 同一拼接规则：store.ts 的 qualify + scopeOf）→ 节点 id。
            const qualified = qualify(node.name, scopeOf(node))
            if (!context.storeIds.has(qualified)) context.storeIds.set(qualified, node.id)
        } else if (node.kind === 'agent') {
            // spec 已过 AgentSpecSchema 完整校验：直接重建可跑 spec（use 经 useEntry rebuild 端补回 run 占位）。
            const spec = node.spec
            if (!context.agents.has(spec.name)) context.agents.set(spec.name, Agent.from(rebuildSpec(spec)))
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
// OP_DEFS（op 单一表）或 IRNode 的 kind 增长时，replayNode 的 switch 必须跟着长——不许静默空跑。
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
        case 'op': {
            // op 分派：validateIR 保证 op ↔ store 对应（OP_DEFS 单一表）；entry.type 由 replayStore 按 store 节点填。
            // handleOf 按目标类型收窄到具体句柄；value 形状由 zod 按 op 在边界强制，这里按 op 收窄直接拿 typed value，无元组 cast。
            const entry = context.stores.get(node.store)!   // validateIR 保证 store 引用存在
            switch (node.op) {
                case 'save': return handleOf(entry, 'json').save(node.value)   // json 覆写：value 就是当时存的值
                case 'push': return handleOf(entry, 'queue').push(node.value)  // queue 单条投递：value 是那条
                case 'pushAll': return handleOf(entry, 'queue').pushAll(node.value)   // queue 批量投递：value 是数组
                case 'take': {
                    const queue = handleOf(entry, 'queue')
                    return queue.empty() ? undefined : queue.take()                                 // 空队列当取不到，不挂死重放
                }
                case 'append': {
                    // 记录是 [{ id, value }]：展开 values，ids 回喂 append 复用原 id，update(id) 不断。
                    const entries = node.value
                    const log = handleOf(entry, 'log')
                    return log.append(entries.map(item => item.value), entries.map(item => item.id))
                }
                case 'update': {
                    // IR 记 [id, parse 后的合并终值]：对象终值交给活 update 的浅合并（{...current, ...merged}）精确还原
                    // （importance 键给了照旧拆出）；importance 给了而 value 非对象：IR 只记 { importance }，
                    // update 拆出 importance、空补丁不动原值；没给 importance 的非对象终值是空补丁没动过的原值。
                    const [id, merged] = node.value
                    const log = handleOf(entry, 'log')
                    return typeof merged === 'object' && merged !== null
                        ? log.update(id, merged as Record<string, unknown>)
                        : log.update(id, {})
                }
                case 'updateNode': {
                    // store.ts 记的是 [type, id, 合并后过 schema 的完整节点]：三参展开，重放合并结果一致
                    const [type, id, patch] = node.value
                    return handleOf(entry, 'graph').updateNode(type, id, patch)
                }
                case 'addNode': {
                    const [type, value] = node.value
                    return handleOf(entry, 'graph').addNode(type, value)
                }
                case 'addEdge': {
                    const [type, fromId, toId] = node.value
                    return handleOf(entry, 'graph').addEdge(type, fromId, toId)
                }
                case 'removeEdge': {
                    const [type, fromId, toId] = node.value
                    return handleOf(entry, 'graph').removeEdge(type, fromId, toId)
                }
                default: return assertNever(node)        // OP_DEFS 加了 op 而这里没分支：编译错（node 已收窄到 never）
            }
        }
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
            // default / timeout / comment / event 原样记：重放的卡片语义不和原调用静默变。
            return ask(node.prompt, { parse: (value: unknown) => value }, {
                default: node.default, options: node.options, timeout: node.timeout,
                comment: node.comment, event: node.event,
            })
        default: return assertNever(node)                // IRNode 加了 kind 而这里没分支：编译错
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
            context.stores.set(node.id, { type: 'graph', handle: store.graph(node.name, { scope, nodes, edges: node.edges }) })
            return
        }
        case 'json':
            context.stores.set(node.id, { type: 'json', handle: store.json(node.name, { scope, default: node.default }) })
            return
        case 'queue':
            context.stores.set(node.id, { type: 'queue', handle: store.queue(node.name, { scope }) })
            return
        case 'log':
            context.stores.set(node.id, { type: 'log', handle: store.log(node.name, { scope }) })
            return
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

// spec → 可序列化形：纯数据部分原样（source 原文逐字保留），use 逐项过 useEntry serialize 端。
// use 没给就不写字段（不造空数组，保持 IR 的"原样"契约；rebuildSpec 同样对齐）。
// AgentSpecIR 的 cast：SystemSpec / PermissionRule 这类公共接口没有索引签名，IR 的 looseObject 有；
// 序列化值逐字相同（纯数据原样），类型差异只在索引签名这一层。
export function serializeSpec(spec: AgentSpec): AgentSpecIR {
    const { use, ...rest } = spec
    return (use === undefined ? rest : { ...rest, use: use.map(item => useEntry(item, 'serialize')) }) as AgentSpecIR
}

// 序列化 spec → 可跑的 AgentSpec：use 逐项过 useEntry rebuild 端（补回 run 占位）；
// 重载把 rebuild 端产出绑成 UseInput，不用再 cast。
function rebuildSpec(spec: SerializedAgentSpec): AgentSpec {
    const { use, ...rest } = spec
    return use === undefined ? rest : { ...rest, use: use.map(item => useEntry(item, 'rebuild')) }
}

// ---------- 可视化出口 ----------

function toGraph(ir: BlueprintIR) {
    return {
        nodes: ir.nodes.map(n => ({ id: n.id, kind: n.kind, label: label(n), data: n })),
        edges: ir.edges.map(e => ({ source: e.from, target: e.to, kind: e.kind })),
        params: { name: ir.name, version: ir.version },
    }
}

// 节点的人话标签，给块编辑器显示。run 的 agent 字段本来就是名字，直接用。布局（position）是编辑器的事，库不管。
function label(n: IRNode): string {
    switch (n.kind) {
        case 'store': return `store:${n.name}`
        case 'agent': return n.spec.name
        case 'run': return `run:${n.agent}`
        case 'spawn': return `spawn×${n.count}`
        case 'repeat': return `repeat×${n.times ?? '?'}`
        case 'when': return `when:${typeof n.source === 'string' ? n.source : n.source.store}`
        case 'ask': return `ask:${n.prompt.slice(0, 20)}`   // 标签是给编辑器的短标：prompt 可能很长，截前 20 字
        case 'op': return `${n.op}:${n.store}`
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
