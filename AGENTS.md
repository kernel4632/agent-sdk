# @kernel4632/agent-sdk 项目规则

## 结构

```
package.json            版本、依赖、dist 出口（main/types/exports 指 dist/index.js = src/index.ts 的编译产物）
tsconfig.json           开发检查（types:["node"] 必须显式列，TS7 起不自动收录 @types）
tsconfig.build.json     构建配置，产出 dist/（js + d.ts）
README.md               面向调用者
plan.md                 设计文档：四层模型、API 全表、完整例子
src/
  index.ts              唯一公共出口：八主体 + Agent + useBackend + clearStates + qualify + DEFAULT_SCOPE + IR_VERSION + 错误工具 + integerAtLeast + LIFECYCLE_EVENTS + 九个枚举 const
                        （运行时导出集合，单一来源就是本文件，EXPECTED_EXPORTS 从它解析）+ export type * from types
  types.ts              公共类型枢纽：调用方和主体都从这里进口类型。说实话——它不是物理定义地：
                        主体自己的类型定义在主体文件（IR 在 blueprint.ts、SpawnOpts 在 spawn.ts、
                        StoreBackend 在 store.ts、StoreLike 在 when.ts、FlowContext 在 flow.ts、
                        Recorder 在 utils/recording.ts），types.ts 转出口 + 定义纯公共契约
                        （AgentSpec / 四种 store / 权限 / LIFECYCLE_EVENTS const，事件名类型从它推导）；
                        types.ts 自己零值导入，是导入图的根
  agent.ts              agent() builder、Agent 类（静态 from）、run/swap/stop/emit、buildConfig / toCoreInput
  memory.ts             system 的 memory 四段拼装（project / user / rules / auto）：读文件拼在 prompt 后，缺文件不报错（从 agent.ts 拆出，只被它消费）
  tools.ts              .use() 条目 → agent-core Tool 转换（buildTools / toCoreTool / placeholderTool，从 agent.ts 拆出，只被它消费）
  permissions.ts        permissions 引擎：evaluate、规则匹配（通配符/gitignore/regex）、last-wins/tiered、组展开、bare deny 移除、BASE_POLICY
  flow.ts               flow()、记录模式（ALS 记录会话）、store/agent 包装、installRecorder 装记录实现
  store.ts              store 四工厂（公共导出名 store 不动）；name+scope 注册表跨 flow 共享；memory 默认后端 + useBackend 插件
  when.ts               when()：store / 文件 / cron / 事件四种源；bus 生命周期事件总线
  spawn.ts              spawn()：手写 semaphore 有界并发（不用 p-limit）、cancel、sync boomerang
  repeat.ts             repeat()：until / times / fallback；NonRetryable 原样抛出不走 fallback
  ask.ts                ask()：pending 表、Elicitation 卡片、timeout / default；ask.answer 是人的回答入口
  blueprint.ts          Blueprint run / serialize / deserialize / toGraph；IR 类型定义在这里；重放引擎
  utils/
    errors.ts           NonRetryable / Cancelled + isNonRetryable / isCancelled / isAskTimeout（都从包入口导出）
    recording.ts        记录注册表：Recorder 接口 + installRecorder；flow.ts 装实现，组合子读
    match.ts            通配符 / regex / subject 匹配（when 事件 matcher、permissions 资源匹配 / fileRegex 转写、tools 与 memory 通配过滤共用）
    plain-object.ts     isPlainObject 普通对象判断（permissions 组选项形、agent 挖资源串、api-key 下钻共用）
    event-stream.ts     eventStream：队列 + 异步迭代器，Handle.events 的实现
    json-schema.ts      jsonSchemaOf：zod → draft-7 JSON Schema 单一来源；转不动返回 undefined，兜底由调用方定；
                        toolSchemaOf：工具 parameters 三步策略（zod → 现成 JSON Schema → 抛）也在这里（tools.ts / blueprint.ts 消费）
    api-key.ts          stripApiKey：递归剥所有 apiKey 键（store json default / ask default / serializeSpec 进 IR 前共用一份）
    integer-at-least.ts 整数边界校验（min 参数默认 1；spawn 的 n/limit、repeat 的 times、store 的 topK/n 共用一份；从包根导出 integerAtLeast，examples 的入参检查也用它）
    sentinel.ts        哨兵对象 noUse：spec.use 没给时当 WeakMap 键（tools.ts 与 permissions.ts 两处缓存共用一份）
tests/
  helpers.ts            测试夹具：script() 假模型、mockServer() 本地 HTTP 假服务、waitFor / tempDir、echo / bash 假工具、
                        resetTestIsolation 测试隔离入口（每个测试文件 beforeEach 调：换后端 + 清 states / bus 订阅 / ask 待答 / memory 缓存），
                        另有 modelOf / serverModel / lastAnswer / systemOf / toolNames / sleep / streamOf / chunksOf 等断言工具（全量见文件头）
  index.test.ts         包入口契约：运行时导出集合（对 EXPECTED_EXPORTS）、挂载点（ask.answer / blueprint 四件 / Agent.from ...）
  loader.test.ts        ts-resolve 加载器：.js 说明符改指 .ts（派生类字段由 Node 剥离器原生认）
  derived-fixture.ts    loader.test 的夹具（不是 *.test.ts，node --test 不单独跑）
  agent.test.ts         builder / run / swap / stop / emit / memory 组装
  permissions.test.ts   last-wins / tiered + 匹配器 + bare deny + 多资源合并
  store.test.ts         json / queue / log / graph + scope + onChange + useBackend
  when.test.ts          store / 文件 / cron / 事件四种源 + matcher + decision
  spawn.test.ts         独立根 / limit / cancel / sync boomerang
  repeat.test.ts        until / times / fallback / NonRetryable
  ask.test.ts           pending / timeout / default / ask.answer
  flow.test.ts          记录模式：store / agent / run / op 节点进 IR
  blueprint.test.ts     serialize / deserialize / 重放 / toGraph / cancelSubscriptions
scripts/
  build.ts              npm run build：tsc 产出 dist + 产物自检（导出集合 + 一条真 flow 对本地假模型）
  fake-model.ts         假模型服务共用夹具：OpenAI chat 协议 SSE 回复体生成（build / run-examples / tests helpers 共用）
  listen.ts             本地假服务共用 listen：listen(0) 包成 promise 回端口号，EACCES / EADDRINUSE reject 带原因不静默挂死（build / run-examples / tests helpers 共用）
  expected-exports.ts   公共出口验收契约：从 src/index.ts 源码解析运行时导出名（tests/index.test 和 build 自检都 import）
  check-imports.ts      导入方向检查：utils 叶子、types.ts 是根、值导入环、主体类型导入只认 types.ts、examples 不深链 src、op 记录点核对（OP_DEFS 每个键必须在 store.ts 源码出现 op: '<键>'）
  run-examples.ts       examples 全量真跑：本地假模型服务分派回复，11 个示例逐个执行
  ts-resolve.mjs        node 直跑 .ts 的加载器：.js 说明符改指 .ts（其余 TS 语法 Node 剥离器原生认）
examples/
  chat.ts pipeline.ts parallel.ts artex.ts adas.ts voyager.ts smallville.ts evolve.ts opencode.ts roo-code.ts claude-code.ts model.ts
  model.ts              示例共用的模型配置 + ask 超时（SDK_MODEL / SDK_BASE_URL / SDK_API_KEY / SDK_ASK_TIMEOUT 四个 env；run-examples 指本地假服务）
  userland/             宿主项目自己组装的示范，不属于 SDK 公共 API（approvals / scanner / tasks / teams / checkpoint / os-sandbox / session / route / tool）
  mcp/                  MCP 临时服务示范：base-tool/ 放 12 个基础工具（bash / date / read / write / edit / mkdir / rm / cp / ls / glob / grep / fetch），
                        server.ts 是 stdio JSON-RPC 服务（zod parameters 上线转 draft-7，调用时 zod 校验），
                        client.ts spawn 服务 + 握手 + tools/list，转成 ToolDefinition[]（parameters 是现成 JSON Schema，直接收）；artex 的 worker / enrich 已接入
```

八个主体平铺在 src/，按调用者看到的名字命名，不建内部层级。共享类型只进 types.ts，通用小工具只进 utils/。
这棵树是目录树的单一来源；设计侧的目录说明（为什么平铺、permissions 的归属）见 plan.md「目录结构」一节。

## 导入方向与消环契约

- `utils/` 是叶子：谁都能 import，谁也不 import 主体。
- 蓝图记录的单一通道是 `utils/recording.ts`：flow.ts 顶层 installRecorder 装 ALS 实现
  （recordNode / forkRecording / recordAgent / recordRun）。
- 组合子（store / when / spawn / repeat / ask）从 utils/recording 拿记录函数，**不直接 import flow.js**——
  flow.ts 导入 blueprint / store / agent，直接互导成环，入口加载顺序一变绑定就可能没初始化。
- permissions.ts 两个消费者：agent.ts（tool-approve 接线）和 tools.ts（组展开 groupMembers/groupNames）。因 agent.ts 已经太大才单拆——
  合并回去 agent.ts 会继续膨胀，且规则匹配（通配符 / gitignore / regex / last-wins / tiered）自己就是一套完整逻辑。
- memory.ts / tools.ts 同理从 agent.ts 单拆（都只被 agent.ts 消费）：memory 四段拼装和 .use() → core Tool 转换
  各自是一套完整逻辑，合并回去 agent.ts 会继续膨胀。
- 现状：全部组合子经 utils/recording，src 当前零值导入环。
- 类型只从 types.ts 进：主体文件 `import type ... from './types.js'`（check-imports 规则 5 查这条）；types.ts 从主体文件转出口已落地的类型（IR、SpawnOpts、StoreBackend 等），调用方只认 `agent-sdk` 一个进口。

## 公共出口契约

`src/index.ts` 运行时导出集合，单一来源就是 index.ts 本身（`scripts/expected-exports.ts` 从它的源码解析出 `EXPECTED_EXPORTS`）：

- 八个主体：agent / flow / store / when / spawn / repeat / ask / blueprint
- `Agent` 类 + `useBackend` + `clearStates`（清空 states 注册表和内置 memory 后端，测试隔离入口）+ `qualify`（基名@scope 拼接，IR / 重放 / 测试同一拼法）+ `DEFAULT_SCOPE`（不传 scope 时的默认，'session'）+ `IR_VERSION`（IR 版本号的单一 const）+ `LIFECYCLE_EVENTS`（事件名全集的运行时 const）
- 九个枚举 const（types.ts 单一来源，对应类型由它们推导）：MODEL_PROTOCOLS / RECALL_MODES / PERMISSION_EFFECTS / PERMISSION_ORDERS / PERMISSION_MODES / ASK_DECISIONS / ASK_EVENTS / SCOPES / METRICS
- 错误工具六件：NonRetryable / Cancelled / isNonRetryable / isCancelled / isAskTimeout / AskTimeoutError
- `integerAtLeast`（utils/integer-at-least.ts）：整数边界校验，spawn / repeat / store 和 examples 的入参检查共用一份
- 全部类型走 `export type *`（types.ts）

ask 的回答入口挂在 `ask.answer` 上，不加顶层导出。新公共导出先进 types.ts（类型）再进 index.ts（值）即可——
expected-exports 从 index.ts 源码解析，不用同步第三处；tests/index.test.ts 和 scripts/build.ts 自检都 import 这一份。

## 验证命令

改完代码必须跑，都通过才算完成：

```bash
npm run typecheck    # tsc --noEmit（TS7 原生编译器），覆盖 src / tests / examples / scripts
npm test             # node --test --import ./scripts/ts-resolve.mjs：node 自动发现 *.test.ts（当前 tests/ 下 11 个），加载器负责 .js 说明符
npm run build        # node scripts/build.ts：tsc -p tsconfig.build.json 产出 dist/（js + d.ts + map），再对产物自检（导出集合 + 一条真 flow）
node scripts/check-imports.ts   # 导入方向检查；动了 import、加了文件、改了模块边界时跑
node --import ./scripts/ts-resolve.mjs scripts/run-examples.ts   # examples 全量真跑（本地假模型）；动了 examples 或主体行为时跑
```

测试隔离由代码担保：每个测试文件顶部 beforeEach 都在每个测试前跑
resetTestIsolation（tests/helpers.ts）——装全新空后端、调 clearStates()（store.ts 导出）清空 states 注册表、清 bus 事件订阅（when.ts）、
清 ask 待答表（ask.ts 的 clearPending）、清 memory 内容缓存（memory.ts 的 clearCaches），不再靠唯一 key 名。
已创建的句柄还拿着旧状态——先清再建句柄（各测试的句柄都在测试体内建）。

Node 26 本机直接跑 TS（type stripping）；消费方吃 dist，Node >= 20。
测试为什么带 `--import ./scripts/ts-resolve.mjs`：src / tests 按 NodeNext 习惯写 `./x.js` 导入（实际文件是 x.ts），
node 不会自动改写；这个加载器把指向不存在 .js 的导入改指同名 .ts。其余 TS 语法（as / satisfies / 参数属性等）
本来就是 Node 自带剥离器认的，不改写源码。
tests 直接 import src，不用先 build。scripts 下的 .ts 用显式 `.ts` 说明符互导，node 原生跑（build.ts 即如此）。

## 依赖

- 运行时：`chokidar`（文件源）、`croner`（cron 源）。spawn 的有界并发是手写 semaphore，不引 p-limit。
- peer：`@kernel4632/agent-core`（caret 范围，和 devDependencies 的范围保持一致——不是锁下界，1.17+ 也放行）、`zod ^4`。
- dev：`typescript`（当前 7.x，tsconfig 必须显式 `types:["node"]`）、`@types/node`。
- 选依赖标准：当前维护、轻量、TypeScript 原生。

## 写代码的规矩（HOP 摘要）

- 每个文件头：这个文件管什么 + 可复制的调用示例。
- 注释讲业务：一行代码右边一条短注释；真有取舍才写"为什么"。
- 信任内部数据：检查只在系统边界（用户输入、zod schema、外部返回）做一次。
- 修问题做减法：先找原因改结构，不在出错处加判断盖住。
- 改到哪里整理到哪里；对外形状（公共导出、IR 字段、store key）改动先说清影响谁。

## 版本与发布

版本号只在 package.json 一处。加能力升第二位，修问题升第三位；推送前必须先改版本号（1.x 之前不保留兼容，破坏性改动按 minor 升）。
