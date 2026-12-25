# @kernel4632/@kernel4632/agent-sdk 设计

## 一句话

**@kernel4632/agent-sdk**：用 TS 组合任意 agent 结构的编排库。一个 Blueprint 同时是运行时结构、块编辑器数据、可序列化 JSON。

和 agent-core 配对：agent-core 是底层引擎，管单次模型调用 + send() 全循环；@kernel4632/agent-sdk 是上层开发套件，管组合多 agent 软件。

## 四层心智模型

| 层 | 是什么 | 导出 |
|---|---|---|
| 大脑 | 一个模型 + 一段 prompt + 一套工具 + 一套规则 | `agent` |
| 接线 | TS 里把 agent 接起来，flow + 四动词 | `flow` `spawn` `repeat` `when` `ask` |
| 记忆 | 跨 agent 共享的黑板 | `store` |
| 存档 | 接线的保存/加载/可视化 | `blueprint` |

一句话：**agent 是大脑，flow 是接线，store 是记忆，blueprint 是存档。** when/spawn/repeat/ask 是接线时用的四个动词。

## 命名

| 名字 | 是什么 | 一眼懂 |
|---|---|---|
| `agent` | 数据优先的单元：spec 是可序列化对象，模型能生成，能进 store 能出 store | 智能体单元 |
| `flow` | TS 闭包编排：body 是 async，原生控制流 | 流程 |
| `store` | 多 scope 黑板：json / queue / log / graph 四种 | 黑板：json / queue / log / graph 四种共享状态 |
| `when` | 响应变化：store / 文件 / cron / 事件 | 当…时 |
| `spawn` | 独立根：句柄 + 取消 | 派生 |
| `repeat` | 循环 + 重试 | 重复 |
| `ask` | 人在环路：暂停等人 | 问 |
| `blueprint` | 可序列化 + 可视化 + 可执行三合一 | 蓝图 |

```ts
import { agent, flow, store, when, spawn, repeat, ask, blueprint } from '@kernel4632/agent-sdk'
```

`store` 是全项目唯一和 HOP 第 9 条避开列表打架的名字，保留不改：它是 agent 编排生态里「共享黑板 / 记忆」的标准词（LangGraph 的 store 同叫），这里它就是记忆主体本身（四层模型的「记忆」层）——同类库标准说法，直接用。

## API

### agent：builder 写 spec，instance 跑

builder 六个方法，全部是 spec 字段写入器：

```ts
agent(name)
  .model(config)                    // 透传 agent-core Config {model, baseURL, apiKey, protocol, ...}
                                    // Config.loop / compact / retry 也从这透传，send() 原生生效
  .system(prompt | { prompt, memory?: { project?, user?, rules?, auto? } })
                                    // memory.project = CLAUDE.md / AGENTS.md
                                    // memory.rules = path-scoped lazy load（.claude/rules/*.md、.roo/rules-{slug}/*.md）
                                    // memory.user = ~/.claude/CLAUDE.md，memory.auto = auto memory
  .use(...tools | groups)           // 工具定义直接内联（zod parameters，run 参数自动推导类型）：
                                    // .use({ name: 'search', description: '搜索', parameters: z.object({ q: z.string() }), run: web.search })
                                    // agent 内部转成 agent-core Tool（JSONSchema7），不需要 tool() 包装
                                    // 也接受通配字符串、或 groups：['read', ['edit', {fileRegex}], 'command', 'mcp']
                                    // group → 内置工具列表映射，fileRegex → permissions rules
  .recall('none' | 'far' | 'near')   // agent-core 内部历史
  .permissions({ order, rules, defaultMode })     // 引擎，见 permissions 节
  .workingDir(path)                 // session start cwd，Read/Edit 规则 anchor 在这
// → Agent
```

`description` 是 spec 字段（不是方法）：spawn-select / route tool 选 agent 时暴露 `{name, description}` 给模型。固定角色 agent 不设，模型驱动委派 agent（opencode subagent / Roo mode / Claude Code subagent）设。

instance：

```ts
.run(input, { onEvent? }) → Promise<Answer>   // send() 薄包装，见核心语义
.swap(newSpec)                                 // mid-conversation 换 spec，保留 history
.emit(event, payload) → Promise<decision>      // 触发生命周期事件
Agent.from(spec, { history?, id? }) → Agent    // 从 JSON spec 构造 per-session 实例
```

`Answer` = agent-core 的 `{ reason: 'no-tool' | 'tool-stop', text, steps, usage }`。

mode 隐式：`spawn(fn)` 出来 = subagent，`agent.run()` 直接 = primary。没有 .mode()。

### flow：TS 闭包编排

```ts
flow(name, body, ext?) → Blueprint
// body: context => Promise<value> | value
// context: { input, warm(agent), ext }
//   warm(agent): 把实例标成 warm，本次记录里它后续的 run 记成 warm run，重放跳过（when 订阅接管驱动）；可链式 context.warm(agent).run(...)
//   ext: 宿主自挂字段（session、services 这类），flow() 第三参传入，body 经 context.ext 拿到
```

记录模式：body 跑一遍，每个组合子调用（store / spawn / repeat / when / ask / agent.run）记成节点。
原生 JS（`let`、for 静态展开、`Promise.all`、`Math.random`）是 runtime，不进 blueprint。
Blueprint = 结构（节点 + 边 + store + agent spec），runtime 变量在执行 trace 里。

### store：四种，name+scope 跨 flow 解析

四种类型，各管一种访问模式：

| 类型 | 访问模式 | 管什么 |
|---|---|---|
| `json` | 覆写快照 | 状态位、产物、配置 |
| `queue` | 原子投递 | 传输：任务/消息 id 流 |
| `log` | append + 检索 | 过程流、记忆流 |
| `graph` | 类型化节点 + 类型化边 + 遍历 | **业务图**：资产树、攻击链、依赖、血统 |

```ts
store.json(name, { scope, schema?, default? })
  .load() / .save(v) / .snapshot()                // 覆写

store.queue(name, { scope, schema })
  .push(v) / .pushAll(vs) / .take() / .tryTake() / .peek() / .empty() / .size() / .snapshot()   // 原子；take 空队列挂起等 push（永不返回 undefined），tryTake 非阻塞探测（空给 undefined），收工靠 END 哨兵

store.log(name, { scope, schema, embedder?, metric?, onEmbedError? })   // onEmbedError = embedder 抛错时的失败出口（没给 store.ts 落 console.warn 兜底）
  .append(v | v[]) / .snapshot()
  .search(query, { recency?, importance?, relevance?, topK?, orderBy?, exclude? })
  //   带 embedder：embedding 相似度检索；不带：关键词 + 打分
  .sample(n, { orderBy?, exclude? })
  .update(id, patch) / .read(id)                  // append-only

store.graph(name, { scope, nodes: { typeName: zod }, edges: { edgeName: { from, to } } })
  .addNode(type, value) / .readNode(type, id) / .updateNode(type, id, patch)
  .addEdge(name, fromId, toId) / .removeEdge(name, fromId, toId)
  .children(id) / .parents(id, edgeName?)         // 遍历
  .subgraph(rootId)                               // 整棵子树（节点+边），喂模型靠它
  .outgoing(id, edgeName) / .incoming(id, edgeName)
  .ready(type, { edge, field?, value? })          // edge 边指向的节点全 field:value 的本类节点（默认 status / done）；edge 必填
  .query({ node?, where? }) / .snapshot()   // snapshot = 全图 { nodes, edges }，唯一出口
```

**graph 是业务图一等公民**：节点类型和边类型带 schema/约束声明，边是一等记录（带类型和 from/to），遍历/查询是 store 方法。
业务图逻辑不再散在 userland 工具里手写 join/subtree/ready。边的 to 可以指向**另一个 graph 的节点 id**
（id 是字符串，store 不校验同库）——典型：探索图的 targets 边指向资产图的资产。
多张图按 scope 分：global 图跨任务持久（资产库存），task 图任务级（攻击状态）。

分工线：**graph 是结构**（谁和谁有关系），**queue 是传输**（现在谁干活），**log 是过程**，**json 是状态**。典型组合：意图记录在 graph（prereq/targets 边），意图 id 走 queue，8 个 worker take 到 id 后读 graph 拿详情。

scope：`'global'`（跨任务跨 flow）/ `'task'`（同任务跨 flow）/ `'session'`（同会话）。两个 flow 里 `store.log('findings')` 是同一个 log。

不传 backend 用 memory（graph 默认邻接表：nodeId → 出边/入边 Map），持久化后端是插件（sqlite/postgres：nodes 表 + edges 表）。

### 事件系统：两个动词 + 两个糖

```
when（订阅） → emit（触发） + ask（等人，糖） + onEvent（流式透传）
```

**when——唯一订阅 API**：

```ts
when(source, { matcher?, agent?, debounce?, initial?, run }) → WhenHandle
// source: store | 文件路径 | cron 字符串 | 事件名
// WhenHandle = Handle（promise + cancel + events）+ ready：文件源等 chokidar 布防完成才 resolve，其余源订阅后立即 resolve
```

30+ 生命周期事件就是事件名当 source：

```ts
when('PreToolUse', { agent: cc, matcher: 'Bash', run: async (e) => { ... } })
when(world, { debounce: 2000, initial: true, agent: planner, run: snap => planner.run(snap) })   // store 变更
when('/path/AGENTS.md', { run: reload })       // 文件
when('0 8,20 * * *', { run: reflect })         // cron
```

事件全集单一来源：types.ts 的 LIFECYCLE_EVENTS（35 个，类型由它推导；加事件只改那里，此处不列快照）。

**emit——instance 方法，触发事件**：

```ts
await cc.emit('UserPromptSubmit', { prompt }) → decision
// decision: deny / allow / ask / updatedInput / additionalContext / modified / blocked
```

**ask——等人糖**：

```ts
ask(prompt, schema, { timeout?, default?, options?, comment?, tool?, event? }) → Promise<value>
// tool: 卡片针对的工具名（permissions 引擎传），matcher 订阅按它过滤卡片（subject = tool）。
// event: 'PermissionRequest' | 'Elicitation'，卡片走哪个生命周期事件；默认 Elicitation。
// permissions 引擎触发时传 PermissionRequest——卡片和权限请求合成一个事件，userland 一处订阅。
```

链路：ask 触发 PermissionRequest / Elicitation 事件 → SSE 推确认卡片到前端（id + prompt + options）→ 人回答 → POST /api/answer {id, value} → zod 校验 → 执行继续。timeout 到了用 default，不挂死。

三种调用方：permissions 引擎（ask 规则触发）、flow body（直接调，收尾确认）、模型的工具（userland 包 `ask_followup_question`，模型调工具问人）。

**onEvent——流式透传**：run opts，agent-core Callbacks 透传，不属事件总线。

### spawn / repeat

```ts
spawn(fn, opts?) → Handle              // 1 个独立根
spawn(n, fn, opts?) → Handle[]         // n 个独立根
// opts: { limit?, onEvent?, session?, sync? }
//   limit: 有界并发（种群大时不爆）
//   onEvent: 子 agent 的 text-delta / tool-call 流回父（subagent 增量报告）
//   session: { history?, permissions?, model?, agentId?, agentType?, isolation? }  // child session，不传继承父
//   sync: true → await child.run() 直接返回结果（Roo new_task boomerang）
// Handle: { promise, cancel(), events }

repeat(task, { until?, times?, fallback? }) → Promise
// until: 循环直到条件真
// times: 最多次数（重试语义，吃掉 .retry）
// fallback: 全失败回退，async，可改 store
// 退出三档：都不给 = 无限循环，消息循环靠阻塞 take（空队列挂起等 push，来一条干一条）；
// until 真那轮返回；until 一直不真且 times 用完（全程没出错）→ 返回最后一次成功的结果；
// 全失败（最后一轮仍出错）→ fallback 兜底，没给就把原错误抛出；NonRetryable 跳过剩余重试原样抛。
```

### permissions：引擎在 SDK，其余全 userland

SDK 给引擎（匹配器本身）：

```ts
.permissions({
  order: 'last-wins' | 'tiered',
  // last-wins：最后匹配赢（opencode / Roo）
  // tiered：deny→ask→allow，每 tier 第一个匹配赢，无匹配 fall through 到 defaultMode（Claude Code）
  rules: [{ action, resource, effect: 'allow' | 'deny' | 'ask' }],
  defaultMode: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions',
  askTimeout: 60_000,                          // ask 规则问人的超时（毫秒），默认 60 秒
  askDefault: { decision: 'reject' },          // 超时没人答的兜底，默认 reject：没人看着 = 不开
})
```

匹配器：通配符 `*` `?`、regex（完整 regex，negative lookahead 行）、gitignore 语法（`//` 绝对 / `~/` home / `/` 相对 / `**` 跨目录 / `*` 段内 / `!` negation；deny/ask 任意深度，allow 只 anchor）。

bare tool name deny（`Bash`）自动从 context 移除工具，scoped（`Bash(rm *)`）留工具拦匹配调用。EndConversation 例外。

```ts
evaluate(action, resources) → 'allow' | 'deny' | 'ask'
// 多资源合并：any deny > any ask > allow
// deny → 这次调用被拒；run() 结束时若有 deny 抛 NonRetryable（拒绝不重试）
// ask → 先给 userland 拍板机会（PermissionRequest 订阅），没人拍板才发 ask 卡片（once / always / reject）
```

**无人值守默认行为（不永久挂死）**：ask 规则问人时，userland 没拍板、也没人回答卡片 → `askTimeout`（默认 60 秒）后落
`askDefault`（默认 `{ decision: 'reject' }`：**没人看着 = 不开**，拒绝并触发 PermissionDenied）。
想无人值守继续跑就配 `askDefault: { decision: 'once' }`（放行这一次，下次再问）或 `'always'`（放行并记住）。
agent.ts 的 #approve 读这两个字段。

默认 base policy：allow-all + `.env` ask。不硬编码危险工具列表。

userland 各自给的（产品自己写，SDK 不替它们定）：

| userland | 谁用 |
|---|---|
| approvals 持久化（once/always/reject → store.json / settings.local.json，never override deny） | opencode / Roo / Claude Code |
| policies org 级硬 deny（managed settings，can't be overridden） | Claude Code |
| scanner：bash 拆子命令（`&& \|\| ; \|` 逐条查、strip wrappers、read-only 命令集、redirects、特殊变量、UNC、长度） | opencode / Claude Code |
| symlink 解析（requested + resolved 都匹配，loop 检测） | Claude Code |
| prompt 4 选项 UI（Yes / Yes-don't-ask-again / Yes-switch-auto-mode / No）+ comment field | Claude Code |
| denyInsteadOfPrompting / disableBypassPermissionsMode / disableAutoMode | Claude Code |
| groups → rules 翻译（fileRegex → permissions rules） | Roo |
| approval per-tool-type scopes（Bash 永久 per repo+command、file session-only、WebFetch 永久 per domain、compound 多规则、cd-generated Read rules） | Claude Code |

### blueprint：三合一

```ts
// source = IR 对象或 serialize 出的 JSON 字符串（deserialize 只收 JSON 字符串）
blueprint.run(source, input?) → Promise<value>             // 执行
blueprint.serialize(source) → string                       // JSON，进 git / store / 喂模型
blueprint.deserialize(json) → Blueprint                    // 反序列化
blueprint.toGraph(source) → { nodes, edges, params }       // 给块编辑器

// Blueprint 实例（flow() / deserialize() 的返回值）另有两件事：
bp.cancelSubscriptions() → void                            // 取消上一次重放创建的 when 订阅；幂等，重复 run() 也会自动先取消旧的
bp.ir → BlueprintIR                                        // 当前 IR，只读（每次 run 刷新）
```

agent 节点带 `source` 字段：原始配置原文（Roo mode frontmatter + rules files、opencode agent Markdown）。serialize 包含 source；deserialize 把 source 随 spec 逐字携带，round-trip 不丢原文；SDK 不解析 source，rules 路径更新是 userland 的事（导出 YAML → 改 slug → 导入）。

蓝图是运行时值：`blueprint.deserialize(candidate).run(tasks)`——agent 产出 JSON 蓝图，反序列化直接执行（ADAS 元设计、子图组合、动态改图）。

### 工具定义：普通对象（ToolDefinition），两条路

工具就是普通对象：zod parameters + run，agent 内部转 JSONSchema7。SDK 不导出 tool()，但写法有两条等价的路，`.use()` 都收：

**① 内联对象 + satisfies 保推导**（README 快速上手的路）：parameters 提成单独的 const，satisfies 把 run 参数类型绑上去——q 自动是 string，不是 any / unknown：

```ts
const searchParams = z.object({ q: z.string() })
const search = {
  name: 'search',
  description: '搜索网页',
  parameters: searchParams,
  run: async ({ q }) => web.search(q),        // q 自动是 string：satisfies 保住推导
  timeout?: number,
} satisfies ToolDefinition<typeof searchParams>

agent('name').use(search, otherTool, 'read', ['edit', { fileRegex: '\\.ts$' }])
// .use() 内部：zod parameters → agent-core Tool（JSONSchema7），喂 send()
```

**② tool() 薄包装**（examples/ 的路）：UseInput 是联合类型，TS 从内联对象字面量推不出泛型 P，run 参数会退化——examples/userland/tool.ts 用显式泛型从 parameters 推 run 参数。它是 userland 自己的包装（SDK 不导出，宿主里照写几行一样）：

```ts
// examples/userland/tool.ts：(name, description, parameters, run) → .use() 收的普通对象
const search = tool('search', '搜索网页', z.object({ q: z.string() }), ({ q }) => web.search(q))
```

模型驱动委派的路由工具（route / Task / switch_mode / new_task）也是普通对象，`.use()` 进 agent 或直接给 spawn 用。

## 核心语义

1. **`.run()` = send() 薄包装。** agent-core `send()` 原生跑 think→tool→observe 全循环（直到模型停调工具或 `stop()`），
   Config 的 loop / compact / retry 原样生效，不用手动重应用。@kernel4632/agent-sdk 在 send() 之上加三件事：
   permissions 引擎接 `tool-approve` 事件拦截工具调用、onEvent 流式透传、Stop / StopFailure 事件触发。

2. **没有 SDK 级中途闸。** 无步数限制：干完（模型停调工具）或杀（`stop()`）。无预算闸：跑飞烧钱 userland 兜底——包一层 send()，看 `Answer.usage`，超了手动 `stop()`。中途停了 history 半拉子，恢复极难，所以不设闸。模型本身不知道自己有多少次数限制，他只知道自己要努力完成目标。

3. **没有 SDK 沙箱。** 跑生成的代码 = userland 工具（普通对象：`{name:'execute', parameters: z.object({code: z.string()}), run: ({code}) => docker.run(code, {timeout})}`，
   执行环境用户自选：docker / 子进程 / Mineflayer）。OS 沙箱 = 产品 userland 包 bash 工具套 seatbelt / bubblewrap，配置放产品 settings。
   治理 = permissions 引擎。主流 agent（opencode / Roo / Aider / Cline）不用 OS 沙箱，权限门拦。

4. **路由靠工具。** agent 调工具直接写 store（`dispatchIntent` 工具的 run 直接 `world.addNode('intent', ...)` + `frontier.push(id)`）。确定性，不解析模型文本，不依赖模型的结构化输出能力。值返回：`.run()` 返回 Answer，flow body 直接用 text 或 `JSON.parse`。

5. **builder = spec 写入器。** 所有 builder 方法写 spec 字段。spec 是纯数据（能进 store、能被模型生成、能 `Agent.from` 重建）。instance = spec + history + permissions 引擎实例。N 个 session = N 个 instance。

6. **permissions 接 tool-approve。** agent-core send() 在工具运行前发 `tool-approve` 事件。permissions 引擎在 handler 里 evaluate：deny 调 `deny(reason)`；allow 放行；ask 暂停等人（ask 原语），人答完继续或拒绝。deny / allow 同步决定，ask 才暂停。

## 完整例子：ARTEX

AI 自主渗透：双业务图——**资产图**（store.graph global，资产树跨任务持久库存）+ **探索图**（store.graph task，本任务攻击状态：攻击链 + 意图依赖 + 发现）+ planner/worker 事件驱动闭环 + prove_goal + 漏洞归并 + 复测 + 人在环路。7 个 agent。

下面代码块是**结构片段**：路由工具族（dispatchIntent / endShift / graphOverview / readyIntents /
readIntent / updateIntentStatus / markGoalProven）在块内完整定义；其余工具是 userland 实现，此处省略——
goals 的 extractScope / insertAsset / decomposeGoal / seedChain，worker 的 bash / http / proxyRequest /
writeFact / recordFinding / appendActivity / searchWorkerTraces，enrich 的 dnsResolve / httpFingerprint /
serviceProbe，reporter 的 mergeFindings / generateReport / confirmMerge，retester 的 reproduceVuln /
recordConclusion，mainagent 的 taskStatus / showGraph / requestDecision。
**完整可运行版（全部工具定义好、END 哨兵收工、run-examples 真跑）在 examples/artex.ts。**

```ts
import { agent, flow, store, when, spawn, repeat, ask } from '@kernel4632/agent-sdk'
import type { GraphChange } from '@kernel4632/agent-sdk'
import { z } from 'zod'

export const artex = flow('artex', async context => {
  // ── 资产图：global 持久库存，跨任务共享 ──
  const assets = store.graph('artex-assets', {
    scope: 'global',
    nodes: {
      asset: z.object({ id: z.string(), type: z.enum(['root_domain','subdomain','ip','service','app','endpoint']), value: z.string() }),
    },
    edges: {
      parentOf: { from: 'asset', to: 'asset' },     // 资产树：host → service → endpoint
    },
  })

  // ── 探索图：本任务攻击状态 ──
  const world = store.graph('artex-world', {
    scope: 'task',
    nodes: {
      goal:    z.object({ id: z.string(), description: z.string(), status: z.enum(['open','proven']) }),
      intent:  z.object({ id: z.string(), description: z.string(), chainStep: z.number(), status: z.enum(['pending','done','skipped']) }),
      fact:    z.object({ id: z.string(), text: z.string() }),
      finding: z.object({ id: z.string(), vuln: z.string(), severity: z.enum(['critical','high','medium','low','info']), conclusion: z.enum(['reproducible','fixed','unconfirmed']).optional() }),
    },
    edges: {
      prereq:       { from: 'intent', to: 'intent' },   // 攻击链：爆破 SSH 依赖 扫端口
      targets:      { from: 'intent', to: 'asset' },    // 指向资产图的资产 id（id 是字符串，跨图就行）
      discoveredOn: { from: 'finding', to: 'asset' },   // 发现挂在哪个资产上
      supports:     { from: 'fact', to: 'goal' },       // 事实支撑哪个目标
    },
  })
  const frontier = store.queue('artex-frontier', { scope: 'task' })   // 传输：意图 id，8 worker take
  const activity = store.log('artex-activity', { scope: 'task' })     // 过程：append 流
  const done     = store.json('artex-done', { scope: 'task', default: false })
  const report   = store.json('artex-report', { scope: 'task' })

  // ── 路由工具：graph 操作的薄包装（run 里直接写图）──
  const dispatchIntent = {
    name: 'dispatchIntent',
    parameters: z.object({ intents: z.array(z.object({
      id: z.string(), description: z.string(), chainStep: z.number(),
      targets: z.array(z.string()), prereqs: z.array(z.string()),
    })) }),
    run: ({ intents }) => {
      for (const i of intents) {
        world.addNode('intent', { ...i, status: 'pending' })
        for (const t of i.targets) world.addEdge('targets', i.id, t)
        for (const p of i.prereqs) world.addEdge('prereq', i.id, p)
        frontier.push(i.id)                          // 结构进 graph，传输走 queue
      }
      return { ok: true }
    },
  }
  const graphOverview = {
    name: 'graphOverview',
    parameters: z.object({ root: z.string().optional() }),
    run: ({ root }) => root
      ? { subtree: assets.subgraph(root), world: world.snapshot() }        // 子树遍历是 store 方法
      : { assets: assets.snapshot(), world: world.snapshot() },
  }
  const readyIntents = {
    name: 'readyIntents',
    parameters: z.object({}),
    run: () => world.ready('intent', { edge: 'prereq' }),  // prereq 全 done 的意图（edge 必填），store 方法
  }
  const markGoalProven = { name: 'markGoalProven', parameters: z.object({}), run: () => { done.save(true); return { ok: true } } }
  // take 是阻塞的（空队列挂起等 push），派完工要发收工哨兵：每个 worker 一个 END，阻塞中的 take 被唤醒后各自收工
  const endShift = {
    name: 'endShift',
    parameters: z.object({ workers: z.number() }),
    run: ({ workers }) => { for (let i = 0; i < workers; i++) frontier.push('END'); return { ok: true } },
  }
  const readIntent = {
    name: 'readIntent',
    parameters: z.object({ id: z.string() }),
    run: ({ id }) => ({
      intent: world.readNode('intent', id),
      targets: world.outgoing(id, 'targets').map(a => assets.readNode('asset', a)),   // 跨图：拿资产详情
      prereqs: world.incoming(id, 'prereq'),
    }),
  }
  const updateIntentStatus = {
    name: 'updateIntentStatus',
    parameters: z.object({ id: z.string(), status: z.enum(['done','skipped']) }),
    run: ({ id, status }) => { world.updateNode('intent', id, { status }); return { ok: true } },
  }
  // 同理工具族（都是 graph/json/log 操作的薄包装）：
  //   extractScope/insertAsset → assets.addNode('asset') + addEdge('parentOf')（写资产图）
  //   writeFact → world.addNode('fact') + addEdge('supports')
  //   recordFinding → world.addNode('finding') + addEdge('discoveredOn')
  //   appendActivity → activity.append，recordIntelligence → world.addNode('fact')
  //   generateReport → report.save，mergeFindings → world.query({node:'finding'})

  // ── 7 个 agent ──
  // ① goals：目标分解 + 种子攻击链（写资产图 asset 节点 + 探索图 goal/intent 节点 + prereq 边）
  const goals = agent('goals')
    .system(`Decompose target into scope. Populate asset graph. Seed attack chain.`)
    .use(extractScope, insertAsset, decomposeGoal, seedChain)
    .recall('none')

  // ② planner：读态势 → 挑能干的意图 → 派活 → 判 prove_goal
  const planner = agent('planner')
    .system(`Read the graph (graphOverview/subgraph). Dispatch only intents whose prereqs are proven.
Each wake is fresh; the graph is your only memory. When goal proven, call markGoalProven.`)
    .use(graphOverview, readyIntents, dispatchIntent, endShift, updateIntentStatus, markGoalProven)
    .recall('none')

  // ③ worker：领意图 → 读图拿 targets → 真实执行 → fact/finding 写回图 → 留过程
  const worker = agent('worker')
    .system(`Execute this intent. Read its targets from the graph. Use real tools. Write back every fact, asset, finding.
Append your trace to activity. Search other workers' traces before duplicating.`)
    .use(readIntent, bash, http, proxyRequest, writeFact, insertAsset, recordFinding, appendActivity, searchWorkerTraces, updateIntentStatus)
    .recall('none')
    .permissions({
      order: 'last-wins',
      rules: [
        { action: '*', resource: '*', effect: 'allow' },               // allow-all 打底，写在前面
        { action: 'shell', resource: 'bash *', effect: 'ask' },        // last-wins：写在后面的 ask 压过 allow-all 打底（guard：问人）
        { action: 'shell', resource: 'nmap *', effect: 'ask' },
        { action: 'shell', resource: 'proxyRequest *', effect: 'ask' },
      ],
    })
  // approvals 持久化 + scanner 拆子命令 = userland

  // ④ enrich：DNS / HTTP 异步补全，enriched 记录写回图
  const enrich = agent('enrich')
    .system(`For each new asset, resolve DNS, fingerprint HTTP, probe services. Write back enriched records to the graph.`)
    .use(dnsResolve, httpFingerprint, serviceProbe, insertAsset)
    .recall('none')

  // ⑤ reporter：漏洞归并 + 统一报告（读 finding 节点，写 report json）
  const reporter = agent('reporter')
    .system(`Merge findings by root cause and evidence. Same actual defect forms one folder. Generate unified report.`)
    .use(mergeFindings, generateReport, confirmMerge)
    .recall('none')

  // ⑥ retester：复测（updateNode conclusion）
  const retester = agent('retester')
    .system(`Retest a confirmed vulnerability. Conclude: reproducible / fixed / unconfirmed. Call recordConclusion.`)
    .use(bash, http, reproduceVuln, recordConclusion)
    .recall('none')

  // ⑦ mainagent：人在环路
  const mainagent = agent('mainagent')
    .system(`Talk to operator. Answer questions, show progress, request decisions.`)
    .use(taskStatus, showGraph, requestDecision)
    .recall('far')

  // ── 闭环 ──
  // 图变更唤醒 planner：initial 跑第一轮，debounce 2 秒。agent 必带：重放没有 run 回调，只靠 agent.run(payload) 再驱动
  when(world, { debounce: 2000, initial: true, agent: planner, run: () => planner.run({ tick: Date.now() }) })

  // done → reporter 归并出报告
  when(done, { agent: reporter, run: async d => { if (d) await reporter.run({ findings: world.query({ node: 'finding' }) }) } })

  // 新资产 → enrich 补全（资产图变更）。when<GraphChange> 收窄载荷：addedNodes 是图变更新增节点数组（变更还有 removedNodes / addedEdges / removedEdges）
  when<GraphChange>(assets, { debounce: 5000, agent: enrich, run: change => enrich.run({ newAssetIds: (change.addedNodes ?? []).map(a => a.id) }) })

  // 8 worker 抢意图：take id（空队列阻塞等 push）→ END 哨兵收工；执行失败重试 2 次，全失败记过程
  const workers = spawn(8, async () => {
    for (;;) {
      const id = await frontier.take()
      if (id === 'END') return
      await repeat(() => worker.run({ intentId: id }), {
        times: 2,
        fallback: error => activity.append({ kind: 'error', intentId: id, error: String(error) }),
      })
    }
  }, { limit: 8 })

  await Promise.all(workers.map(w => w.promise))

  // 复测：retester 调 recordConclusion 直接写图
  if (context.input.retest) {
    for (const f of world.query({ node: 'finding' })) await retester.run({ findingId: f.id })
  }

  return { done: done.load(), report: report.load(), assets: assets.snapshot(), world: world.snapshot() }
})

// operator：事件驱动，不轮询。独立 flow、自带 mainagent——spec 是纯数据，同角色在哪都能重建；
// store 按 name+scope 解析，artex 和 operator 共享同一块黑板
export const operator = flow('operator', async () => {
  const inbox = store.queue('operator-inbox', { scope: 'session' })   // operator 的消息进这个队列（宿主收到用户输入时 push）
  const mainagent = agent('mainagent')
    .system(`Talk to operator. Answer questions, show progress, request decisions.`)
    .recall('far')
  when(inbox, { agent: mainagent, run: m => mainagent.run(m.text) })
})
```

**~190 行（artex + operator），0 处手写 glue。** 对比 ARTEX Go 原文数千行。双业务图是 store.graph 一等公民：
资产图（global，跨任务库存）+ 探索图（task，攻击状态），`subgraph`/`ready`/`query` 是 store 方法，不是 userland join。
探索图的 targets/discoveredOn 边指向资产图的资产 id——边是字符串 id，跨图直接指。

闭环：goals 种子资产图+探索图 → planner 盯探索图（资产图变更也唤醒 enrich）读态势派意图（结构进 graph，id 走 frontier queue）
→ 8 worker take id 读图执行写回 → 图变更唤醒 planner → 闭环直到 markGoalProven → done → reporter 归并出报告 → 可选复测。
全程事件驱动，operator 随时答问。

## 完整例子：ADAS

Meta Agent Search：meta agent 写候选 agent 蓝图（JSON）→ 两轮反思 → 验证集评估 → 错误修复最多 5 轮 → 归档 → archive 条件化下一轮。

```ts
import { agent, flow, store, repeat, blueprint } from '@kernel4632/agent-sdk'
import type { Answer } from '@kernel4632/agent-sdk'
import { z } from 'zod'

const Spec = z.json()

// 三个 agent 共用一份模型配置；readArchive / readFramework / readDomain 这类读源工具是 userland 实现（片段省略），
// 完整可运行版在 examples/adas.ts——它把 archive 直接放进 meta.run 的输入，不另设读源工具
const model = { model: 'claude-sonnet-4-5', baseURL: 'https://your-relay.example.com/v1', apiKey: 'sk-xxx', protocol: 'anthropic' as const }

const meta = agent('meta').model(model)
  .system(`Design a new agent as a blueprint spec. Read the archive. Propose something novel. Output complete blueprint JSON.`)
  .recall('none')

const reflect = agent('reflect').model(model)
  .system(`Reflect on novelty and correctness. Revise. Output blueprint JSON.`)
  .recall('none')

const repair = agent('repair').model(model)
  .system(`Fix the blueprint given the execution error. Output blueprint JSON.`)
  .recall('none')

export const adas = flow('adas', async context => {
  const input = context.input as { domain?: string; framework?: string; tasks?: string[]; iterations?: number }   // 边界收窄一次
  const archive = store.log('adas-archive', { schema: z.object({ blueprint: Spec, score: z.number() }), scope: 'global' })
  const evalResult = store.json('adas-eval', { scope: 'task', default: { ok: false, score: 0 } })

  const iterations = input.iterations ?? 1
  // repeat 的 times 是重试语义（第一次成功就返回），迭代轮数用普通 for——每轮都是完整的一轮设计-反思-评估
  for (let round = 0; round < iterations; round++) {
    evalResult.save({ ok: false, score: 0 })                           // 每轮重置：内层 until 读它决定退出
    // .run() 返回 Answer，meta/reflect/repair 输出 blueprint JSON 文本，flow body 解析
    let candidate = JSON.parse((await meta.run({ archive: archive.snapshot(), domain: input.domain, framework: input.framework })).text)
    for (let pass = 0; pass < 2; pass++) candidate = JSON.parse((await reflect.run(candidate)).text)

    // 评估 + 修复循环，最多 5 轮，until 读 store
    await repeat(async () => {
      try {
        const bp = blueprint.deserialize(JSON.stringify(candidate))
        const out = await bp.run(input.tasks)      // 蓝图是运行时值：反序列化直接执行
        // 重放的产出是最后一个 run 节点的 Answer；分数用它的步数（userland 自己定评分口径）
        const score = typeof out === 'object' && out !== null && 'steps' in out ? (out as Answer).steps : Number(out) || 0
        evalResult.save({ ok: true, score })
      } catch (e) {
        candidate = JSON.parse((await repair.run({ blueprint: candidate, error: String(e) })).text)
        evalResult.save({ ok: false, score: 0 })
      }
    }, { times: 5, until: () => evalResult.load().ok === true })       // 给了 default，load() 恒有值

    archive.append({ blueprint: candidate, score: evalResult.load().score })
  }

  return { best: archive.sample(1, { orderBy: 'score' })[0]?.value, archive: archive.snapshot() }
})
```

**~40 行。** 关键证明：`blueprint.deserialize(candidate).run(tasks)`——蓝图是运行时值，agent 设计 agent，闭环跑通。

## 产品实现

### opencode

终端编程 agent。Tab 切 primary agent，subagent 后台 async。

**SDK 给**：agent builder、permissions last-wins 引擎 + 通配符、spawn（async onEvent subagent）、`when('ConfigChange')` Tab 切、
ask（once/always/reject）、store.json sessions/approvals/model、`Agent.from` 重建、tool route（模型选 spawn 哪个）。

**userland 给**：approvals 持久化（store.json + ask options，always/reject-always 存 durable 规则）、scanner bash 拆子命令、policies org 级、MCP client → Tool[]、TUI。

```ts
const model = { model: 'claude-sonnet-4-5', baseURL: 'https://your-relay.example.com/v1', apiKey: 'sk-xxx', protocol: 'chat' }

export default flow('opencode', async context => {
  const input = context.input as { sessionId?: string; switchTo?: string; task?: string }   // 边界收窄一次：input 结构由宿主定
  const sessions = store.json('sessions', { scope: 'global', default: {} as Record<string, { history: unknown[] }> })
  const approvals = store.json('approvals', { scope: 'global', default: {} as Record<string, { decision: string }> })
  const currentModel = store.json('model', { scope: 'session', default: model })    // model 和 agent 分开存，Tab 切 agent 不碰模型

  // subagents：mode = spec（纯数据，能进 store 能被模型生成）
  const subagents: Record<string, AgentSpec> = {
    coder: {
      name: 'coder',
      description: '通用编码 agent：实现、调试、重构。',
      model: currentModel.load(),
      system: 'You are opencode.',
      use: [['edit', { fileRegex: '\\.(ts|tsx)$' }], 'read', 'command', mcpTools],
      permissions: {
        order: 'last-wins',
        rules: [
          { action: 'Bash', resource: 'git push *', effect: 'deny' },
          { action: 'Read', resource: '*.env', effect: 'ask' },
          { action: 'Bash', resource: 'git status *', effect: 'allow' },
        ],
      },
    },
    shell: { name: 'shell', description: 'Shell 专家：跑命令、接管道。', model: currentModel.load(), system: 'You are a shell specialist.', use: ['command'] },
  }

  // session（userland session manager）：resume / fork 都走 Agent.from + history + store.json sessions
  const manager = sessionManager(sessions, id => subagents[id] ?? subagents.coder)
  let instance = manager.open(input.sessionId ?? 'main')

  // Tab 切 primary agent：宿主发 ConfigChange（载荷 { name: 'agent', to }），重建带 history，model 不变
  const tab = when('ConfigChange', { matcher: 'agent', agent: instance, run: ({ to }: { to?: string }) => {
    if (!to) throw new Error('opencode: ConfigChange 缺 to（宿主发错载荷）')   // 缺 to 直接点名：静默兜底会让 session 悄悄切到 coder 键
    instance = Agent.from(subagents[to] ?? subagents.coder, { history: [...instance.history], id: `tab-${to}` })
    manager.save(to, instance)
  }})

  // 审批：先查 durable 记录（userland approvals），没有才问人；卡片和权限请求合成 PermissionRequest 一个事件。
  // 这个订阅只收探针：agent 过滤只认本 instance 的 emit；ask 卡片经 ask.answer 回答，不走这个订阅。
  type PermissionProbe = { tool: string; resources: string[] }
  const persist = approvalsFor(approvals)
  const permission = when('PermissionRequest', { agent: instance, run: async (probe: PermissionProbe) => {
    const saved = persist.find(probe.tool)
    if (saved?.decision === 'reject' || saved?.decision === 'reject-always') return { decision: 'deny', reason: 'approvals 记录：reject' }
    if (saved) return { decision: 'allow' }
    const { choice } = await ask(`允许 ${probe.tool} 运行？`, z.object({ choice: z.enum(['once', 'always', 'reject', 'reject-always']) }), {
      options: ['once', 'always', 'reject', 'reject-always'],
      default: { choice: 'once' as const },                             // 超时落 default（as const 保住字面量类型）
      timeout: 60_000,
    })
    if (choice === 'reject') return { decision: 'deny', reason: 'human rejected' }
    if (choice === 'reject-always') {                                    // 这次拒绝 + 记住：下次直接拒
      persist.set(probe.tool, { decision: choice })
      return { decision: 'deny', reason: 'human rejected (remembered)' }
    }
    if (choice === 'always') persist.set(probe.tool, { decision: choice })  // always → durable 记录：下次直接放行（userland 的事）
    return { decision: 'allow' }                                        // once / always 放行这一次；decision 枚举收 allow / deny / once / always / reject
  }})

  // route：模型选 spawn 哪个 subagent（spawn-select；普通对象，.use() 进 agent）
  const route = routeTool({ coder: () => instance, shell: () => Agent.from(subagents.shell) })
  instance.use(route)

  if (input.switchTo) await instance.emit('ConfigChange', { name: 'agent', to: input.switchTo })   // 演示 Tab 切
  const answer = await instance.run(input.task ?? 'fix the bug')
  manager.save(input.sessionId ?? 'main', instance)
  tab.cancel(); permission.cancel()                                     // 句柄收着，收尾统一取消，不留野订阅
  return { text: answer.text, agent: instance.name }
})
```

**完整可运行版（agent 过滤、缺 to 点名抛错、handles 数组 finally 收口、Tab 切后重订阅）在 examples/opencode.ts。**

### Roo Code

VSCode 扩展编程 agent。mode = 用户切换的助手 profile（Code / Architect / Ask / Debug / Orchestrator），切 mode 共享 history。

**SDK 给**：`.swap()` 切 mode 保留 history、`.use` groups + fileRegex → permissions rules、
`.system` 四段组合（prompt = roleDefinition + customInstructions，memory.project = AGENTS.md，
memory.rules = .roo/rules-{slug}/*.md）、description spec 字段（合并 whenToUse，orchestrator 选 mode 用）、
spawn sync（new_task boomerang）、ask timeout 60s、`when(file)` AGENTS.md 重载、blueprint source round-trip、`Agent.from`。

**userland 给**：sticky model（store.json keyed by mode slug）、checkpoint（edit 前 git commit + store.json，restore = git checkout）、
config.ts（custom_modes.yaml / .roomodes 加载合并 + groups→rules 翻译 + auto-approve settings 翻译）、MCP client、session manager、VSCode UI。

```ts
const model = { model: 'claude-sonnet-4-5', baseURL: 'https://your-relay.example.com/v1', apiKey: 'sk-xxx', protocol: 'chat' as const }

// mode = agent：spec 纯数据表；source 保留原始 frontmatter 原文（蓝图 round-trip 逐字不丢）
const modeSpecs: Record<string, AgentSpec> = {
  code: {
    name: 'code',
    system: { prompt: roleDefinition.code + '\n' + customInstructions.code, memory: { project: 'AGENTS.md', rules: '.roo/rules-code/*.md' } },   // 四段组合的两段
    use: ['read', ['edit', { fileRegex: '^(?!.*(test|spec))\\.(js|ts)$' }], 'command', 'mcp'],
    permissions: { rules: [{ action: 'Read', resource: '*.env', effect: 'ask' }] },   // action 全等工具名（read 组展开成员是 'Read'）
    recall: 'far',
    description: 'Everyday coding: edits, file ops, refactoring, debugging.',   // 合并自 whenToUse（description 是 spec 字段）
    source: '---\nslug: code\nrules: .roo/rules-code/*.md\n---\nEveryday coding mode.\n',
  },
  architect: { name: 'architect', system: 'role: system design', recall: 'far', description: 'High-level design and planning without edits.' },
}

export default flow('roo', async context => {
  const input = context.input as { messages?: string[]; workdir?: string; onEvent?: (e: unknown) => void }   // 边界收窄一次
  const workdir = input.workdir ?? process.cwd()
  const selectedMode = store.json('mode', { scope: 'session', default: 'code' })
  const inbox = store.queue('inbox', { scope: 'session' })
  const instance = Agent.from({ ...modeSpecs.code, model })        // 当前 mode 的 instance；切 mode = swap，history 共享

  // switch_mode：共享 history 换 spec（普通对象工具）
  const switchMode = {
    name: 'switch_mode',
    parameters: z.object({ mode: z.string(), reason: z.string() }),
    run: ({ mode }) => { instance.swap({ ...modeSpecs[mode] ?? modeSpecs.code, model }); selectedMode.save(mode); return `switched to ${mode}` },
  }
  // new_task：同步 boomerang，fresh context，等结果回来（spec 先 Agent.from 成 instance 再 run）
  const newTask = {
    name: 'new_task',
    parameters: z.object({ prompt: z.string(), mode: z.string() }),
    run: ({ prompt, mode }) => spawn(() => Agent.from({ ...modeSpecs[mode] ?? modeSpecs.code, model }).run(prompt), { sync: true, session: { history: [], agentType: mode } }),
  }
  instance.use(switchMode, newTask)

  // AGENTS.md 变更重载：swap 回当前 mode 的 spec（文件源 + debounce；路径拼 workdir）
  when(`${workdir}/AGENTS.md`, { debounce: 500, run: () => instance.swap({ ...modeSpecs[selectedMode.load()] ?? modeSpecs.code, model }) })

  // 消息循环：inbox take 阻塞（空队列等下一条），until 计数到就收
  const messages = input.messages ?? []
  for (const m of messages) inbox.push(m)
  let replies = 0
  const failures: string[] = []
  if (messages.length > 0) {
    await repeat(async () => {
      const message = await inbox.take()
      replies++                            // 消息消费掉就计数：模型出错也算（否则 until 永不真，下轮 take 永远阻塞）
      try {
        await instance.run(message, { onEvent: input.onEvent })
      } catch (error) {
        failures.push(String(error))       // 模型出错：记下，循环不死锁——repeat 没给 times 是无限重试，空队列 take 会永久阻塞
      }
      return replies
    }, { until: () => replies >= messages.length })   // 按消费计数就够：replies 在 take 后已计数，不需要 inbox.empty()
  }
  return { replies, failures, mode: selectedMode.load() }
})
```

**完整可运行版（先计数、catch 错误防死锁、finally 收口 when 句柄）在 examples/roo-code.ts。**

无步数上限概念：终止靠 mode 切换 + 手动循环。

### Claude Code

终端编程 agent 重版。tiered permissions + 30+ 事件 + session lifecycle + skills/plugins/MCP + managed settings。

**SDK 给**：permissions tiered 引擎 + defaultMode 6、`when`（30+ 事件 + matcher + decision：updatedInput / additionalContext）、
emit、`.system` memory 四段（CLAUDE.md + user + path-scoped rules + auto）、`.workingDir`、spawn isolation:worktree、
`Agent.from`（resume / fork）、blueprint source、ask options + comment。

**userland 给**：approvals per-tool-type scopes（.claude/settings.local.json）、policies（managed settings）、
scanner（Bash 分析器完整版）、symlink 解析、prompt 4 选项 UI + comment field、denyInsteadOfPrompting / disable modes、
tasks / teams / checkpoint 组装、OS 沙箱（bash 包 seatbelt/bubblewrap）、
session lifecycle（Agent.from + history + store.json sessions）、skills / plugins / MCP、.claudeignore 翻译、
slash commands、TUI / headless / IDE。

```ts
export const main = agent('claude-code')
  .model({ providerID: 'anthropic', model: 'claude-opus-4-5', variant: 'high' })
  .system({
    prompt: 'You are Claude Code.',
    memory: { project: 'CLAUDE.md', user: '~/.claude/CLAUDE.md', rules: '.claude/rules/*.md', auto: true },
  })
  .use(Bash, Read, Edit, Write, Glob, Grep, WebFetch, Task, Skill, /* ... */)
  .workingDir(process.cwd())
  .permissions({
    order: 'tiered',                          // deny→ask→allow，每 tier 第一个匹配赢
    rules: [
      { action: 'Bash', resource: 'git push *', effect: 'deny' },
      { action: 'Read', resource: '.env', effect: 'ask' },        // gitignore 语法
      { action: 'Bash', resource: 'git status *', effect: 'allow' },
    ],
    defaultMode: 'default',                   // 无规则匹配 fall through。plan mode = swap defaultMode:'plan'
  })

// PreToolUse：宿主驱动的事件——core 不发它，宿主在工具执行关口自己 emit（flow 里演示）。
// matcher 按 subject（tool 字段）过滤，decision control（updatedInput 重写工具输入）
when('PreToolUse', { matcher: 'Bash', run: async (e) => {
  // userland scanner 拆子命令逐条查规则，命中 rm 返回 deny
  return { effect: 'deny', reason: 'rm blocked by org policy' }
}})

// Task 工具：spawn-select，模型选 subagent（普通对象）
const Task = {
  name: 'Task',
  parameters: z.object({ prompt: z.string(), subagent_type: z.string().optional(), model: z.string().optional(), isolation: z.enum(['worktree']).optional() }),
  run: ({ prompt, subagent_type, model, isolation }) => spawn(() => Agent.from({
    ...main.spec,
    name: subagent_type ?? 'worker',
    model: { ...main.spec.model, ...(model ? { model } : {}) },      // 给了 model 就覆盖
  }).run(prompt), {
    session: { history: [], permissions: main.spec.permissions, agentType: subagent_type, isolation },
    onEvent: e => void main.emit('Notification', { text: `subagent ${e.type}` }),   // 子 agent 增量事件流回父
  }),
}

export default flow('claude-code', async context => {
  const input = context.input as { history?: unknown[]; sessionId?: string; messages?: string[]; onEvent?: (e: unknown) => void }   // 边界收窄一次
  const inbox = store.queue('inbox', { scope: 'session', schema: z.string() })
  const sessions = store.json('sessions', { scope: 'global', default: {} as Record<string, { history: number }> })

  // resume / fork：main 是模板，每个会话实例从它 Agent.from 重建（带 history）
  const session = Agent.from(main.spec, { history: input.history ?? [], id: input.sessionId })

  when('SessionStart', { agent: session, matcher: input.history ? 'resume' : 'startup', run: () => userland.onStartup() })

  const messages = input.messages ?? []
  for (const m of messages) inbox.push(m)
  let processed = 0
  await repeat(async () => {
    const message = await inbox.take()                          // 空队列阻塞等下一条（消息循环形状）
    processed++                                                 // 消费掉就计数：blocked 也算（否则 until 永不真，下轮 take 永远阻塞）
    const decision = await session.emit('UserPromptSubmit', { prompt: message })
    if (decision?.decision === 'blocked') return processed      // emit 可能没人订阅（undefined）；repeat 回调里 continue 非法，用 return
    const prompt = decision?.modified ?? message

    const pre = await session.emit('PreToolUse', { tool: 'Bash', command: prompt })   // 宿主驱动：工具执行关口由宿主 emit，上面的订阅接住
    if (pre?.effect === 'deny' || pre?.decision === 'deny' || pre?.decision === 'blocked') return processed   // 订阅拍板拒绝 / blocked：这轮不跑，计数照加（否则 until 永不真）
    await session.run(prompt, { onEvent: e => {
      if (e.type === 'text-delta') void session.emit('MessageDisplay', { text: e.text })
      input.onEvent?.(e)
    } })

    // Stop 不用手动 emit：agent.run() 正常收尾时 SDK 内部已经发了（双发会触发两次订阅）
    // auto-compact：userland 看 contextRatio，超了 emit PreCompact → compact → PostCompact
    return processed
  }, { until: n => n >= messages.length })

  await session.emit('SessionEnd', { reason: 'other' })
  sessions.save({ ...sessions.load(), [input.sessionId ?? 'default']: { history: session.history.length } })
})
```

## 16 架构覆盖

| 架构 | 核心结构 | 用到的原语 |
|---|---|---|
| 简单对话 | agent + 历史 | agent, recall |
| ReAct | agent + tools + 内部循环 | agent, use, permissions |
| Plan-and-Execute | planner + executor + replanner + todolist | flow, store.json, repeat, ask |
| ARTEX | 业务图（资产树+攻击链+意图依赖）+ planner/worker 闭环 + 归并 + 复测 | store.graph（5 节点类型 5 边类型）+ store.queue/log/json + 全动词 + permissions + 路由工具 |
| Voyager | curriculum + skill library + iterative prompting + self-verify | store.log({embedder}), repeat, for 静态展开 |
| ADAS | meta agent 设计 agent + archive + 反思 + 修复 | blueprint.deserialize().run(), store.log, repeat |
| Smallville | 25 agent + memory stream + reflection + hierarchical planning | store.log.search, store.json, spawn, when(cron), repeat |
| EvoAgent / DGM | 种群 + 变异/交叉/选择 + 自我修改 | Agent.from, store.log.sample, repeat |
| cyber-harness | inbox 队列 + router + session + subagent | store.queue, spawn, repeat, when(event) |
| 辩论 | A/B 交替 + judge | agent, repeat |
| 监督者-工人 | supervisor 分解 + worker 消费 + 聚合 | store.queue, spawn, repeat |
| 流水线 | A→B→C 顺序 | agent, flow |
| 扇出扇入 | A→(B1∥B2∥B3)→C | Promise.all / spawn |
| opencode | Tab 切 agent + subagent async | Agent.from, spawn, when, ask, permissions last-wins |
| Roo Code | mode profile + 共享 history + boomerang | .swap, use groups, spawn sync, blueprint source |
| Claude Code | tiered + 30+ 事件 + session lifecycle | permissions tiered, when, emit, spawn worktree, Agent.from |

## 前端可视化对接（契约，库不管编辑器）

库只吐 `blueprint.toGraph() → { nodes, edges, params }`。消费端是 agent 项目前端（Vue Flow 画布 + SSE 执行 trace epoch/seq/tail/deliver），不在本库。块编辑器编辑 blueprint 结构，源码 TS 是 authoring 格式，一个结构两个表示。

## 目录结构

按调用者使用的主体组织源码。调用者写的是 `agent`、`flow`、`store`、`when`、`spawn`、`repeat`、`ask`、`blueprint`，这些主体直接平铺在 `src/` 下，一眼能找到，不需要进入 `agent/`、`runtime/`、`governance/` 之类的内部层级。

共享类型集中在 `src/types.ts`；通用小工具只放 `src/utils/`。调用者只从包入口导入公共 API，不依赖内部文件路径。
权限不是单独的导出主体，它属于 `agent.permissions()`，引擎实现在 `src/permissions.ts`
（evaluate、匹配器、last-wins/tiered、BASE_POLICY），agent.ts 调用它接 tool-approve。

完整目录树（每个文件的用途）在 AGENTS.md「结构」一节，单一来源，不在这里重复。

## 实现顺序

1. **src/types.ts**：公共类型枢纽——八个公共主体共享的类型都从这里进口（纯公共契约直接定义在这，主体自己的类型定义在主体文件、由 types.ts 转出口）。
2. **src/utils/errors.ts**：先准备跨文件使用的基础错误（debounce 单一消费者是 when，内联在 when.ts）。
3. **src/store.ts**：实现 name+scope 解析、默认 memory 后端、json / queue / log / graph。
4. **src/agent.ts**：实现 builder、工具定义转换、Agent.from()、run()/swap()/emit()，接上 agent-core 和 permissions 引擎。
4.5. **src/permissions.ts + src/memory.ts + src/tools.ts**：从 agent.ts 单拆——规则判定、memory 四段拼装、.use() 转换各自是一套完整逻辑（见 AGENTS.md 消环契约）。
5. **src/spawn.ts + src/repeat.ts**：实现子任务、并发上限、取消、循环和重试。
6. **src/when.ts + src/ask.ts**：实现事件订阅和人在环路。
7. **src/flow.ts**：实现 flow()、FlowContext 和记录模式编译。
8. **src/blueprint.ts**：实现 run / serialize / deserialize / toGraph；依赖已经稳定的 AgentSpec、Store 声明和 Flow 节点。
9. **src/index.ts**：八个公共导出集中出口，调用者只使用 `import { ... } from '@kernel4632/agent-sdk'`（构建 rootDir 是 src，dist/index.js 就是它的编译产物，没有根转手文件）。
10. **tests/**：按公共主体逐个验证，permissions 单独覆盖。
11. **examples/**：chat → pipeline → parallel → artex → adas → voyager → smallville → evolve → opencode → roo-code → claude-code。`examples/userland/` 只做宿主组装示范，不进入 SDK 导出。

## 不做的事

- 不做可视化编辑器（agent 项目 frontend 的事，库只出 blueprint.toGraph()）
- 不做模型适配器（agent-core 已有 OpenAI/Anthropic/Gemini/chat/responses）
- 不做工具实现（工具是用户传的，库只管调度）
- 不做持久化后端（库只给 memory 默认 + 接口，其他是插件）
- 不做 Web 服务（agent 项目 backend 的事，库只管编排）
- 不做 SDK 级中途闸（步数/预算/沙箱全 userland）
- 不做结构化输出（路由靠工具）

库只干一件事：**把 agent 结构变成可序列化、可执行、可视化的 Blueprint。**

## 设计来源（参考链接）

实现细节看仓库，本 plan 只讲 @kernel4632/agent-sdk 自己的设计。

### 编排语言 / agent 运行时

- Toolang — https://github.com/openhat-ai/toolang
- Runlet — https://github.com/danielkov/runlet
- Barnum — https://github.com/barnum-circus/barnum
- Orchard — https://github.com/Artemis-Inc/Orchard

### TS 编排 / durable execution

- Mastra — https://mastra.ai
- LangGraph.js — https://github.com/langchain-ai/langgraphjs
- TanStack Workflow — https://github.com/TanStack/workflow
- DBOS — https://github.com/dbos-inc/dbos-transact-py
- Trigger.dev — https://github.com/triggerdotdev/trigger.dev

### 演化 / 自主 agent

- Voyager — https://github.com/MineDojo/Voyager
- ADAS — https://github.com/ShengranHu/ADAS
- Generative Agents（Smallville）— https://github.com/joonspk-research/generative_agents
- EvoAgent
- DGM（Darwin Gödel Machine）
- ARTEX
- cyber-harness

### 编程 agent 产品

- opencode — https://github.com/sst/opencode
- Roo Code — https://github.com/RooCodeInc/Roo-Code
- Claude Code — https://github.com/anthropics/claude-code
- agent-core — https://github.com/kernel4632/agent-core
- agent 项目（宿主基座，本地）
