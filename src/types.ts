/*
 @kernel4632/agent-sdk 公共类型枢纽：八个公共主体（agent / flow / store / when / spawn / repeat / ask / blueprint）的共享类型都从这里进口。
 说实话：types.ts 不是物理定义地——主体自己的类型就定义在主体文件里（IR 在 blueprint.ts、SpawnOpts 在 spawn.ts、
 StoreBackend 在 store.ts、StoreLike / WhenHandle / FilePayload 在 when.ts、FlowContext 在 flow.ts、
 Recorder 在 utils/recording.ts），
 types.ts 把它们转出口（export type ... from），加上自己定义的公共契约（AgentSpec / AgentContract / 四种 store / 权限 / 事件名）；
 Answer / RunEvent / AnswerUsage 是 agent-core 类型的别名（= CoreAnswer 等，core 加字段自动跟上）。
 效果是调用方和主体文件都只认一个进口：`import type ... from './types.js'`（调用方从 '@kernel4632/agent-sdk'）。
 新增共享类型：先定在用它最多的主体文件里，再在 types.ts 转出口；纯公共契约（谁都不专属的）直接定义在 types.ts。

 调用示例：
   import type { AgentSpec, AgentContract, Answer, Handle, PermissionRule, GraphStore } from '@kernel4632/agent-sdk'

 里面有什么：
   agent 一侧   AgentSpec / AgentContract / ModelConfig / SystemSpec / ToolDefinition / RecallMode / Answer
                （AgentContract 是 builder 链 + 实例的公共契约；调用方看到的类型名 Agent 是 agent.ts 的类——
                index.ts 显式导出类，压过这里的星型转出口，所以接口不叫 Agent，避免同名两来源）
   permissions  PermissionRule / PermissionsConfig / PermissionDecision（引擎配置和 emit 的返回）
   事件         LifecycleEvent（生命周期事件全集，LIFECYCLE_EVENTS const 是源头，类型由它推导）/ AskEvent（ask 卡片事件集）/
                WhenOpts / WhenSource / FilePayload（文件源 payload）
   store 一侧   JsonStore / JsonStoreWithDefault / QueueStore / LogStore / GraphStore / GraphChange / SchemaDecl / StoreApi /
                StoreBackend（持久化后端插件接口）/ StoreLike（when 订阅用的 store 句柄公共部分）
   接线         Handle（spawn / when 共有的句柄）；各主体自己定义的选项类型从主体文件转出口
               （FlowContext / SpawnOpts / RepeatOpts / AskOpts ...）
   蓝图         Blueprint / BlueprintIR / IRNode / IREdge / AgentSpecIR（IR 定义在 blueprint.ts，这里转出口）/ NodeInput（由 IRNode 推导、定义在下方）
   记录         Recorder（utils/recording.ts 的注册表接口：flow.ts 装实现，组合子从这里拿 recordNode，flow ↔ store 的环靠它消）
*/

// core 的事件 / 回答 / 用量形状：RunEvent / Answer / AnswerUsage 就是它们
import type { Event as CoreEvent, Answer as CoreAnswer, Usage as CoreUsage } from '@kernel4632/agent-core'
// zod 类型：工具参数（ToolDefinition）和 store schema（SchemaDecl）用它声明
import type { z } from 'zod'
import type { StoreLike } from './when.js'                         // when.ts 定义的 store 句柄公共部分（下面转出口）
import type { IRNode, IREdge } from './blueprint.js'               // IR 节点 / 边（blueprint.ts 定义）：NodeInput 由它推导（下面转出口）

// 各主体已经落地的类型从主体文件转出口，types.ts 保持唯一进口处，定义不搬家。
export type { StoreLike, WhenHandle, FilePayload } from './when.js'
export type { SpawnEvent, ChildSession, SpawnOpts, SpawnChild, SpawnTask } from './spawn.js'
export type { RepeatOpts } from './repeat.js'
export type { AskOpts } from './ask.js'
export type { FlowContext } from './flow.js'
export type { StoreBackend } from './store.js'
export type { Recorder } from './utils/recording.js'
export type {
    Blueprint, BlueprintIR, IRNode, IREdge, AgentSpecIR, EdgeKind, StoreType, WhenNodeSource, OpName,
    SerializedUse, SerializedTool, SerializedAgentSpec, GraphNode, GraphEdge,
} from './blueprint.js'

/** 分发式 Omit：T extends unknown 分发，对联合逐成员套 Omit——
 *  直接对联合套普通 Omit 会把各成员的特有字段磨平，只剩公共部分。
 *  NodeInput（去 id）和 store.ts 的 OpCall（去 kind / store）共用这一份。 */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** recordNode 的入参形状：IR 节点去掉 id（id 由记录器分配）；IRNode 是联合，Omit 走 DistributiveOmit。 */
export type NodeInput = DistributiveOmit<IRNode, 'id'>

// ================= agent =================

/** agent(name) 的返回值契约：builder 链和实例是同一个东西，六个方法全写 spec 字段，写完直接 .run()。
 *  实现是包导出的 Agent 类（调用方 import 到的 Agent 类型就是它）；这里叫 AgentContract 不叫 Agent，
 *  因为显式导出的类会遮蔽星型转出口的同名类型——名字只有一个来源。 */
export interface AgentContract {
    readonly name: string
    readonly spec: AgentSpec
    /** 对话历史：core 是会话消息的唯一写入者，原地追加同一数组（运行时一直在长，类型诚实给 unknown[]）；
     *  SDK recall 只追加 / 替换 compact 标记；swap() 换 spec 保留它。 */
    readonly history: unknown[]

    /** 跑一轮全循环（think→tool→observe，直到模型停调工具或 stop()）。字符串 / 内容块数组直传，
     *  其余序列化成 JSON 文本；结构由 userland 定。
     *  实现用 rest 元组（...args）而不是两个可选参：靠 args.length 区分「没传参」和「显式传 undefined」
     *  （蓝图记录据此决定落不落 input）。 */
    run(input?: unknown, opts?: RunOptions): Promise<Answer>
    /** mid-conversation 换 spec，保留 history（Roo 切 mode / opencode Tab 切 agent 用）。 */
    swap(newSpec: AgentSpec): void
    /** 立即取消当前运行，不等工具。 */
    stop(): void
    /**
     * 触发一个生命周期事件（when(name) 订阅的那套）。
     * @returns 第一个非 undefined 的订阅返回值（decision）；没人订阅或都放行则 undefined。
     */
    emit(event: LifecycleEvent, payload?: unknown): Promise<PermissionDecision | undefined>

    // --- builder：写 spec 字段，返回自身继续链 ---
    /** 模型配置，透传 agent-core Config（model / baseURL / apiKey / protocol / loop / compact / retry ...）。 */
    model(config: ModelConfig): AgentContract
    /** system prompt。对象形式带 memory 四段（project / user / rules / auto）。 */
    system(prompt: string | SystemSpec): AgentContract
    /** 加工具：普通对象（zod parameters）或工具组（'read' / ['edit', {fileRegex}] / 'command' / 'mcp'）。 */
    use(...tools: UseInput[]): AgentContract
    /** agent-core 内部历史召回范围。 */
    recall(mode: RecallMode): AgentContract
    /** permissions 引擎配置（order / rules / defaultMode / askTimeout / askDefault）。 */
    permissions(config: PermissionsConfig): AgentContract
    /** session 启动 cwd，Read/Edit 规则的 anchor。 */
    workingDir(path: string): AgentContract

    /**
     * permissions 引擎入口：这次工具调用怎么办。
     * @param action 工具名（'Bash' / 'Read'）或动作类（'shell'）
     * @param resources 这次调用的资源串（Bash 的 command、Read 的 path ...）；不给 = 没有具体资源
     * @returns 'allow' | 'deny' | 'ask'。多资源合并：any deny > any ask > 全 allow 才 allow；有资源无任何匹配（非全 allow）落 defaultMode。
     */
    evaluate(action: string, resources?: string[]): PermissionEffect
}

/** Agent.from(spec, opts) 的选项：从 JSON spec 重建 per-session 实例。包导出的 Agent 类提供这个静态方法。 */
export interface AgentFromOptions {
    history?: unknown[]     // 重建时带上的历史（resume / fork）
    id?: string             // 实例 id，宿主区分会话用
}

/** spec 是纯数据：能进 store、能被模型生成、能 Agent.from 重建、能 serialize 进蓝图。 */
export interface AgentSpec {
    name: string
    /** 固定角色 agent 不设；模型驱动委派 agent（opencode subagent / Roo mode / Claude Code subagent）设。 */
    description?: string
    model?: ModelConfig
    system?: string | SystemSpec
    /** .use() 收到的原样存着：工具对象 / 组名 / 带选项的组 / 它们的数组。 */
    use?: UseInput[]
    recall?: RecallMode
    permissions?: PermissionsConfig
    workingDir?: string
    /** 原始配置原文（Roo mode frontmatter、opencode agent Markdown）。蓝图 round-trip 逐字保留，SDK 不读它。 */
    source?: string
}

/** 模型协议枚举（运行时单一来源）：ModelProtocol 类型由它推导；blueprint IR 的 z.enum 也用它。 */
export const MODEL_PROTOCOLS = ['chat', 'responses', 'anthropic', 'gemini'] as const

/** 模型协议：用 agent-core 哪个适配器解析。 */
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number]

/** 模型配置：透传 agent-core Config。已知字段列出，其余（providerID、variant 这类宿主字段）原样往下传。
 *  model 是透传位：模型名字符串或模型实例对象（agent-core 的 ModelInput = string | LanguageModel），SDK 不查内部。 */
export interface ModelConfig {
    model?: unknown
    baseURL?: string
    apiKey?: string
    protocol?: ModelProtocol
    [field: string]: unknown
}

/** .system() 的对象形式：prompt 是角色定义，memory 四段按需给路径或开关。 */
export interface SystemSpec {
    prompt: string
    memory?: {
        project?: string    // 项目记忆：CLAUDE.md / AGENTS.md
        user?: string       // 用户记忆：~/.claude/CLAUDE.md
        rules?: string      // path-scoped lazy load：'.claude/rules/*.md'、'.roo/rules-{slug}/*.md'
        auto?: boolean      // auto memory
    }
}

/** 召回范围枚举（运行时单一来源）：RecallMode 类型由它推导；blueprint IR 的 z.enum 也用它。 */
export const RECALL_MODES = ['none', 'far', 'near'] as const

/** .recall() 的范围：agent-core 内部历史。none = 每轮无状态（追加 compact 标记把旧历史折进去，不删消息）；
 *  far = 全量（core 默认，SDK 不动）；near = 只发最近约 NEAR_MESSAGES 条原文
 *  （切点取窗口内第一条 user 消息，一轮不被劈两半）。 */
export type RecallMode = (typeof RECALL_MODES)[number]

/** 工具定义：普通对象，不包装。parameters 是 zod schema 或现成 JSON Schema（普通对象），
 *  run 的参数类型从 parameters 推导。run 用方法语法：工具对象用 satisfies 声明时，
 *  属性语法的 run 会被逆变拒收；方法语法是双变的，args 收窄了的工具对象
 *  （satisfies ToolDefinition<typeof parameters>）能直接进 .use()。 */
export interface ToolDefinition<P extends z.ZodType = z.ZodType> {
    name: string
    description?: string
    parameters: P | Record<string, unknown>
    // context 可选：ToolRunContext 字段全 optional，userland 自己包装的工具本来就不要 context；
    // agent-core 调用时仍传真实 context（tools.ts 的 toCoreTool），要 signal / toolCallId 的工具照拿。
    run(args: z.infer<P>, context?: ToolRunContext): unknown
    timeout?: number        // 毫秒；超时由 agent-core 工具执行层掐断
}

/** 工具 run 拿到的执行上下文，agent-core 在调用时注入。 */
export interface ToolRunContext {
    signal?: AbortSignal
    toolCallId?: string
    onOutput?: (stream: 'stdout' | 'stderr', data: string) => void
}

/** .use() 的元素：工具对象、组名、带选项的组（fileRegex 翻译成 permissions rules），或它们的数组（Roo groups 写法）。 */
export type UseInput = ToolDefinition | ToolDefinition[] | ToolGroup | GroupSpec | UseInput[]

/** 内置工具组名。映射表在 permissions.ts（GROUP_MEMBERS / groupNames）；自定义组名也收，映射不到就当工具名处理。
 *  (string & {})：保住四个字面量组名的自动补全，又收任意自定义组名字符串（& {} 不让联合塌成 string）。 */
export type ToolGroup = 'read' | 'edit' | 'command' | 'mcp' | (string & {})

/** 组的带选项形式：['edit', { fileRegex: '\\.ts$' }]。第二元素必填（选项对象的 fileRegex 才可选）：
 *  单元素 ['edit'] 这种形走裸组名字符串，元组不留 undefined 洞。 */
export type GroupSpec = [ToolGroup, { fileRegex?: string }]

/** run(input, opts) 的选项：onEvent 是 agent-core Callbacks 的流式透传（text-delta / tool-call 等）。 */
export interface RunOptions {
    onEvent?: (event: RunEvent) => void
}

/** 流式事件 = agent-core 的 Event：onEvent 是 core Callbacks 的透传，SDK 不另包一层——
 *  type 区分种类，已知成员的字段有类型（text-delta 的 text 是 string），拼错字段编译期就被拦。 */
export type RunEvent = CoreEvent

/** .run() 的返回 = agent-core Answer：模型停调工具（no-tool）或工具要求停（tool-stop）时给出。
 *  形状单一来源是 core（reason 是 core 的 Reason）：core 加字段镜像自动跟上，不再手抄逐字段。 */
export type Answer = CoreAnswer

/** token 用量 = agent-core Usage。预算闸在 userland：包一层 run() 看它，超了手动 stop()。 */
export type AnswerUsage = CoreUsage

// ================= permissions =================

/** 单条规则：对什么 action 的什么 resource 做什么。resource 支持通配符（Bash(rm *)）、gitignore 语法（*.env、/src/**）、完整 regex。 */
export interface PermissionRule {
    action: string          // 工具名（'Bash' / 'Read'）或动作类（'shell'），'*' 全部
    resource: string        // 匹配目标，'*' 任意
    effect: PermissionEffect
}

/** 规则效果枚举（运行时单一来源）：PermissionEffect 类型由它推导；blueprint IR 的 z.enum 也用它。 */
export const PERMISSION_EFFECTS = ['allow', 'deny', 'ask'] as const

export type PermissionEffect = (typeof PERMISSION_EFFECTS)[number]

/** 规则排序枚举（运行时单一来源）：PermissionOrder 类型由它推导；blueprint IR 的 z.enum 也用它。 */
export const PERMISSION_ORDERS = ['last-wins', 'tiered'] as const

/** 规则排序：last-wins 最后匹配赢（opencode / Roo）；
 *  tiered deny→ask→allow 每 tier 第一个匹配赢，无匹配落到 defaultMode（Claude Code）。 */
export type PermissionOrder = (typeof PERMISSION_ORDERS)[number]

/** 权限模式枚举（运行时单一来源）：PermissionMode 类型由它推导；blueprint IR 的 z.enum 也用它。 */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'] as const

/** 无规则匹配时的兜底模式。plan mode = swap defaultMode:'plan'。 */
export type PermissionMode = (typeof PERMISSION_MODES)[number]

/** 超时没人答的兜底回答枚举（运行时单一来源）：AskDecision 类型由它推导；
 *  包内的问人卡片 schema 和 blueprint IR 的 z.enum 也用它。 */
export const ASK_DECISIONS = ['once', 'always', 'reject'] as const

/** permissions 问人超时没人答时的三种回答：once = 放行这一次（下次再问）/ always = 放行并记住 / reject = 拒绝。 */
export type AskDecision = (typeof ASK_DECISIONS)[number]

/** .permissions() 的配置。默认 base policy：allow-all + .env ask，不硬编码危险工具列表。 */
export interface PermissionsConfig {
    order?: PermissionOrder
    rules?: PermissionRule[]
    defaultMode?: PermissionMode
    /** ask 规则问人时的超时（毫秒）。没给时用 SDK 默认值：无人值守的运行不永久挂死。 */
    askTimeout?: number
    /** 超时没人答时的兜底回答。没给时用 SDK 默认值。
     *  想无人值守继续跑就配 'once'（放行这一次，下次再问）或 'always'（放行并记住，同工具同资源不再问）；reject 则拒绝并触发 PermissionDenied。 */
    askDefault?: { decision: AskDecision; reason?: string }
}

/** 订阅 / emit 的裁决返回。decision 是裁决定死字段：allow / deny / ask 是通用裁决，blocked 是宿主拦截，
 *  once / always / reject 是 permissions 问人的回答。
 *  effect 只留 PreToolUse 拦截：when('PreToolUse') 订阅的 run 回 effect: 'deny' 拦下这次工具调用。
 *  其余字段按需：updatedInput 重写工具输入（PreToolUse），additionalContext 注入给模型的上下文，modified 改写事件载荷。 */
export interface PermissionDecision {
    decision?: PermissionEffect | 'blocked' | AskDecision
    effect?: PermissionEffect
    reason?: string
    updatedInput?: unknown        // PreToolUse 重写工具输入
    additionalContext?: string    // 注入给模型的额外上下文
    modified?: string             // 改写事件载荷（UserPromptSubmit 改 prompt 这类）
}

// ================= 事件 =================

/** 生命周期事件名全集。类型和运行时校验都从这份推导，单一来源：
 *  when(source) 拿它校验事件名字符串（拼错直接报错）。 */
export const LIFECYCLE_EVENTS = [
    'SessionStart', 'Setup', 'UserPromptSubmit', 'UserPromptExpansion',
    'PreSkillShellCommand', 'PreToolUse', 'PermissionRequest', 'PermissionDenied',
    'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'Notification', 'MessageDisplay',
    'SubagentStart', 'SubagentStop', 'TaskCreated', 'TaskCompleted',
    'Stop', 'StopFailure', 'Interrupt', 'TeammateIdle',
    'InstructionsLoaded', 'ConfigChange', 'CwdChanged', 'DirectoryAdded', 'FileChanged',
    'WorktreeCreate', 'WorktreeRemove', 'PreCompact', 'PostCompact',
    'PreModelSwitch', 'PostModelSwitch', 'Elicitation', 'ElicitationResult', 'SessionEnd',
] as const

/** 生命周期事件名类型：由 LIFECYCLE_EVENTS 推导。when(name) 直接拿它们当 source，agent.emit(name) 触发。 */
export type LifecycleEvent = (typeof LIFECYCLE_EVENTS)[number]

/** ask 卡片走的生命周期事件集（单一来源）：AskEvent 类型由它推导；ask() 的 opts.event 和 blueprint IR 的 schema 都消费它。 */
export const ASK_EVENTS = ['PermissionRequest', 'Elicitation'] as const
export type AskEvent = (typeof ASK_EVENTS)[number]

// ================= 接线：Handle =================

/** spawn 和 when 共有的句柄：promise 等结果，cancel() 收手，events 流出过程。
 *  T 是 promise 结果的类型，E 是 events 里流的形状（spawn → SpawnEvent，when → 触发 payload）；
 *  两者默认 unknown，按需收窄（when 的返回就是 Handle<unknown, T | Error>）。 */
export interface Handle<T = unknown, E = unknown> {
    promise: Promise<T>
    cancel(): void
    events: AsyncIterable<E>
}

// ================= store =================

/** scope 取值全集（运行时单一来源）：Scope 类型由它推导，blueprint IR 校验的 z.enum 也用它。 */
export const SCOPES = ['global', 'task', 'session'] as const

/** scope 决定 store 实例的共享范围：两个 flow 里 store.log('findings') 是不是同一个 log 看它。
 *  global 跨任务跨 flow / task 同任务跨 flow / session 同会话。这里是唯一定义，blueprint IR 的 store 节点也用这份。 */
export type Scope = (typeof SCOPES)[number]

/** store.json(name, opts)：覆写快照。状态位、产物、配置。
 *  load() 可能是 undefined：没给 default 且没写过时。给了 default 时 store.json 返回 JsonStoreWithDefault，
 *  它的 load() 必有值（T）。snapshot() 永远是原始值（T | undefined），不套 default。 */
export interface JsonStore<T = unknown> extends StoreHandle {
    load(): T | undefined
    save(value: T): void
    snapshot(): T | undefined        // 原始值，不套 default
}

/** 给了 default 的 json store：load() 运行时必有值，类型诚实是 T——调用方不用 ?? 兜底也不用断言。
 *  例外：save(undefined) 也算写过，load() 返回 undefined（store.ts hasValue 契约）。 */
export interface JsonStoreWithDefault<T> extends JsonStore<T> {
    load(): T
}

/** store.json(name, opts) 的选项。 */
export interface JsonOptions<T = unknown> {
    scope?: Scope          // 不传默认 'session'（和包导出的 DEFAULT_SCOPE 同值）
    schema?: z.ZodType<T>   // save 时校验
    default?: T             // 没写过时的初值；给了它 store.json 返回 JsonStoreWithDefault
}

/** store.queue(name, opts)：原子投递。任务 / 消息 id 流。 */
export interface QueueStore<T = unknown> extends StoreHandle {
    push(value: T): void
    pushAll(values: T[]): void
    /** 原子取走一个：空队列挂起等 push（来了当场递条目），空队列永不给 undefined——
     *  自己 push 了 undefined，取到的就是它。
     *  裸 repeat 的消息循环靠它挂住；并发 take 原子，各拿不同的条目。
     *  收工靠 END 哨兵（userland 约定：派活方收工时每 worker 推一条 'END'，worker take 到 'END' 就知道该收工）。 */
    take(): Promise<T>
    /** 非阻塞取走一个：空队列立即给 undefined，不挂起。想探测着干（有活就干、没活走人）用它。 */
    tryTake(): T | undefined
    peek(): T | undefined            // 看第一个但不取走（非阻塞探测）
    empty(): boolean
    size(): number
    /** 当前全部条目的拷贝：when initial 用它跑第一轮。全量出口唯一名字，不留 all 别名。 */
    snapshot(): T[]
}

/** store.queue(name, opts) 的选项。 */
export interface QueueOptions<T = unknown> {
    scope?: Scope
    schema?: z.ZodType<T>   // push 时校验
}

/** log 里的一条：value 是用户数据，id / at 由 append 包上。 */
export interface LogEntry<T = unknown> {
    id: string              // 默认 randomUUID；append 给了 ids 就用给的（蓝图重放复用原 id）
    at: number              // append 时间戳（毫秒）
    value: T
    importance?: number     // search 打分权重之一；改它走 log.update(id, { importance })
}

/** search 结果的一条：LogEntry + score（本次检索的打分，分高在前）。snapshot() / read() 给的是不带 score 的 LogEntry。 */
export type ScoredEntry<T = unknown> = LogEntry<T> & { score: number }

/** 检索选项：recency / importance / relevance 是三项打分权重（0~1 量级，具体归一化由实现定），不带 embedder 时退化为关键词 + 打分。 */
export interface SearchOptions<T = unknown> {
    topK?: number
    /** 排序键：字段名（'score'，先查 entry 的附加字段再查 value）或自定义排序函数。不写默认按 score 降序（分高在前）。
     *  search 的函数收到的是打过分、带 score 的 ScoredEntry；sample 不打分，选项见 SampleOptions。 */
    orderBy?: string | ((entry: ScoredEntry<T>) => number)
    exclude?: (entry: LogEntry<T>) => boolean
    recency?: number
    importance?: number
    relevance?: number
}

/** sample 的选项：sample 不打分（返回的 LogEntry 没有 score），orderBy 函数收到的条目就是原样；
 *  字符串字段名先查 entry 再查 value（'score' 这类打分通常是 value 里的字段）。 */
export interface SampleOptions<T = unknown> {
    orderBy?: string | ((entry: LogEntry<T>) => number)
    exclude?: (entry: LogEntry<T>) => boolean
}

/** 向量化器：给了它 search 走 embedding 相似度，不给走关键词打分。 */
export interface Embedder {
    embed(text: string): Promise<number[]>
}

/** 相似度度量枚举（运行时单一来源）：Metric 类型由它推导；log() 工厂入口拿它校验 metric（拼错点名，不静默当 cosine）。 */
export const METRICS = ['cosine', 'dot', 'euclidean'] as const

/** 向量相似度度量：log search 的 relevance 用它（cosine 负值截 0 / dot 无界 / euclidean 压成 1/(1+距离)）。
 *  不进 IR：embedder 本身是闭包进不了 JSON，重放的 log store 没有 embedder，search 恒退化为关键词打分，
 *  metric 在重放里不参与打分——记进 IR 是死数据，所以只在活进程生效。 */
export type Metric = (typeof METRICS)[number]

/** store.log(name, opts)：append + 检索。过程流、记忆流。append-only（update 只打补丁不删记录）。 */
export interface LogStore<T = unknown> extends StoreHandle {
    /** 追加一条或多条。ids 与 values 一一对应（可选）：给了就用给的 id，没给随机生成；
     *  蓝图重放复用原 id——IR 里记下的条目重放后还是同一个 id。
     *  数组参数 = 批量追加（每个元素算一条）。T 本身是数组时有歧义：append([[1, 2]]) 把 [1,2] 当一条条目；
     *  append([1, 2]) 是两条条目 1 和 2。运行时只看 Array.isArray，无其它启发式。 */
    append(value: T | T[], ids?: string[]): void
    /** 当前全部条目的拷贝：when initial 用它跑第一轮。全量出口唯一名字，不留 all 别名。 */
    snapshot(): LogEntry<T>[]
    search(query: string, options?: SearchOptions<T>): ScoredEntry<T>[]
    sample(n: number, options?: SampleOptions<T>): LogEntry<T>[]
    // 补丁浅合并进 value（合并后重过 schema）；非对象值被补丁对象整体替换，空补丁不动 value
    update(id: string, patch: Record<string, unknown>): void
    read(id: string): LogEntry<T> | undefined
}

/** store.log(name, opts) 的选项。 */
export interface LogOptions<T = unknown> {
    scope?: Scope
    schema?: z.ZodType<T>   // append 时校验
    embedder?: Embedder
    metric?: Metric
    /** embedder 抛错时的失败出口：宿主接走（自己的日志 / 降级通知）。没给时 SDK 落 console.warn 兜底。 */
    onEmbedError?: (error: unknown) => void
}

/** graph 节点值：schema 声明的字段 + id（ARTEX 例子里各 schema 自带 id 字段）。 */
export type GraphValue = { id: string; [field: string]: unknown }

/** 边是一等记录：带类型（edges 声明里的那个名字）和 from / to。 */
export interface GraphEdgeRecord {
    type: string
    from: string
    to: string
}

/** 图的结构快照：subgraph / snapshot 的返回，喂模型和进蓝图都用它。 */
export interface GraphSnapshot {
    nodes: GraphValue[]
    edges: GraphEdgeRecord[]
}

/** graph 变更通知载荷（StoreHandle.onChange / when 的 store 源 payload）：四个数组的固定形状，每次只填相关的那个。
 *  addedNodes = addNode 新增；updatedNodes = updateNode 更新（已有节点，订阅方别当新增重新处理）。 */
export interface GraphChange {
    addedNodes?: GraphValue[]
    updatedNodes?: GraphValue[]
    addedEdges?: GraphEdgeRecord[]
    removedEdges?: GraphEdgeRecord[]
}

/** 边的类型声明：from / to 是节点类型名。to 也可以指向另一个 graph 的节点 id——id 是字符串，store 不校验同库。 */
export interface GraphEdgeDef {
    from: string
    to: string
}

/** store.graph(name, opts)：类型化节点 + 类型化边 + 遍历。业务图一等公民：资产树、攻击链、依赖、血统。 */
export interface GraphStore extends StoreHandle {
    /** 加一个节点：value 过 nodes[type] 的 schema 校验 + 变换；id 全局唯一跨类型（同 id 换类型再 add 抛）。 */
    addNode(type: string, value: GraphValue): GraphValue
    /** 按类型 + id 读节点值；类型不符或不存在给 undefined。 */
    readNode(type: string, id: string): GraphValue | undefined
    /** patch 浅合并进现值后重过 schema；不改 id（换 id 走删除重加）。 */
    updateNode(type: string, id: string, patch: Record<string, unknown>): GraphValue
    /** 加一条边，返回边记录。to 可以是另一张图的节点 id（id 是字符串，不校验同库）。 */
    addEdge(edgeType: string, fromId: string, toId: string): GraphEdgeRecord
    /** 删掉全部类型 + 两端全等的边（addEdge 不去重，重复边一次全清）；没有这条边安静返回，不抛。 */
    removeEdge(edgeType: string, fromId: string, toId: string): void
    /** 出边指向的全部节点（所有边类型）。 */
    children(id: string): GraphValue[]
    /** 入边来自的全部节点；给 edgeType 只看这一种边。 */
    parents(id: string, edgeType?: string): GraphValue[]
    /** 这条边上指向的节点 id 列表（ARTEX：outgoing(id,'targets') 拿资产 id 再去资产图 readNode）。 */
    outgoing(id: string, edgeType: string): string[]
    incoming(id: string, edgeType: string): string[]
    /** 整棵子树（沿出边递归），{ nodes, edges }。喂模型靠它。 */
    subgraph(rootId: string): GraphSnapshot
    /** opts.edge 边指向的节点全部 field:value 的本类节点——排程器（ARTEX planner）取活入口。
     *  opts 必填且 edge 必填（ARTEX 的 prereq 边名不焊死）；field / value 默认 status / done，别的图按需换。 */
    ready(type: string, options: { edge: string; field?: string; value?: string }): GraphValue[]
    /** 按类型（node）/ 谓词（where）查节点值。 */
    query(options?: { node?: string; where?: (value: GraphValue) => boolean }): GraphValue[]
    /** 全图 { nodes, edges }。唯一出口，不留 all 这类别名——两个名字同一形状就是类型谎言。 */
    snapshot(): GraphSnapshot
}

/** 四种 store 句柄的公共部分：when() 靠 onChange 订阅变更，靠 name+scope 跨 flow 解析同一个实例。 */
export interface StoreHandle {
    readonly name: string
    readonly scope: Scope
    /** 建这个句柄的 flow 记出的 IR store 节点声明（含 type / schema / default / nodes / edges）。
     *  when() 跨 flow 补记靠它：订阅所在的记录会话还没有这个 store 节点时，when() 用声明在该会话补记一个，
     * flow 的 IR 自足、deserialize / 重放不报源不存在。
     *  手写句柄不提供：when() 只记 { store: name }，没建这个 store 的 flow 的 IR 会缺对应节点（deserialize 点名）。 */
    decl?: Extract<NodeInput, { kind: 'store' }>
    /** 订阅变更，返回 off。payload 是 store 自己的变更记录，四种形状：
     *  json → 当前值（save 时）；queue → 当前 items 数组（push 时，当场全部条目的拷贝）；
     *  log → 这次新 append 的 entries（update 时给 [被更新的条目]）；
     *  graph → GraphChange（四数组变更记录，每次只填相关的那个）。
     *  payload 元素与 store 内部是活共享引用——改它就改了 store；要隔离自己 structuredClone。 */
    onChange(cb: (payload: unknown) => void): () => void
    /** 当前值快照：when initial 跑第一轮用它（json 另有 load()，优先于它）。
     *  四工厂都满足；手写句柄进 when() 也要提供这个。 */
    snapshot(): unknown
}

/** store 四工厂表：公共 store 对象的形状——store.json / store.queue / store.log / store.graph 四个入口。
 *  json 两种形状：给了 default 是 JsonStoreWithDefault，没给是 JsonStore。 */
export interface StoreApi {
    json<T = unknown>(name: string, options: JsonOptions<T> & { default: T }): JsonStoreWithDefault<T>
    json<T = unknown>(name: string, options?: JsonOptions<T>): JsonStore<T>
    queue<T = unknown>(name: string, options?: QueueOptions<T>): QueueStore<T>
    log<T = unknown>(name: string, options?: LogOptions<T>): LogStore<T>
    graph(name: string, options: GraphOptions): GraphStore
}

/** schema 声明联合（诚实）：zod 实例，或重放 passthrough（普通对象 { parse }，store 只用 parse——blueprint 重放的 graph 节点声明就是这个形状）。 */
export type SchemaDecl = z.ZodType | { parse: (value: unknown) => unknown }

/** store.graph(name, opts) 的选项。 */
export interface GraphOptions {
    scope?: Scope
    nodes: Record<string, SchemaDecl>                         // 节点类型名 → schema（zod 或 passthrough { parse }）
    edges?: Record<string, GraphEdgeDef>                      // 边类型名 → { from, to } 节点类型名
}

/** when() 的源（运行时形状）：store 句柄（变更触发）或字符串（事件名 / 文件路径 / cron）。
 *  字符串识别规则单一来源在 when.ts 的 identifySource（事件名 / 文件路径 / cron 依次判，
 *  含单字母盘符开头的路径形，如 C:notes.md），这里不复述。
 *  和 WhenNodeSource 分工：这个管调用（when(source)），WhenNodeSource 管蓝图 IR 里记的 when.source
 *  （序列化形：字符串原样，store 记成 { store: 名字或节点 id }，重放时解析回句柄）。 */
export type WhenSource = StoreLike | string

/** when() 的订阅选项。payload 由源决定：store → 变更记录，文件 → { path, event, content }，cron → 时间戳，事件 → 事件载荷。
 *  泛型 T 给 run 回调标 payload 类型，不写默认 unknown（要收窄写 when<载荷类型>(...)）。 */
export interface WhenOpts<T = unknown> {
    matcher?: string | RegExp        // 仅事件源：按 subject 字段（tool/action/name/type/source/reason）过滤。
                                     // 字符串（通配符）进 IR；RegExp 只在 flow 外能用——flow 内记录时抛（进不了 JSON）
    agent?: AgentContract               // 记进 IR 的 when.agent，重放靠 agent.run(payload) 再驱动；事件源还按它过滤这个 instance 的 emit
    debounce?: number                // 触发防抖毫秒（trailing）；事件源不吃（emit 要立即等 decision，给了 when() 入口抛）
    initial?: boolean                // store：立刻用当前值跑一轮（四种句柄都有 snapshot()，json 另有 load()）；
                                     // 文件：读当前内容跑一轮；cron / 事件源 initial: true 入口抛（false 等于没传）
    run: (payload: T) => unknown // 源变更时跑一次；事件源把它的返回值聚合进 decision（bus.emit），其余源丢弃返回值
}
