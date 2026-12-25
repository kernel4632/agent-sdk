/*
 agent——agent 主体：builder 写 spec，instance 跑。
 permissions 引擎（规则 → allow/deny/ask 判定）住在 src/permissions.ts，这里只做接线。

 调用示例：
   import { agent } from 'agent-sdk'

   const coder = agent('coder')
     .model({
       model: 'claude-sonnet-4-5',
       baseURL: 'https://relay.example.com/v1',
       apiKey: 'sk-xxx',
       protocol: 'anthropic',
     })
     .system('You are a coding assistant.')                 // 或对象形：{ prompt, memory: { project: 'AGENTS.md' } }
     .use(searchTool, ['edit', { fileRegex: '\\.ts$' }], 'read')              // 工具对象（zod parameters）+ 工具组
     .recall('far')                                                      // agent-core 内部历史召回范围
     .permissions({ order: 'last-wins', rules: [{ action: 'Bash', resource: 'git push *', effect: 'deny' }] })
     .workingDir(process.cwd())

   const answer = await coder.run('fix the bug')        // run() 全循环：think→tool→observe，直到模型停调工具或 stop()
   coder.swap(anotherSpec)                              // 换 spec 保留 history（Roo 切 mode / opencode Tab 切）
   coder.stop()                                         // 立即取消当前运行，不等工具
   await coder.emit('UserPromptSubmit', { prompt })     // 触发生命周期事件（when(name) 订阅的那套），拿回 decision
   coder.spec.description = '通用编码 agent'             // spec 字段不是方法：委派选 agent 时暴露给模型
   coder.evaluate('Bash', ['git push origin'])          // permissions 引擎入口：'allow' | 'deny' | 'ask'

   // 从 JSON spec 重建 per-session 实例（blueprint 反序列化重放 / session resume 都用它）：
   import { Agent } from 'agent-sdk'
   const restored = Agent.from(spec, { history: savedHistory, id: 'session-1' })

 语义（plan.md「核心语义」）：
   - .run() = agent-core send() 的薄包装。Config 的 loop / compact / retry 原样生效，SDK 不重应用。
   - SDK 在 send() 之上加三件事：permissions 引擎接 tool-approve 事件拦截工具调用、onEvent 流式透传、Stop / StopFailure 事件触发。
   - 没有 SDK 级中途闸：干完（模型停调工具）或杀（stop()）。预算闸在 userland：看 Answer.usage，超了手动 stop()。
   - mode 隐式：spawn(task) 出来 = subagent，agent.run() 直接 = primary。没有 .mode()。
   - run() 自己恰好发一次 Stop（成功）/ StopFailure（出错）；调用方别再补发（补发就是双发）。
   - Stop / StopFailure / PermissionDenied 是通知类事件：订阅方抛错被吞（.catch），不劫持 run 的主结果 / 主错误 / tool-approve 判定。
   - Agent.Tool.load 是 agent-core 读取器的原样透传：工具文件读成工具对象喂 .use()（占位工具的报错指路指向它）。
   - spec 是纯数据（能进 store、能被模型生成、能 Agent.from 重建）；instance = spec + history + permissions 引擎。
   - recall 从不截断 history（core 契约：history 只增不删）：none / near 追加 role:'compact' 标记把旧历史折进去，
     core 的 context/build 只发标记之后的原文、标记内容折进 system。历史始终完整，swap / resume 不受影响；自己的 marker 下轮追加前先替换，不累积。
   - permissions deny → 工具这次调用被拒（core 写拒绝结果给模型重写）；整个 run 结束时若有 deny，run() 抛 NonRetryable——
     repeat 见到它跳过剩余重试、原样抛给 flow，fallback 不接它（契约在 utils/errors.ts 与 repeat.ts）。
   - permissions ask 三步：① 查本实例的 always 记录（命中直接放行，不再问人）；② 发 PermissionRequest
     （带本 instance 当 source，when(..., { agent }) 过滤得到；verdict 收 allow / once / always / reject / deny）；
     ③ 没人拍板才问人——卡片事件也走 PermissionRequest，超时兜底 askTimeout / askDefault（默认 60s / reject：没人看着 = 不开），不永久挂死。
   - 默认 base policy：allow-all + .env ask（permissions.ts BASE_POLICY），不硬编码危险工具列表。
*/

import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { Agent as CoreAgent } from '@kernel4632/agent-core'
import type {
    Callbacks, Config as CoreConfig, FileTool, Input as CoreInput, Message as CoreMessage, Tool as CoreTool, ToolApproveEvent,
} from '@kernel4632/agent-core'
import { bus } from './when.js'
import { ask } from './ask.js'
import { NonRetryable } from './utils/errors.js'
import { matchWildcard } from './utils/match.js'                     // 通配符匹配和 when 的事件 matcher 同一份实现
import { isPlainObject } from './utils/plain-object.js'              // 普通对象判断：挖嵌套结构找资源串（和 permissions 共用）
import { toolSchemaOf } from './utils/json-schema.js'                  // 工具 parameters 三步策略单一来源
import { recordRun } from './utils/recording.js'                     // 蓝图记录：run 节点在本体经注册表记（flow.ts 顶层装实现）
import { effectivePermissions, evaluate, groupMembers, groupNames, visibleTools } from './permissions.js'
import { ASK_DECISIONS } from './types.js'                           // permissions 问人兜底回答枚举（运行时单一来源）
import type {
    Agent as AgentShape, AgentSpec, AgentFromOptions, LifecycleEvent, ModelConfig,
    PermissionsConfig, PermissionEffect, PermissionDecision,
    RecallMode, RunOptions, SystemSpec, ToolDefinition, UseInput, Answer,
} from './types.js'

// ================= 常量 =================

// recall('near') 保留的条数（约值，不是硬承诺）：从窗口内第一条 user 消息切，保证一轮不被劈成两半。
const NEAR_MESSAGES = 20

// recall compact 标记的前缀：#applyRecall 认自己的旧标记、生成 none / near 的标记内容，三处都用它。
const RECALL_MARKER = 'recall(\''

// permissions 问人的兜底：60s 超时（plan Roo 契约），超时用 default reject——安全默认：没人看着 = 不开（.env 这类 ask 一律拒）。
// 想自动放行：permissions({ askDefault: { decision: 'once' } })，或 userland 订阅 PermissionRequest 拍板（回 deny / always 自己持久化）。
// 两个字段都在 types.ts 的 PermissionsConfig 里（askTimeout / askDefault），按 agent 配。
const ASK_TIMEOUT_MS = 60_000
const ASK_DEFAULT: NonNullable<PermissionsConfig['askDefault']> = { decision: 'reject' }

// permissions ask 时问人的回答形状：once / always 都放行；always 额外记进本实例，同工具同资源不再问。
// 枚举来自 types.ts 的 ASK_DECISIONS（单一来源）。
const AskDecisionSchema = z.object({ decision: z.enum(ASK_DECISIONS), reason: z.string().optional() })

// ================= Agent：builder 写 spec，instance 跑 =================

/**
 * agent(name)：builder 入口。六个方法全是 spec 字段写入器，写完直接 .run()。
 * instance = spec + history + permissions 引擎；N 个 session = N 个 instance（Agent.from 各建各的）。
 * description 不是方法、是 spec 字段（types.ts 契约）：a.spec.description = '...'，模型驱动委派 agent 才设。
 */
export class Agent implements AgentShape {
    #spec: AgentSpec                          // 纯数据 spec：builder 写它，run 时读它建 core
    #core: CoreAgent | null = null             // agent-core 实例：第一次 run 才建（builder 写完才有 model）
    #history: CoreMessage[]                    // 对话历史：core 消息形状（role / content 访问有类型）；交给 core 后是同一个数组，core 原地追加，swap 保留它
    #id: string | undefined                    // 实例 id，宿主区分会话用；不给由 core 生成
    #approvals = new Set<string>()             // 人选过 always 的记录（工具名 + 本次资源串）：本实例内不再问；跨会话持久化是 userland 的事

    constructor(spec: AgentSpec, options: AgentFromOptions = {}) {
        this.#spec = spec
        // AgentFromOptions.history 是 unknown[]（resume / fork 的公共契约，调用方传进来的就是 core 拿到的 history）：
        // cast 到 core 消息形状只在这一个入口，下游（#applyRecall / 交给 core）全程有类型。
        this.#history = (options.history ?? []) as CoreMessage[]
        this.#id = options.id
    }

    /** Agent.from(spec, opts)：从 JSON spec 重建 per-session 实例（resume / fork / blueprint 重放）。 */
    static from(spec: AgentSpec, options: AgentFromOptions = {}): Agent {
        return new Agent(spec, options)
    }

    /** Agent.Tool：agent-core 的工具文件读取器原样透传——Agent.Tool.load(paths) 读成工具对象喂 .use()，SDK 不另造轮子。 */
    static readonly Tool: { load(paths: string[]): Promise<FileTool[]> } = CoreAgent.Tool

    get name(): string { return this.#spec.name }                    // 实例名 = spec.name（builder agent(name) 起的同一个名）
    get spec(): AgentSpec { return this.#spec }                      // 当前 spec（纯数据）：建 core、序列化、Agent.from 重建都读它
    get history(): readonly unknown[] { return this.#history }       // 对话历史：core 原地追加同一数组，SDK 只动 compact 标记（见 #applyRecall）

    // --- builder：写 spec 字段，返回自身继续链 ---

    /** 模型配置，透传 agent-core Config（model / baseURL / apiKey / protocol / loop / compact / retry ...，其余宿主字段原样下传）。 */
    model(config: ModelConfig): Agent { this.#spec.model = config; return this }

    /** system prompt。对象形式带 memory 四段（project / user / rules / auto），建实例时读文件拼进 system。 */
    system(prompt: string | SystemSpec): Agent { this.#spec.system = prompt; return this }

    /** 加工具：工具对象（zod parameters）、组名（'read' / 'command' / 'mcp'）、带选项的组（['edit', {fileRegex}]）、它们的数组。 */
    use(...tools: UseInput[]): Agent {
        this.#spec.use ??= []
        this.#spec.use.push(...tools)
        return this
    }

    /** agent-core 内部历史召回范围：none 每轮无状态 / far 全量 / near 最近原文。 */
    recall(mode: RecallMode): Agent { this.#spec.recall = mode; return this }

    /** permissions 引擎配置（order / rules / defaultMode + askTimeout / askDefault）。
     *  不设 = BASE_POLICY（allow-all + .env ask）。 */
    permissions(config: PermissionsConfig): Agent { this.#spec.permissions = config; return this }

    /** session 启动 cwd，Read/Edit 规则和 memory 相对路径的 anchor。 */
    workingDir(path: string): Agent { this.#spec.workingDir = path; return this }

    // --- instance ---

    /**
     * 跑一轮 send() 全循环。input 原样给模型：字符串 / 内容块数组直接传，其它结构（ADAS 传对象）序列化成 JSON 文本。
     * onEvent 是 agent-core Callbacks 的流式透传（text-delta / tool-call 等）。
     */
    async run(...args: [input?: unknown, opts?: RunOptions]): Promise<Answer> {
        // 蓝图记录在本体：agent 节点 + run 节点 + ref 边（flow 外空操作）。hasInput = 显式传参（哪怕 undefined），重放照传。
        // 记在 #ensure 之前：#ensure 抛（没 .model() 等）的失败 run 也进 IR——重放照跑、失败照抛，IR 不假装这次 run 成功过。
        // rest 参数替代 arguments：args.length 直接给出显式传参个数，参数元组还带类型。
        recordRun(this, args[0], args.length > 0)
        const [input, opts] = args
        const denials: string[] = []            // 本次 run 里发生过的 deny；结束时若有，抛 NonRetryable
        const callbacks: Callbacks = {
            onEvent: async event => {
                opts?.onEvent?.(event)                                  // 流式透传给调用方（RunEvent = core 的 Event，不用 cast）
                if (event.type === 'tool-approve') await this.#approve(event, denials)   // permissions 引擎在这拦截
            },
        }
        try {
            // ensure / sync / recall 全在 try 内：没 .model() 时 #ensure 在这抛，失败同样走 StopFailure——
            // 契约「run 恰好发一次 Stop（成功）/ StopFailure（出错）」覆盖整个 run，不只是 send 那段。
            const core = this.#ensure()
            this.#sync(core)                       // config 和 tools 每轮现读 spec：builder 改完、swap 完下一轮生效
            this.#applyRecall()                    // recall 在 send 前折历史：none / near 追加 compact 标记，不删消息
            const answer = await core.send(toCoreInput(input), callbacks)
            // deny 不重试：run 内的重写不算数，抛 NonRetryable——repeat 跳过剩余重试原样抛给 flow，fallback 不接（契约在 utils/errors.ts）
            if (denials.length) throw new NonRetryable(`permissions denied: ${denials.join('; ')}`)
            // Stop 是通知类事件：await 保证订阅方跑完再返回（重放 / 测试的时序靠它），订阅方抛错被吞，不劫持本次 run 的主结果。
            await this.emit('Stop', { answer }).catch(() => {})
            return answer
        } catch (error) {
            // 出错收尾：触发 StopFailure 事件。载荷顶层带 reason（错误消息）：
            // 生命周期事件的 matcher 按 subject 命中（reason 是 subject 字段之一），订阅方按失败原因过滤。
            // StopFailure 同为通知类事件：订阅方抛错被吞，不劫持本次 run 的真实错误。
            await this.emit('StopFailure', { error, reason: error instanceof Error ? error.message : String(error) }).catch(() => {})
            throw error
        }
    }

    /** mid-conversation 换 spec，保留 history。Roo 切 mode / opencode Tab 切 agent 用。 */
    swap(newSpec: AgentSpec): void {
        this.#spec = newSpec                       // 整份换掉；history 数组不动，对话接着走
        if (this.#core) this.#sync(this.#core)     // core 已建：config / tools 就地换，下一轮生效
    }

    /** 立即取消当前运行，不等工具。core.stop() abort 当前取消器，loop 补完"已取消"结果后退出。 */
    stop(): void {
        void this.#core?.stop()                    // 契约是 void：不等 Stopped 返回值，要等就盯着下一次 run 的取消结果
    }

    /** 触发一个生命周期事件（when(name) 订阅的那套）；decision 契约见 types.ts 的 PermissionDecision。 */
    emit(event: LifecycleEvent, payload?: unknown): Promise<PermissionDecision | undefined> {
        // bus 诚实返回 unknown（35 个事件 decision 形状各异）：收窄到 PermissionDecision 是这条 emit 边界的职责。
        return bus.emit(event, payload, this) as Promise<PermissionDecision | undefined>
    }

    /** permissions 引擎入口：这次工具调用怎么办；判定规则与返回契约见 types.ts 的 evaluate 注释和 permissions.ts 文件头。 */
    evaluate(action: string, resources: string[] = []): PermissionEffect {
        return evaluate(effectivePermissions(this.#spec), action, resources)     // 引擎在 permissions.ts；这里只供给生效配置
    }

    // --- 内部 ---

    // 第一次 run 才建 core：builder 还没 .model() 时 buildConfig 在这抛（缺 model 点名）。history 数组交出去，core 原地追加。
    #ensure(): CoreAgent {
        if (!this.#core) this.#core = CoreAgent.create({
            ...buildConfig(this.#spec),
            id: this.#id,
            history: this.#history,                   // 同一个数组交给 core（core 构造原样收下）：core 原地追加，#history 始终跟着长
            tools: [],
        })
        return this.#core
    }

    // 每轮开工前把 spec 同步到 core：config（含 system / memory 重读）和 tools（组展开 + bare deny 移除）都现算。
    #sync(core: CoreAgent): void {
        core.config = buildConfig(this.#spec)
        core.tools = visibleTools(effectivePermissions(this.#spec), buildTools(this.#spec))
    }

    /*
     * recall 在 send 前折历史。core 契约是 history 只增不删（截断会毒化后续请求、丢完整历史），
     * 所以 none / near 都不删消息，只追加 role:'compact' 标记：core 的 context/build 只发
     * 标记 until 指向的消息之后的原文，标记内容折进 system。历史始终完整。
     * none 每轮追加一个标记：history 随轮数线性变长，core 的 build 只读最后一个标记，旧标记是惰性数据。
     */
    #applyRecall(): void {
        const mode = this.#spec.recall
        if (!mode || mode === 'far') return       // far：core 默认全量发，不动
        const history = this.#history             // core 消息形状：role / content 访问有类型，不用 cast
        // 追加前先替换掉自己上一个 marker（做减法）：none/near 跑一千轮不会堆一千个 compact。
        // 只认 SDK 自己的 marker（content 以 recall(' 开头）；core 的压缩 marker（总结文字）不动。
        for (let index = history.length - 1; index >= 0; index--) {
            const message = history[index]
            if (message.role === 'compact' && message.content.startsWith(RECALL_MARKER)) history.splice(index, 1)
        }
        if (mode === 'none') {
            // 无状态（ARTEX 的 "each wake is fresh"）：已有历史全部折进标记，本轮只发 send() 即将追加的新输入。
            const last = history.at(-1)
            if (last) history.push({
                id: randomUUID(), role: 'compact', until: last.id,
                content: `${RECALL_MARKER}none')：每轮无状态，之前的历史不发给模型`,
            })
            return
        }
        // near：只发最近约 NEAR_MESSAGES 条原文。切点：窗口内第一条 user 消息（干净的轮边界）；
        // 窗口里没有 user（纯 assistant / tool）就切在窗口头，且头若是 tool 结果就回退到它所属的 assistant——调用和结果成对不被劈开。
        const from = Math.max(0, history.length - NEAR_MESSAGES)
        let cut = history.findIndex((message, index) => index >= from && message.role === 'user')
        if (cut < 0) {
            cut = from
            while (cut > 0 && history[cut].role === 'tool') cut--
        }
        if (cut <= 0) return                                              // 0：本来就全在窗口内
        history.push({
            id: randomUUID(), role: 'compact', until: history[cut - 1].id,
            content: `${RECALL_MARKER}near')：只发最近约 ${NEAR_MESSAGES} 条原文，更早的历史完整保留但不发给模型`,
        })
    }

    /*
     * permissions → tool-approve 接线（plan 核心语义 6）。deny 调 deny(reason)，core 记拒绝结果给模型重写；
     * allow 放行；ask 先查本实例 always 记录，再发 PermissionRequest（带 this 当 source，agent 过滤可拍板），
     * 没人拍板才问人——卡片走 PermissionRequest 事件，超时兜底按 permissions 配置的 askTimeout / askDefault（默认 60s / reject），不永久挂死。
     */
    async #approve(event: ToolApproveEvent, denials: string[]): Promise<void> {
        const resources = resourcesOf(this.#history, event.toolCallId)    // 事件不带输入，从 history 按 toolCallId 找回：#history 就是 core 原地追加的同一数组，approve 时调用已在里面
        const key = `${event.toolName}\u0000${resources.join('\u0000')}` // always 记录的键：工具名 + 这次调用的资源
        const config = effectivePermissions(this.#spec)
        const effect = evaluate(config, event.toolName, resources)
        if (effect === 'deny') {
            // deny 最大：always 记录和 userland 的 allow 都压不过规则 deny
            await this.#denyToolCall(event, denials, `${event.toolName}: 规则拒绝`)
            return
        }
        if (effect === 'allow' || this.#approvals.has(key)) return        // 规则放行，或人选过 always：直接过，不再问人

        // ask：userland 的 approvals 持久化经 PermissionRequest 挂进来（opencode 先查 durable 记录再决定问不问人）
        // 订阅方抛错 = 这位拍不了板：按没人拍板处理，落到下面问人卡片；卡片路径（ask 内同事件）再抛由 ask 直达调用方（ask.ts 契约），不静默
        const decision = await this.emit('PermissionRequest', { tool: event.toolName, resources }).catch(() => {})
        const verdict = decision?.decision       // decision 是裁决定死字段（types.ts 的 PermissionDecision）；effect 只留 PreToolUse 拦截，不进这条路径
        if (verdict === 'allow' || verdict === 'once') return             // 放行这一次（once 不记录）
        if (verdict === 'always') { this.#approvals.add(key); return }    // 放行 + 本实例记住：同工具同资源后续不再问
        if (verdict === 'deny' || verdict === 'blocked' || verdict === 'reject') {
            await this.#denyToolCall(event, denials, decision?.reason ?? `${event.toolName}: PermissionRequest 拒绝`)
            return
        }
        // 没人拍板（没订阅 / 都返回 undefined / verdict 是 ask）：问人。ask 的 timeout/default 保证不挂死。
        // default 恒有值，这条路径不会抛 AskTimeoutError；它只在 userland 直接调 ask() 没给 default 时出现（isAskTimeout 判）。
        const answer = await ask(`允许 ${event.toolName} 运行？`, AskDecisionSchema, {
            options: ['once', 'always', 'reject'],
            event: 'PermissionRequest',                   // 卡片和权限请求合成一个事件（ask.ts 契约）
            timeout: config.askTimeout ?? ASK_TIMEOUT_MS,
            default: config.askDefault ?? ASK_DEFAULT,
        })
        if (answer.decision === 'always') this.#approvals.add(key)
        if (answer.decision === 'reject') {
            await this.#denyToolCall(event, denials, answer.reason ?? `${event.toolName}: 人拒绝`)
        }
    }

    // 拒绝收尾三处共用：reason 交给 core（core 写拒绝结果给模型重写）、记进本次 run 的 denials
    // （run 结束时若有 deny 抛 NonRetryable），再通知订阅方。PermissionDenied 是通知类事件：订阅方抛错被吞，不劫持本次 tool-approve 判定。
    async #denyToolCall(event: ToolApproveEvent, denials: string[], reason: string): Promise<void> {
        event.deny(reason)
        denials.push(reason)
        await this.emit('PermissionDenied', { tool: event.toolName }).catch(() => {})
    }
}

/** agent(name)：builder 入口，index.ts 导出的就是它。 */
export function agent(name: string): Agent {
    return new Agent({ name })
}

// ================= 工具转换：.use() 的东西 → agent-core Tool =================

// spec.use 原样存着（纯数据），建 tools 时才展开：工具对象转 core Tool，组展开成名字，通配符串按名字过滤。
function buildTools(spec: AgentSpec): CoreTool[] {
    const definitions = new Map<string, ToolDefinition>()   // 名字 → 工具对象（.use() 传的真实实现）
    const names: string[] = []                              // 组 / 裸名字展开出的工具名
    const wildcards: string[] = []                          // 含 * ? 的串：按定义名过滤

    const walk = (input: UseInput): void => {
        if (typeof input === 'string') {                     // 组名 / 工具名 / 通配符串
            if (input.includes('*') || input.includes('?')) wildcards.push(input)
            else names.push(...groupNames(input))            // 已知组展开成成员名；其它当工具名（permissions.ts 单一来源）
            return
        }
        if (Array.isArray(input)) {
            const members = groupMembers(input)               // ['edit', {fileRegex}] 组选项形：展开成员名
            if (members) { names.push(...members); return }
            // Array.isArray 收不窄 GroupSpec（它也是数组），cast 到 UseInput[] 逐元素走
            for (const item of input as UseInput[]) {
                walk(item)                                       // 工具数组 / 嵌套组数组
            }
            return
        }
        definitions.set(input.name, input)                   // 工具对象
    }

    for (const input of spec.use ?? []) {
        walk(input)
    }

    const tools: CoreTool[] = []
    const seen = new Set<string>()
    const add = (def: ToolDefinition): void => {
        if (seen.has(def.name)) return                       // 重名跳过：先给的赢
        seen.add(def.name)
        tools.push(toCoreTool(def))
    }
    for (const def of definitions.values()) {
        add(def)                                             // 真实实现优先
    }
    for (const name of names) {
        if (!definitions.has(name)) add(placeholderTool(name))   // 只有名字没实现：占位，调用时报错说清怎么补
    }
    for (const pattern of wildcards) {                       // 通配符串：匹配到哪个定义名就加哪个
        for (const [name, def] of definitions) {
            if (matchWildcard(pattern, name)) add(def)
        }
    }
    return tools
}

// zod parameters → agent-core Tool（JSONSchema7 draft-7）。run / timeout 原样带过去。
function toCoreTool(def: ToolDefinition): CoreTool {
    return {
        name: def.name,
        // core 的 verify 要求 description 非空字符串，空串的工具会被静默跳过；没给就给个兜底说明
        description: def.description?.trim() || `${def.name}（没给描述）`,
        // toolSchemaOf 出 draft-7 JSON Schema 的普通对象形；core 的 Tool.parameters 是它自己的 JSONSchema7 类型名，形状相同类型名不同
        parameters: toolSchemaOf(def.name, def.parameters) as CoreTool['parameters'],
        run: (args, context) => def.run(args, context),
        timeout: def.timeout,                               // core 的 Tool.timeout 是可选键：没给就是 undefined，等于没给
    }
}

// 组展开出的名字没有对应工具对象：占位一个。模型看得见、调得着，报错直接说怎么补实现。
// parameters 给的是现成 JSON Schema（不是 zod）：toolSchemaOf 的第②步会原样用它。
function placeholderTool(name: string): ToolDefinition {
    return {
        name,
        description: `内置工具 ${name}（组只声明名字，实现由宿主提供）`,
        parameters: { type: 'object', properties: {} },               // 现成 JSON Schema：ToolDefinition.parameters 直接收
        run: () => { throw new Error(`工具 ${name} 没有实现：.use() 一个同名工具对象，或用 Agent.Tool.load 读工具文件`) },
    }
}

// ================= tool-approve 取资源：history 回查 =================

// tool-approve 事件不带工具输入，但审批发生时调用已写进 history（core 先 record 再 approve），按 toolCallId 倒序找回。
function resourcesOf(history: CoreMessage[], toolCallId: string): string[] {
    for (let index = history.length - 1; index >= 0; index--) {
        const message = history[index]
        if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
        // assistant 的 content 是 core 的内容块数组（AssistantMessage 契约）：tool-call 块带 toolCallId / input
        for (const part of message.content) {
            if (part.type === 'tool-call' && part.toolCallId === toolCallId) return stringsOf(part.input)
        }
    }
    return []
}

// 工具输入里的所有字符串都是可匹配资源（Bash 的 command、Read 的 path ...）；嵌套对象和数组也挖出来。
function stringsOf(value: unknown, found: string[] = []): string[] {
    if (typeof value === 'string') found.push(value)
    else if (Array.isArray(value)) {
        for (const item of value) {
            stringsOf(item, found)
        }
    } else if (isPlainObject(value)) {
        for (const item of Object.values(value)) {
            stringsOf(item, found)
        }
    }
    return found
}

// ================= config / system / input =================

// spec.model + 拼好的 system → agent-core Config。其余宿主字段（providerID / variant）原样透传。
// cast 原因：ModelConfig 带索引签名（宿主字段透传），core 的 Config 是固定形状——数据原样，类型差异只在索引签名这层。
function buildConfig(spec: AgentSpec): CoreConfig {
    if (!spec.model?.model) throw new Error(`agent ${spec.name} 没有设置 model：先 .model({ model: '...' })`)
    return { ...spec.model, system: assembleSystem(spec) } as CoreConfig
}

// system 组装：prompt 打底，memory 四段按给没给读文件拼在后面。memory 文件缺失不报错（可选）。
function assembleSystem(spec: AgentSpec): string | undefined {
    const system = spec.system
    if (system === undefined) return undefined
    if (typeof system === 'string') return system
    const parts = [system.prompt]
    const memory = system.memory
    if (memory) {
        const anchor = spec.workingDir ?? process.cwd()     // 相对路径 anchor 在 workingDir
        if (memory.project) parts.push(section('项目记忆', readFile(memory.project, anchor)))
        if (memory.user) parts.push(section('用户记忆', readFile(expandHome(memory.user))))
        if (memory.rules) parts.push(section('规则', readRules(memory.rules, anchor)))
        // memory.auto：auto memory 没有路径，SDK 不读，spec 透传给 userland
    }
    return parts.filter(Boolean).join('\n\n')
}

// 记忆分段拼装：有内容 → "## 标题\n内容" 一段；空内容 → 空串（assembleSystem 的 filter(Boolean) 滤掉，不留空段）。
function section(label: string, content: string): string {
    return content ? `## ${label}\n${content}` : ''
}

// 读一个记忆文件；不存在 / 读不了返回空串（记忆是可选的，别因为缺个 CLAUDE.md 就不开工）。
function readFile(path: string, anchor?: string): string {
    try { return readFileSync(anchor ? resolve(anchor, path) : path, 'utf8') } catch { return '' }
}

// 路径开头的 ~ 展开成家目录（~/.claude/CLAUDE.md → <家目录>/.claude/CLAUDE.md）；~/ 和 ~\ 两形都认（Windows 习惯写 ~\）。
// 不带 ~ 的路径原样返回。
function expandHome(path: string): string {
    return path === '~' || path.startsWith('~/') || path.startsWith('~\\') ? join(homedir(), path.slice(1)) : path
}

// rules 是单层通配（'.claude/rules/*.md'）：目录部分字面、文件名部分通配；没通配符当单文件读。
// ~ 展开两条分支都要做：~/rules/x.md 不展开会被 resolve 当相对路径拼在 anchor 后，内容静默空。
function readRules(pattern: string, anchor: string): string {
    const slash = pattern.lastIndexOf('/')
    const file = slash < 0 ? pattern : pattern.slice(slash + 1)
    if (!file.includes('*') && !file.includes('?')) return readFile(expandHome(pattern), anchor)   // 单文件：先展开 ~ 再读（展开后是绝对路径，readFile 的 resolve 原样认）
    const dir = expandHome(slash < 0 ? '.' : pattern.slice(0, slash))                               // 通配：目录部分同样展开 ~，readdir / join 都用它
    try {
        return readdirSync(resolve(anchor, dir))
            .filter(name => matchWildcard(file, name))
            .sort()
            .map(name => readFile(join(dir, name), anchor))
            .filter(Boolean)
            .join('\n\n')
    } catch { return '' }   // 目录不存在 / 读不了：记忆是可选的，空串不停工
}

// agent-core send 只收字符串或内容块数组；其它结构（ADAS 传对象）序列化成 JSON 文本给模型。
function toCoreInput(input: unknown): CoreInput | undefined {
    if (input === undefined || typeof input === 'string') return input
    // 数组原样透传：CoreInput 是 core 的内容块数组形状，元素形状由 core 的边界校验，SDK 不重查
    if (Array.isArray(input)) return input as CoreInput
    return JSON.stringify(input)
}
