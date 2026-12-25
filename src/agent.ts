/*
 agent——agent 主体：builder 写 spec，instance 跑。
 permissions 引擎（规则 → allow/deny/ask 判定）住在 src/permissions.ts、memory 四段拼装住在 src/memory.ts、
 .use() 条目 → core Tool 转换住在 src/tools.ts，这里只做接线。

 调用示例：
   import { agent, Agent } from '@kernel4632/agent-sdk'
   import { z } from 'zod'

   const searchTool = {                                            // 工具对象（.use() 收的形状）：zod parameters + run 实现
       name: 'search', description: '搜索代码',
       parameters: z.object({ query: z.string() }),
       run: async ({ query }: { query: string }) => `${query}：三条匹配`,
   }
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
   coder.swap({ ...coder.spec, system: 'You are a reviewer.' })    // 换 spec 保留 history（Roo 切 mode / opencode Tab 切）
   coder.stop()                                         // 立即取消当前运行，不等工具
   await coder.emit('UserPromptSubmit', { prompt: '继续' })      // 触发生命周期事件（when(name) 订阅的那套），拿回 decision
   coder.spec.description = '通用编码 agent'             // spec 字段不是方法：委派选 agent 时暴露给模型
   coder.evaluate('Bash', ['git push origin'])          // permissions 引擎入口：'allow' | 'deny' | 'ask'

   // 从 JSON spec 重建 per-session 实例（blueprint 反序列化重放 / session resume 都用它）：
   const restored = Agent.from(coder.spec, { history: coder.history, id: 'session-1' })

 语义（plan.md「核心语义」）：
   - .run() = agent-core send() 的薄包装。Config 的 loop / compact / retry 原样生效，SDK 不重应用。
   - SDK 在 send() 之上加三件事：permissions 引擎接 tool-approve 事件拦截工具调用、onEvent 流式透传、Stop / StopFailure 事件触发。
   - 没有 SDK 级中途闸：干完（模型停调工具）或杀（stop()）。预算闸在 userland：看 Answer.usage，超了手动 stop()。
   - mode 隐式：spawn(task) 出来 = subagent，agent.run() 直接 = primary。没有 .mode()。
   - run() 自己恰好发一次 Stop（成功）/ StopFailure（出错）；调用方别再补发（补发就是双发）。
   - Stop / StopFailure / PermissionDenied 是通知类事件：订阅方抛错由 bus.emit 通用路吞掉（when.ts），
     不劫持 run 的主结果 / 主错误 / tool-approve 判定。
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

import { randomUUID } from 'node:crypto'                     // 生成 compact 标记的 uuid（#applyRecall）
import { z } from 'zod'                                      // AskDecisionSchema：问人回答的形状
import { Agent as CoreAgent } from '@kernel4632/agent-core'  // core agent：send 全循环本体、Tool.load 透传
import type {
    Callbacks, Config as CoreConfig, Input as CoreInput, Message as CoreMessage, ToolApproveEvent,
} from '@kernel4632/agent-core'
import { bus } from './when.js'                              // 生命周期事件总线（when.ts）：emit 分发给 when(事件名) 的订阅
import { ask } from './ask.js'                               // 问人卡片（ask.ts）：permissions ask 没人拍板时的兜底卡片
import { assembleSystem } from './memory.js'                 // system 的 memory 四段拼装（memory.ts）：buildConfig 用它
import { buildTools } from './tools.js'                      // .use() 条目 → core Tool 转换（tools.ts）：#sync 每轮现展开
import { NonRetryable } from './utils/errors.js'             // 不可重试错误：run 有 deny 时抛，repeat 跳过剩余重试
import { isPlainObject } from './utils/plain-object.js'      // 普通对象判断：挖嵌套结构找资源串（和 permissions 共用）
import { recordRun } from './utils/recording.js'             // 蓝图记录：run 节点在本体经注册表记（flow.ts 顶层装实现）
// permissions 引擎：规则判定 / 可见工具（组展开住在 tools.ts 的 buildTools 里）
import { effectivePermissions, evaluate, visibleTools } from './permissions.js'
import { ASK_DECISIONS } from './types.js'                   // permissions 问人兜底回答枚举（运行时单一来源）
import type {
    AgentContract, AgentSpec, AgentFromOptions, LifecycleEvent, ModelConfig,
    PermissionsConfig, PermissionEffect, PermissionDecision,
    RecallMode, RunOptions, SystemSpec, UseInput, Answer,
} from './types.js'                                          // 公共类型枢纽（types.ts）：AgentSpec / PermissionDecision 等形状

// ================= 常量 =================

// recall('near') 保留的条数（约值，不是硬承诺）：从窗口内第一条 user 消息切，保证一轮不被劈成两半。
// 20 的取舍：典型单轮工具链（一句用户输入 + 若干 tool-call / tool-result + 收尾）约十几条，20 条盖得住一轮；
// 再小一轮会被劈成两半，切点回退（#pushMarker 的 tool 回退）也救不回整轮。
const NEAR_MESSAGES = 20

// recall compact 标记的前缀：只给 #removeOwnMarker 的 startsWith 认旧标记用。标记内容在 push 处写全字面量，不用它拼。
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
 * 命名分工（两处只差大小写）：小写 agent(name) 是 builder 入口函数，日常调用都用它；
 * 大写 Agent 是这个类（静态 from / Tool，Agent.from(spec) 重建实例）。
 * 类实现的公共契约是 types.ts 的 AgentContract 接口（接口不叫 Agent：index.ts 显式导出类会遮蔽同名类型）。
 */
export class Agent implements AgentContract {
    #spec: AgentSpec                          // 纯数据 spec：builder 写它，run 时读它建 core
    #core: CoreAgent | undefined               // agent-core 实例：第一次 run 才建——builder 阶段 .model() 可能还没调用，buildConfig 缺 model 会抛
    // 对话历史：core 消息形状（role / content 访问有类型）；交给 core 后是同一个数组，core 原地追加，swap 保留它
    #history: CoreMessage[]
    #id: string | undefined                    // 实例 id，宿主区分会话用；不给由 core 生成
    #approvals = new Set<string>()             // 人选过 always 的记录（工具名 + 本次资源串）：本实例内不再问；跨会话持久化是 userland 的事
    #lastMarkerId: string | undefined          // 上一个 #pushMarker 推的标记消息 id：下轮按 id 精确认出自己的标记删除（找不到回退倒扫，见 #removeOwnMarker）

    constructor(spec: AgentSpec, options: AgentFromOptions = {}) {
        this.#spec = spec                            // builder 和 instance 共用同一份 spec：builder 写字段，run 读它建 core
        // AgentFromOptions.history 是 unknown[]（resume / fork 的公共契约，调用方传进来的就是 core 拿到的 history）：
        // cast 到 core 消息形状只在这一个入口，下游（#applyRecall / 交给 core）全程有类型。
        this.#history = (options.history ?? []) as CoreMessage[]
        this.#id = options.id                        // 实例 id 给宿主区分会话用；不给由 core 生成
    }

    /** Agent.from(spec, opts)：从 JSON spec 重建 per-session 实例（resume / fork / blueprint 重放）。 */
    static from(spec: AgentSpec, options: AgentFromOptions = {}): Agent {
        return new Agent(spec, options)
    }

    /** Agent.Tool：agent-core 的工具文件读取器原样透传——Agent.Tool.load(paths) 读成工具对象喂 .use()，SDK 不另造轮子。 */
    static readonly Tool: typeof CoreAgent.Tool = CoreAgent.Tool   // 显式注解：不写的话 d.ts 发射报 TS2883（推断类型引用 agent-core 深路径的 load，不可命名）

    get name(): string { return this.#spec.name }                    // 实例名 = spec.name（builder agent(name) 起的同一个名）
    get spec(): AgentSpec { return this.#spec }                      // 当前 spec（纯数据）：建 core、序列化、Agent.from 重建都读它
    // 对话历史：core 原地追加同一数组，SDK 只动 compact 标记（见 #applyRecall）
    get history(): unknown[] { return this.#history }

    // --- builder：写 spec 字段，返回自身继续链（六个方法的契约全见 types.ts 的 AgentContract 接口） ---

    // 写 spec.model：模型配置透传 agent-core Config（run 时 buildConfig 读它建 core）
    model(config: ModelConfig): Agent { this.#spec.model = config; return this }
    // 写 spec.system：对象形式的 memory 四段 run 时读文件拼进 system（memory.ts）
    system(prompt: string | SystemSpec): Agent { this.#spec.system = prompt; return this }
    // 工具条目追加进 spec.use：重复调用累积，不覆盖；工具对象 / 组名 / 带选项的组都收（组展开在 run 时由 tools.ts 做）。
    // 整组换新追加：permissions 的 effectivePermissions 和 tools.ts 的 buildTools 都按 spec.use 数组引用缓存——
    // 原地 push 引用不变，缓存会旧。
    use(...tools: UseInput[]): Agent {
        this.#spec.use = [...(this.#spec.use ?? []), ...tools]
        return this
    }
    // 写 spec.recall：历史召回范围（none / far / near，折历史的逻辑在 #applyRecall）
    recall(mode: RecallMode): Agent { this.#spec.recall = mode; return this }
    // 写 spec.permissions：permissions 引擎配置（order / rules / ask 兜底），引擎在 permissions.ts
    permissions(config: PermissionsConfig): Agent { this.#spec.permissions = config; return this }
    // 写 spec.workingDir：memory 相对路径也拿它当 anchor（memory.ts 按它读）
    workingDir(path: string): Agent { this.#spec.workingDir = path; return this }

    // --- instance ---

    /** 跑一轮全循环；契约见 types.ts 的 AgentContract。input 序列化（字符串 / 内容块数组直传、其余转 JSON）在文件末尾的 toCoreInput。 */
    async run(...args: [input?: unknown, opts?: RunOptions]): Promise<Answer> {
        // rest 元组替代 arguments：读 args.length 区分「显式传 undefined」和「没传参」（run() vs run(undefined)）——
        // 重放按 hasInput 决定落不落 flow 的 input；元组还带类型。
        const [input, opts] = args
        const denials: string[] = []            // 本次 run 里发生过的 deny；结束时若有，抛 NonRetryable
        // deny 错误单一构造处（成功路 / 失败路收尾共用，文案不分叉）：带 send 错误时一并捎上——
        // send 自己抛错（模型 API 错等）且已有 deny 时，deny 和原始错误都看得见，排查不丢现场。
        const denyError = (also?: string) => new NonRetryable(
            `permissions denied: ${denials.join('; ')}${also ? `; 另有 send 错误: ${also}` : ''}`)
        const callbacks: Callbacks = {
            onEvent: async event => {
                // 流式透传给调用方（RunEvent = core 的 Event，不用 cast）
                opts?.onEvent?.(event)
                // permissions 引擎在这拦截；#approve 抛错（卡片推送失败 / decision 过不了 schema）会穿出这里
                // 进下面的 catch → StopFailure → 原样上抛，整次 run 中断
                if (event.type === 'tool-approve') await this.#approve(event, denials)
            },
        }
        let answer: Answer                      // send 的产出；catch 路必抛，走到 try 外就是成功赋值
        try {
            // 蓝图记录在本体：agent 节点 + run 节点 + ref 边（flow 外空操作）。hasInput = 显式传参（哪怕 undefined），重放照传。
            // 记在 #ensure 之前：#ensure 抛（没 .model() 等）的失败 run 也进 IR——重放照跑、失败照抛，IR 不假装这次 run 成功过。
            // 在 try 内：recordRun 自己的序列化抛（如某工具 parameters 转不动 JSON Schema）也走 catch → StopFailure → 原样上抛，
            // flow 内外行为不分叉。
            recordRun(this, input, args.length > 0)
            // ensure / sync / recall 全在 try 内：没 .model() 时 #ensure 在这抛，失败同样走 StopFailure——
            // 契约「run 恰好发一次 Stop（成功）/ StopFailure（出错）」覆盖整个 run，不只是 send 那段。
            const core = this.#ensure()
            this.#sync(core)                       // config 和 tools 每轮现读 spec：builder 改完、swap 完下一轮生效
            this.#applyRecall()                    // recall 在 send 前折历史：none / near 追加 compact 标记，不删消息
            answer = await core.send(toCoreInput(input), callbacks)
        } catch (error) {
            // 出错收尾：触发 StopFailure 事件。载荷只带 reason（错误消息）：Error 实例没有可枚举属性，
            // JSON.stringify 给 {}——重放 / when 驱动时载荷经 agent.run(payload) 序列化进模型 prompt，
            // 带 error 等于送 "{}" 噪音。reason 是 subject 字段（matcher 按它命中），订阅方按失败原因过滤。
            // StopFailure 同为通知类事件：订阅方抛错由 bus.emit 通用路吞掉（when.ts），不劫持本次 run 的真实错误。
            const reason = error instanceof Error ? error.message : String(error)
            await this.emit('StopFailure', { reason })
            // 失败路的 deny 不静默丢：send 自己抛错（模型 API 错等）且已有 deny，NonRetryable 两者都带——
            // repeat 见到它跳过剩余重试，原始错误消息留在文案里，排查不丢现场。
            if (denials.length) throw denyError(reason)
            throw error
        }
        // send 成功但有 deny：同样走 StopFailure（契约：恰好一次 Stop / StopFailure），reason 取要抛的错误消息——
        // 订阅方过滤和调用方错误消息同源；再抛 NonRetryable——run 内的重写不算数，repeat 跳过剩余重试原样抛给 flow，
        // fallback 不接（契约在 utils/errors.ts）。
        if (denials.length) {
            const denied = denyError()
            await this.emit('StopFailure', { reason: denied.message })
            throw denied
        }
        // Stop 是通知类事件：await 保证订阅方跑完再返回（重放 / 测试的时序靠它）；
        // 订阅方抛错由 bus.emit 通用路吞掉（when.ts），不劫持本次 run 的主结果。
        await this.emit('Stop', { answer })
        return answer
    }

    /** mid-conversation 换 spec 保留 history；契约见 types.ts 的 AgentContract。 */
    swap(newSpec: AgentSpec): void {
        this.#spec = newSpec                       // 整份换掉；history 数组不动，对话接着走
        if (this.#core) this.#sync(this.#core)     // core 已建：config / tools 就地换，下一轮生效
    }

    /** 立即取消当前运行；契约见 types.ts 的 AgentContract。实现：core.stop() abort 当前取消器，loop 补完"已取消"结果后退出。 */
    stop(): void {
        // 契约是 void：不等 Stopped 返回值，要等就盯着下一次 run 的取消结果。
        // 空 catch：stop 的拒绝不炸进程（和 when.ts / spawn.ts 同一纪律——promise 出生就挂空 catch）。
        void this.#core?.stop().catch(() => {})
    }

    /** 触发一个生命周期事件；契约见 types.ts 的 AgentContract 和 PermissionDecision。 */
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
        if (!this.#core) this.#core = CoreAgent.create({           // 第一次 run 才建 core
            ...buildConfig(this.#spec),                            // buildConfig 现读 spec（缺 model 在这抛）
            id: this.#id,                                          // 实例 id 给宿主区分会话；不给由 core 生成
            history: this.#history,                   // 同一个数组交给 core（core 构造原样收下）：core 原地追加，#history 始终跟着长
            tools: [],                                // 先空着建 core：#sync 每轮把组展开 + permissions 过滤后的工具表写进 core.tools
        })
        return this.#core                                        // 返回已建的 core
    }

    // 每轮开工前把 spec 同步到 core：config（含 system / memory 重读）和 tools（组展开 + bare deny 移除）都现算。
    #sync(core: CoreAgent): void {
        core.config = buildConfig(this.#spec)                        // config 每轮现建：system 的 memory 文件重读（有 mtime 缓存）
        core.tools = visibleTools(effectivePermissions(this.#spec), buildTools(this.#spec))   // tools 每轮现展开：组展开+permissions 过滤（bare deny 移除）
    }

    /*
     * recall 在 send 前折历史。core 契约是 history 只增不删（截断会毒化后续请求、丢完整历史），
     * 所以 none / near 都不删消息，只追加 role:'compact' 标记：core 的 context/build 只发
     * 标记 until 指向的消息之后的原文，标记内容折进 system。
     * 历史始终完整。主线三行：far 直接走 → 删掉自己的旧标记 → 按模式推本轮标记。
     * none 每轮只留一个标记，消息本体随轮数线性变长。
     */
    #applyRecall(): void {
        const mode = this.#spec.recall
        if (!mode || mode === 'far') return       // far：core 默认全量发，不动
        this.#removeOwnMarker()                   // 先做减法：删掉自己的旧标记，跑一千轮不堆一千个 compact
        this.#pushMarker(mode)                    // 按模式折历史，推本轮标记
    }

    /*
     * 追加推新标记前，先删掉自己上一个 marker（做减法）：none/near 跑一千轮不会堆一千个 compact。
     * 按 id 定位（#lastMarkerId）：真实收益是精确认出自己的标记——不靠 content 前缀猜、不误删 core 的压缩 marker。
     * 性能上别误会：正向 findIndex 在 none 模式仍是 O(history)——标记每轮 push 到尾部、send() 又往它后面追加消息，
     * 下一轮几乎要扫掉整段历史才命中；找不到才回退的倒扫反而更快（标记就在尾部附近，倒扫几步命中）。
     * 回退倒扫只在 id 找不到时用：宿主 resume 进来的历史没记过这个 id / 标记被外部删了。
     * 只认 SDK 自己的 marker（content 以 recall(' 开头）；core 的压缩 marker（总结文字）不动。
     * 宿主 resume 进来的 compact 消息 content 可能不是字符串：非字符串不是自己的 marker，跳过。
     */
    #removeOwnMarker(): void {
        const history = this.#history             // core 消息形状：role / content 访问有类型，不用 cast
        let replaced = false                      // 是否按 id 删掉了旧标记
        if (this.#lastMarkerId !== undefined) {
            // 按 id 定位自己的标记（上轮 #pushMarker 记下的 id）
            const index = history.findIndex(message => message.id === this.#lastMarkerId)
            if (index >= 0) { history.splice(index, 1); replaced = true }   // 找到：删掉
        }
        if (!replaced) {
            // id 没找到（resume 进来的历史没记过这个 id / 标记被外部删了）：回退倒扫，标记就在尾部附近
            for (let index = history.length - 1; index >= 0; index--) {
                const message = history[index]
                if (message.role !== 'compact') continue                 // 不是 compact 标记：跳过
                if (typeof message.content !== 'string') continue        // content 非字符串：不是自己的标记，跳过
                if (message.content.startsWith(RECALL_MARKER)) history.splice(index, 1)   // SDK 自己的标记：删掉
            }
        }
    }

    // 按模式折历史，推本轮标记（role:'compact'，until 指向折叠点前一条，core 只发标记之后的原文）；
    // 记下 #lastMarkerId：下轮 #removeOwnMarker 按 id 定位删除。
    #pushMarker(mode: RecallMode): void {
        const history = this.#history
        if (mode === 'none') {
            // 无状态（ARTEX 的 "each wake is fresh"）：已有历史全部折进标记，本轮只发 send() 即将追加的新输入。
            const last = history.at(-1)
            if (!last) return                                          // 空历史：没东西可折，不推标记
            const id = randomUUID()
            history.push({                                                      // recall('none') 的标记：每轮无状态，之前的历史不发给模型
                id, role: 'compact', until: last.id,
                content: "recall('none')：每轮无状态，之前的历史不发给模型",
            })
            this.#lastMarkerId = id                                    // 记下本轮标记 id：下轮按 id 定位删除
            return
        }
        // near：只发最近约 NEAR_MESSAGES 条原文。切点：窗口内第一条 user 消息（干净的轮边界）；
        // 窗口里没有 user（纯 assistant / tool）就切在窗口头，且头若是 tool 结果就回退到它所属的 assistant——
        // 调用和结果成对不被劈开。
        const from = Math.max(0, history.length - NEAR_MESSAGES)          // 窗口头：最近约 NEAR_MESSAGES 条
        // 只扫窗口内（slice 出来就是最近约 NEAR_MESSAGES 条）：findIndex 带 index >= from 在全历史上是白扫旧历史
        const found = history.slice(from).findIndex(message => message.role === 'user')
        let cut = found < 0 ? from : from + found                        // 切点：找到 user 切在它的位置；没找到切在窗口头
        if (found < 0) {
            while (cut > 0 && history[cut].role === 'tool') cut--        // 窗口头是 tool 结果：回退到它所属的 assistant，调用和结果成对不劈开
        }
        if (cut <= 0) return                                              // 0：本来就全在窗口内
        const id = randomUUID()
        // 折叠标记：until 指向切点前一条，core 只发标记之后的原文
        history.push({                                                          // recall('near') 的标记：只发最近约 20 条原文，更早的保留但不发
            id, role: 'compact', until: history[cut - 1].id,
            content: `recall('near')：只发最近约 ${NEAR_MESSAGES} 条原文，更早的历史完整保留但不发给模型`,
        })
        this.#lastMarkerId = id                       // 记下本轮标记 id：下轮按 id 定位删除
    }

    /*
     * permissions → tool-approve 接线（plan 核心语义 6）。deny 调 deny(reason)，core 记拒绝结果给模型重写；
     * allow 放行；ask 先查本实例 always 记录，再发 PermissionRequest（带 this 当 source，agent 过滤可拍板），
     * 没人拍板才问人（#askHuman）——超时兜底按 permissions 配置的 askTimeout / askDefault
     * （默认 60s / reject），不永久挂死。
     */
    async #approve(event: ToolApproveEvent, denials: string[]): Promise<void> {
        // 事件不带输入，从 history 按 toolCallId 找回：#history 就是 core 原地追加的同一数组，approve 时调用已在里面
        const resources = resourcesOf(this.#history, event.toolCallId)
        // always 记录的键：工具名 + 排序后的资源集——同工具同资源集、参数顺序不同是同一个键，不再重新问人。
        // 分隔符 \u0000：工具名和资源串不会含它，拼接不撞键（换逗号的话，含逗号的资源会撞键且看不见）。
        // 复制着排：resources 原顺序还要进 evaluate 和 PermissionRequest 载荷。
        const key = `${event.toolName}\u0000${[...resources].sort().join('\u0000')}`
        const config = effectivePermissions(this.#spec)
        const effect = evaluate(config, event.toolName, resources)
        if (effect === 'deny') {
            // deny 最大：always 记录和 userland 的 allow 都压不过规则 deny
            await this.#denyToolCall(event, denials, `${event.toolName}: 规则拒绝`)
            return
        }
        if (effect === 'allow' || this.#approvals.has(key)) return        // 规则放行，或人选过 always：直接过，不再问人

        // ask：userland 的 approvals 持久化经 PermissionRequest 挂进来（opencode 先查 durable 记录再决定问不问人）
        // 订阅方抛错由 bus.emit 通用路吞掉（when.ts）：decision 留 undefined，按没人拍板处理，落到 #askHuman 的卡片；
        // 卡片路径（ask 内同事件）再抛则穿出 #approve → onEvent → core.send，进 run() 的 catch：
        // StopFailure → 原样上抛调用方，整次 run 中断（ask.ts 契约：错误不静默）
        const decision = await this.emit('PermissionRequest', { tool: event.toolName, resources })
        // decision 是裁决定死字段（types.ts 的 PermissionDecision）；effect 只留 PreToolUse 拦截，不进这条路径
        const verdict = decision?.decision
        if (verdict === 'allow' || verdict === 'once') return             // 放行这一次（once 不记录）
        if (verdict === 'always') {
            this.#approvals.add(key)                                      // 本实例记住：同工具同资源后续不再问
            return
        }
        if (verdict === 'deny' || verdict === 'blocked' || verdict === 'reject') {
            await this.#denyToolCall(event, denials, decision?.reason ?? `${event.toolName}: PermissionRequest 拒绝`)
            return
        }
        // 没人拍板（没订阅 / 都返回 undefined / verdict 是 ask）：问人
        await this.#askHuman(event, config, key, denials)
    }

    // permissions ask 没人拍板时问人：卡片和权限请求合成同一个 PermissionRequest 事件（ask.ts 契约），
    // 超时 / default 兜底按 permissions 配置（config.askTimeout / askDefault），不永久挂死。
    async #askHuman(event: ToolApproveEvent, config: PermissionsConfig, key: string, denials: string[]): Promise<void> {
        // default 恒有值，这条路径不会抛 AskTimeoutError；它只在 userland 直接调 ask() 没给 default 时出现（isAskTimeout 判）。
        const answer = await ask(`允许 ${event.toolName} 运行？`, AskDecisionSchema, {
            options: [...ASK_DECISIONS],                  // 候选项和 AskDecisionSchema 枚举同源（types.ts）
            tool: event.toolName,                         // 载荷带工具名：matcher 订阅按它过滤卡片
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
    // （run 结束时若有 deny 抛 NonRetryable），再通知订阅方。
    // PermissionDenied 是通知类事件：订阅方抛错由 bus.emit 通用路吞掉（when.ts），不劫持本次 tool-approve 判定。
    async #denyToolCall(event: ToolApproveEvent, denials: string[], reason: string): Promise<void> {
        event.deny(reason)
        denials.push(reason)
        await this.emit('PermissionDenied', { tool: event.toolName })
    }
}

/** agent(name)：builder 入口，src/index.ts 导出的就是它。 */
export function agent(name: string): Agent {
    return new Agent({ name })
}

// ================= tool-approve 取资源：history 回查 =================

// tool-approve 事件不带工具输入，但审批发生时调用已写进 history（core 先 record 再 approve），按 toolCallId 倒序找回。
// 倒序：approve 刚发生，调用就在 history 尾部附近，倒扫几步命中（正序要扫全段）。
function resourcesOf(history: CoreMessage[], toolCallId: string): string[] {
    for (let index = history.length - 1; index >= 0; index--) {
        const message = history[index]
        // 只有 assistant 消息可能带 tool-call 块：非 assistant 或 content 不是块数组，跳过
        if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
        // assistant 的 content 是 core 的内容块数组（AssistantMessage 契约）：tool-call 块带 toolCallId / input
        for (const part of message.content) {
            // 命中这次调用：input 里挖出全部字符串当资源串（stringsOf），直接返回
            if (part.type === 'tool-call' && part.toolCallId === toolCallId) return stringsOf(part.input)
        }
    }
    // 倒序走完没找到：给空集，evaluate 拿 '*' 去撞规则
    return []
}

// 工具输入里的所有字符串都是可匹配资源（Bash 的 command、Read 的 path ...）；嵌套对象和数组也挖出来。
function stringsOf(value: unknown, found: string[] = []): string[] {
    if (typeof value === 'string') found.push(value)                    // 字符串：直接收进结果
    else if (Array.isArray(value)) {
        for (const item of value) {
            stringsOf(item, found)                                      // 数组：逐元素下钻，收集里面的字符串
        }
    } else if (isPlainObject(value)) {
        for (const item of Object.values(value)) {
            stringsOf(item, found)                                      // 对象：逐字段值下钻，收集里面的字符串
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

// agent-core send 只收字符串或内容块数组；其它结构（ADAS 传对象）序列化成 JSON 文本给模型。
function toCoreInput(input: unknown): CoreInput | undefined {
    if (input === undefined || typeof input === 'string') return input
    // 数组原样透传：CoreInput 是 core 的内容块数组形状，元素形状由 core 的边界校验，SDK 不重查
    if (Array.isArray(input)) return input as CoreInput
    return JSON.stringify(input)
}
