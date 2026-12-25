/*
 flow：TS 闭包编排。body 是原生 async 函数，flow 真跑它一遍，把每个组合子调用记成 Blueprint IR——
 结构（节点 + 边 + store + agent spec）进蓝图，原生 JS（let / for 静态展开 / Promise.all / Math.random）留在 runtime。

 调用示例：
   import { flow, store, agent, when } from '@kernel4632/agent-sdk'
   const greet = flow('greet', async context => {
     const trace = store.log('trace', { scope: 'task' })
     const writer = agent('writer').model({ model: 'claude-sonnet-4-5' })
     const answer = await writer.run(context.input)      // agent 节点 + run 节点（input 是记录时快照）
     await trace.append({ text: answer.text })       // op 节点
     return answer.text
   })
   await greet.run('你好')        // 跑 body，同时记录结构，IR 刷新
   greet.serialize()              // JSON IR，进 git / store / 喂模型
   greet.toGraph()                // { nodes, edges, params } 给块编辑器

   // warm run 由调用方显式标记（context.warm），warm 是实例级标记：
   // 标记之前发生的 run 照记录重跑；标记之后该实例的所有 run 重放都跳过（when 订阅接管驱动）
   const demo = flow('warm-demo', async context => {
     const flag = store.json('flag', { scope: 'task' })
     const worker = agent('worker').model({ model: 'm' })
     await worker.run('cold')                           // warm 标记前发生的：重放照跑
     await context.warm(worker).run('warm')             // 标 warm：重放不重跑
     when(flag, { agent: worker, run: () => {} })
     await worker.run('real')                           // 同实例：warm 已标过，重放同样跳过
     return 'done'
   })

 记录边界：
   进 IR：store 工厂调用（声明由 store.ts 的 trackStore 自带）、agent 实例（spec 可序列化形 + source 原文逐字）、
    agent.run（input 快照——剥过 apiKey + hasInput + warm 标记）、spawn / repeat / when / ask 节点、store 变更 op、run→agent ref 边。
    store 和 agent 按身份去重（qualified 名 / spec.name）：同名多次调用共用一个节点。store 运行时真共享状态；
    agent 同名运行时各自独立（各带 history），只有 IR 按名折成一个节点，见 recordAgentInstance。
   不进（闭包留 runtime）：body、spawn 子函数、repeat 的 task/until/fallback、when 的 run 回调、ask 的 schema、
    工具 run 实现、log 的 embedder。IR 只记数据影子：值、名字、有无。
   静态展开：for (let i=0;i<3;i++) a.run(i) 跑三遍记三个 run 节点。

 引用契约（重放端同一套认法）：
    agent 引用 = spec.name（run.agent / when.agent）；op.store = store 节点 id；op ↔ store 类型对应由 validateIR 查（OP_DEFS）。
    when.source.store = qualified 句柄名（handle.name 原样，唯一）；
    重放的 resolveStore 按 id 直查 → 名字表（第一遍为全部 store 节点建好）；契约只留一处：blueprint.ts 的 resolveStore。
    when.agent 记 when() 调用的 opts.agent 实例名：重放没有 run 回调（闭包），只有 agent.run(payload) 一条驱动；
    没记 agent 的 when 节点重放抛清晰错（blueprint.ts），不静默空跑——要让重放能驱动，when() 就传 { agent }。

 组合子接入记录：store / when / spawn / repeat / ask 都从 utils/recording.ts 注册表读——
    本文件顶层 installRecorder 把实现装进注册表，没人静态 import flow.js，任意入口顺序都安全。
    Recorder 的 withoutRecording 把 task 跑在记录会话外（blueprint 重放嵌在外层 flow 里时用：重放节点不进外层 IR）。

 Agent.run 记录：agent.ts 本体在 run() 里直接调注册表的 recordRun（agent 节点 + run 节点 + ref 边）。
*/

import { AsyncLocalStorage } from 'node:async_hooks'             // ALS 把记录会话带进 body 的每个异步深处
import { createBlueprint, serializeSpec } from './blueprint.js'  // 造 Blueprint（记录 + 重放引擎）/ spec 序列化进 IR
import { installRecorder } from './utils/recording.js'           // 顶层把记录实现装进注册表（组合子从注册表读）
import { stripApiKey } from './utils/api-key.js'                 // run input 进 IR 前剥 apiKey（和 store default / ask default / serializeSpec 共用一份）
// 类型全走公共类型枢纽 types.ts：AgentContract 定义在它，IRNode / IREdge 由它转出口（定义在 blueprint.ts），NodeInput 定义在它
import type { AgentContract, IREdge, IRNode, NodeInput } from './types.js'

// flow body 拿到的上下文。input 是调用方传的输入（结构由 userland 定，SDK 不约束形状）；
// 泛型 T 默认 unknown：边界处收窄一次（examples 的 const input = context.input as {...}）。
export interface FlowContext<T = unknown> {
    input: T
    /** 把一个 agent 实例标成 warm：本次记录里它后续的 run 都记成 warm run，重放跳过（when 订阅接管驱动）。
      *  可链式：context.warm(agent).run(...)。不标就照记照重跑——warm 是调用方的意图，SDK 不猜。 */
    warm(agent: AgentContract): AgentContract
    /** 宿主自己挂的字段（session、services 这类）放这：flow() 的第三参 ext 传入，
      *  每次 run 原样给 body。SDK 不管挂了什么，body 原样读。
      *  没有索引签名：context.inputa / context.warmm 这类拼错是编译错，不被 unknown 静默吞掉。 */
    ext?: Record<string, unknown>
}

// 记录会话：一次 run 一份。forkRecording 的 {...session} 快照原始字段、只覆写 parent：
// nodes / edges 是同一数组引用（父子往同一处 push），seq / agents / warmInstances 跟着共享对象引用走，spawn 多根不撞。
// seq 因此是包装对象 { n } 而不是裸数字：spread 按值复制数字，每个 fork 会各计各的、id 撞车；
// 装进对象后 ++session.seq.n 父子改的是同一个计数器。
interface Recording {
    nodes: IRNode[]
    edges: IREdge[]
    parent?: string                     // 当前父节点 id（spawn 子根 / repeat 每轮）
    seq: { n: number }
    // 去重表：IR 按名字只记一份，先到先得：第一次登记建节点，后来的复用 id。不去重的话 validateIR 会拒重复限定名 / 重复 agent 名。
    // store 同名同 scope 运行时真共享状态；agent 同名运行时各自独立（各带 history），只有这张表把它们折进一个节点。
    agents: Map<string, string>         // spec.name → agent 节点 id（同名多实例共用一个节点）
    storeNodes: Map<string, string>     // qualified 名（基名@scope）→ store 节点 id（同名同 scope 多次工厂调用共用一个节点）
    warmInstances: Set<AgentContract>       // context.warm 标过的实例：它们的 run 记 warm
}

// ALS 把记录会话带到 body 里每个异步深处，组合子靠它知道"我在不在记录中"。并发 run、spawn 子任务各拿各的，不串。
// 叫 recordingSession：和本文件的 Recording 接口（会话形状）、utils/recording.ts（注册表）区分——三个东西三个名字。
const recordingSession = new AsyncLocalStorage<Recording | undefined>()

/**
  * flow(name, body, ext?)：把原生 async body 编译成 Blueprint。
  * 每次 run 都真跑一遍 body（原生控制流照旧），同时在 ALS 记录上下文里把结构记下来刷新 IR。
  * body 的返回值就是 run 的返回值；IR 是给 serialize / toGraph / 重放用的结构快照。
  * ext 是宿主自挂的字段（session、services 这类）：建 flow 时传入，每次 run 经 context.ext 给 body。
  */
export function flow<T = unknown>(
    name: string,
    body: (context: FlowContext<T>) => Promise<unknown> | unknown,
    ext?: Record<string, unknown>,
) {
    return createBlueprint({
        name,
        // Blueprint 层的 run(input) 契约是 unknown，body 的 T 是调用方自己的收窄：unknown → T 就这一处边界 cast。
        execute: input => runRecording(body, input as T, ext),
    })
}

// --- 记录会话 ---
// 跑 body 一遍，全程在 ALS 记录上下文里；成功返回 body 结果 + 记录的节点 / 边，body 抛错返回错误 + 已记录的结构
// （IR 信封由 createBlueprint 造：它照常刷新 IR 再把错误抛回调用方）。
// body 抛错不丢记录：失败 run 也进 IR——serialize 拿到失败前记下的结构，重放照跑、失败照抛（agent.ts 的 run 承诺靠这里兑现）。
async function runRecording<T>(
    body: (context: FlowContext<T>) => Promise<unknown> | unknown,
    input: T,
    ext?: Record<string, unknown>,
): Promise<
    { result: unknown; nodes: IRNode[]; edges: IREdge[] } | { error: unknown; nodes: IRNode[]; edges: IREdge[] }
> {
    const session: Recording = {
        nodes: [],                          // 本次 run 记下的 IR 节点（从空表开始）
        edges: [],                          // 本次 run 记下的 IR 边
        seq: { n: 0 },                      // 节点 id 计数器；{n} 包装对象让 fork 共享同一个计数器（见上方 Recording 注释）
        agents: new Map(),                  // spec.name → agent 节点 id（去重表）
        storeNodes: new Map(),              // qualified 名 → store 节点 id（去重表）
        warmInstances: new Set(),           // context.warm 标过的实例：它们的 run 记 warm
    }
    // context.warm：标实例为 warm，recordRun 记 run 节点时读这张表
    const warm = (agent: AgentContract) => {
        session.warmInstances.add(agent)                       // 实例记进 warm 表
        return agent                                           // 返回实例本身：可链式 context.warm(agent).run(...)
    }
    try {
        // input 已是 T：收窄在 flow() 入口做过一次。同步抛（body 不是 async、或第一个 await 前就抛）也在这里接住。
        const result = await recordingSession.run(session, () => body({ input, warm, ext }))
        return { result, nodes: session.nodes, edges: session.edges }
    } catch (error) {
        return { error, nodes: session.nodes, edges: session.edges }
    }
}

// --- 节点与边登记 ---
// recordNode：登记一个节点，返回节点 id。自动从当前父节点连一条 control 边——
// spawn 子根 / repeat 每轮挂到父节点下，组合子不用自己连。
function recordNode(node: NodeInput): string | undefined {
    const session = recordingSession.getStore()               // 取本次 run 的记录会话
    if (!session) return undefined                             // 不在记录中（flow body 外）：不记，给 undefined
    const id = `n${++session.seq.n}`                           // 分配流水号 id（{n} 包装对象让 fork 共享计数器）
    // NodeInput 是 IRNode 联合的分发 Omit（每个成员去掉 id）；联合成员展开加回 id 后 TS 认不出联合形状，
    // cast 到 IRNode——是哪个成员由 node.kind 定，id 已拼上。
    session.nodes.push({ ...node, id } as IRNode)              // 节点进本次 run 的表
    if (session.parent) session.edges.push({ from: session.parent, to: id, kind: 'control' })   // 有父节点（spawn 子根/repeat 每轮）就连一条 control 边
    return id                                                  // 返回 id：调用方拿它挂子节点
}

// recordEdge：显式连一条边。run→agent 用 ref。和 recordNode 同一风格：取记录会话，不在记录中就不记。
function recordEdge(edge: IREdge): void {
    const session = recordingSession.getStore()               // 取记录会话
    if (!session) return                                       // 不在记录中：边不记
    session.edges.push(edge)                                   // 边进本次 run 的表
}

// forkRecording：把 task 挂到 parentId 节点下跑（spawn 子根 / repeat 每轮）。
// 子结构里 recordNode 出来的节点自动连 control 边到 parentId。并发 spawn 各 fork 一份，nodes/edges/seq 共享不串。
function forkRecording(parentId: string, task: () => unknown): unknown {
    const session = recordingSession.getStore()
    if (!session) return task()
    return recordingSession.run({ ...session, parent: parentId }, task)
}

// when 的 store 源解析规则、useEntry / serializeSpec 都在 blueprint.ts（记录和重放同一套分类，一份文件）。

// --- 实例与 store 的去重登记 ---
// recordAgentInstance：把一个 agent 实例登记成 agent 节点（spec 转可序列化形），按 spec.name 去重——
// 同名多实例运行时是独立的（两个 agent('writer') 是两段对话，各带各的 history）；IR 按名折成一个节点，先到先得：
// 重放按名只建一个实例，后一个同名实例的对话丢失。store 的 qualified 名去重运行时真共享，agent 不共享。
// recordRun 和 when 的 agent 引用都走它：when 记了名字但 instance 从没跑过时，recordRun 不会记 agent 节点，
// 重放的 when 订阅（run: agent.run(payload)）就按名字找不到实例——所以引用了就记，不等第一次 run。
function recordAgentInstance(instance: AgentContract): string | undefined {
    const session = recordingSession.getStore()               // 取本次 run 的记录会话
    if (!session) return undefined                             // 不在记录中（flow body 外）：不记，给 undefined
    const known = session.agents.get(instance.spec.name)      // 按 spec.name 查去重表
    if (known !== undefined) return known                          // 已登记：共用同一个 agent 节点
    // id 分配和父节点下的 control 边都是 recordNode 的事；session 在此必非空，! 就是那条边界。
    const agentId = recordNode({ kind: 'agent', spec: serializeSpec(instance.spec) })!
    session.agents.set(instance.spec.name, agentId)           // 登记进去重表：同名之后共用这个节点
    return agentId                                            // 返回 agent 节点 id
}

// recordStore：把一个 store 工厂调用登记成 store 节点，按 qualified 名（基名@scope）去重——
// 同名同 scope 多次调用运行时共享一个 store（store.ts 的 states 同键），IR 也只记一份；
// 命中返回已有 id（不再 push 重复节点，validateIR 的限定名查重就不会炸）。
function recordStore(qualified: string, node: Extract<NodeInput, { kind: 'store' }>): string | undefined {
    const session = recordingSession.getStore()               // 取本次 run 的记录会话
    if (!session) return undefined                             // 不在记录中（flow body 外）：不记，给 undefined
    const known = session.storeNodes.get(qualified)           // 按 qualified 名查去重表
    if (known !== undefined) return known                          // 已登记：共用同一个 store 节点
    const id = recordNode(node)!                                    // session 在此必非空：recordNode 必给 id
    session.storeNodes.set(qualified, id)                     // 登记进去重表：同名之后共用这个节点
    return id                                                 // 返回 store 节点 id
}

// ================= Agent.run 记录（agent.ts 本体经注册表调这里） =================

// recordRun：agent 节点 + run 节点 + run→agent ref 边。run 节点的 agent 字段记 spec.name（和 when.agent 同契约）。
// hasInput：调用方显式传参（哪怕是 undefined）就记下来，重放照传；没传参不记，重放落 flow 的 input。
// input 进 IR 前过 stripApiKey：和 spec / store default / ask default 同纪律——明文密钥不进 git。
// warm：context.warm 标过的实例记 true。
function recordRun(instance: AgentContract, input: unknown, hasInput: boolean): void {
    const session = recordingSession.getStore()
    if (!session) return                                        // 不在记录中：空操作
    const agentId = recordAgentInstance(instance)!          // session 非空：recordAgentInstance 必给 id
    // || undefined：IR 只记 true 不记 false（重放只判 === true），false 写进去只会让 IR 多一堆冗余字段
    const runId = recordNode({
        kind: 'run', agent: instance.spec.name,
        input: hasInput ? stripApiKey(input) : undefined,
        hasInput: hasInput || undefined,
        warm: session.warmInstances.has(instance) || undefined,
    })!    // session 非空（上面已查）：recordNode 必给 id，同 agentId 那条边界
    recordEdge({ from: runId, to: agentId, kind: 'ref' })
}

// 顶层把记录实现装进注册表（utils/recording.ts 是叶子模块，顶层装安全）：
// 组合子都从注册表读，到达的是这一份实现；本文件不再对外导出这些函数。
installRecorder({
    recordNode, forkRecording, recordAgent: recordAgentInstance, recordStore, recordRun,
    isRecording: () => recordingSession.getStore() !== undefined,
    withoutRecording: task => recordingSession.run(undefined, task),   // 重放嵌在外层 flow 里时跑在记录会话外（blueprint.ts）
})
