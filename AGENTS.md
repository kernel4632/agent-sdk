# agent-sdk 项目规则

## 结构

```
index.ts                包入口，只 re-export src/index.ts
package.json            版本、依赖、dist 出口（main/types/exports 指 dist）
tsconfig.json           开发检查（types:["node"] 必须显式列，TS7 起不自动收录 @types）
tsconfig.build.json     构建配置，产出 dist/（js + d.ts）
README.md               面向调用者
plan.md                 设计文档：四层模型、API 全表、完整例子
src/
  index.ts              唯一公共出口：八主体 + Agent + useBackend + qualify + DEFAULT_SCOPE + IR_VERSION + 错误工具 + LIFECYCLE_EVENTS + 八个枚举 const
                        （运行时导出集合，单一登记处是 EXPECTED_EXPORTS）+ export type * from types
  types.ts              公共类型枢纽：调用方和主体都从这里进口类型。说实话——它不是物理定义地：
                        主体自己的类型定义在主体文件（IR 在 blueprint.ts、SpawnOpts 在 spawn.ts、
                        StoreBackend 在 store.ts、StoreLike 在 when.ts、FlowContext 在 flow.ts、
                        Recorder 在 utils/recording.ts），types.ts 转出口 + 定义纯公共契约
                        （AgentSpec / 四种 store / 权限 / LIFECYCLE_EVENTS const，事件名类型从它推导）；
                        types.ts 自己零值导入，是导入图的根
  agent.ts              agent() builder、Agent 类（静态 from）、run/swap/stop/emit、zod → agent-core Tool 转换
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
    match.ts            通配符 / regex / subject 匹配（when 事件 matcher、agent 资源匹配、permissions fileRegex 转写共用）
    plain-object.ts     isPlainObject 普通对象判断（permissions 组选项形和 agent 挖资源串共用）
    event-stream.ts     eventStream：队列 + 异步迭代器，Handle.events 的实现
    json-schema.ts      jsonSchemaOf：zod → draft-7 JSON Schema 单一来源；转不动返回 undefined，兜底由调用方定
tests/
  helpers.ts            测试夹具：script() 假模型、mockServer() 本地 HTTP 假服务、waitFor / tempDir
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
  expected-exports.ts   公共出口验收契约：运行时导出的单一登记处（tests/index.test 和 build 自检都 import）
  check-imports.ts      导入方向检查：utils 叶子、types.ts 是根、值导入环、examples 不深链 src
  run-examples.ts       examples 全量真跑：本地假模型服务分派回复，11 个示例逐个执行
  ts-resolve.mjs        node 直跑 .ts 的加载器：.js 说明符改指 .ts（其余 TS 语法 Node 剥离器原生认）
examples/
  chat.ts pipeline.ts parallel.ts artex.ts adas.ts voyager.ts smallville.ts evolve.ts opencode.ts roo-code.ts claude-code.ts model.ts
  model.ts              示例共用的模型配置（SDK_MODEL / SDK_BASE_URL / SDK_API_KEY / SDK_ASK_TIMEOUT 四个 env；run-examples 指本地假服务）
  userland/             宿主项目自己组装的示范，不属于 SDK 公共 API（approvals / scanner / tasks / teams / checkpoint / os-sandbox / session / route / tool）
```

八个主体平铺在 src/，按调用者看到的名字命名，不建内部层级。共享类型只进 types.ts，通用小工具只进 utils/。
这棵树是目录树的单一来源；设计侧的目录说明（为什么平铺、permissions 的归属）见 plan.md「目录结构」一节。

## 导入方向与消环契约

- `utils/` 是叶子：谁都能 import，谁也不 import 主体。
- 蓝图记录的单一通道是 `utils/recording.ts`：flow.ts 顶层 installRecorder 装 ALS 实现
  （recordNode / forkRecording / recordAgent / recordRun）。
- 组合子（store / when / spawn / repeat / ask）从 utils/recording 拿记录函数，**不直接 import flow.js**——
  flow.ts 导入 blueprint / store / agent，直接互导成环，入口加载顺序一变绑定就可能没初始化。
- permissions.ts 单一消费者：只被 agent.ts 用（tool-approve 拦截点）。因 agent.ts 已经太大才单拆——
  合并回去 agent.ts 会继续膨胀，且规则匹配（通配符 / gitignore / regex / last-wins / tiered）自己就是一套完整逻辑。
- 现状：全部组合子经 utils/recording，src 当前零值导入环。
- 类型只从 types.ts 进：主体文件 `import type ... from './types.js'`；types.ts 从主体文件转出口已落地的类型（IR、SpawnOpts、StoreBackend 等），调用方只认 `agent-sdk` 一个进口。

## 公共出口契约

`src/index.ts` 运行时导出集合，单一登记处是 `scripts/expected-exports.ts` 的 `EXPECTED_EXPORTS`：

- 八个主体：agent / flow / store / when / spawn / repeat / ask / blueprint
- `Agent` 类 + `useBackend` + `qualify`（基名@scope 拼接，IR / 重放 / 测试同一拼法）+ `DEFAULT_SCOPE`（不传 scope 时的默认，'session'）+ `IR_VERSION`（IR 版本号的单一 const）+ `LIFECYCLE_EVENTS`（事件名全集的运行时 const）
- 八个枚举 const（types.ts 单一来源，对应类型由它们推导）：MODEL_PROTOCOLS / RECALL_MODES / PERMISSION_EFFECTS / PERMISSION_ORDERS / PERMISSION_MODES / ASK_DECISIONS / ASK_EVENTS / SCOPES
- 错误工具六件：NonRetryable / Cancelled / isNonRetryable / isCancelled / isAskTimeout / AskTimeoutError
- 全部类型走 `export type *`（types.ts）

ask 的回答入口挂在 `ask.answer` 上，不加顶层导出。新公共导出先进 types.ts（类型）再进 index.ts（值），
并同步 scripts/expected-exports.ts——tests/index.test.ts 和 scripts/build.ts 自检都 import 这一份。

## 验证命令

改完代码必须跑，都通过才算完成：

```bash
npm run typecheck    # tsc --noEmit（TS7 原生编译器），覆盖 src / tests / examples / scripts
npm test             # node --test --import ./scripts/ts-resolve.mjs：node 自动发现 *.test.ts（当前 tests/ 下 11 个），加载器负责 .js 说明符
npm run build        # node scripts/build.ts：tsc -p tsconfig.build.json 产出 dist/（js + d.ts + map），再对产物自检（导出集合 + 一条真 flow）
node scripts/check-imports.ts   # 导入方向检查；动了 import、加了文件、改了模块边界时跑
node --import ./scripts/ts-resolve.mjs scripts/run-examples.ts   # examples 全量真跑（本地假模型）；动了 examples 或主体行为时跑
```

Node 26 本机直接跑 TS（type stripping）；消费方吃 dist，Node >= 20。
测试为什么带 `--import ./scripts/ts-resolve.mjs`：src / tests 按 NodeNext 习惯写 `./x.js` 导入（实际文件是 x.ts），
node 不会自动改写；这个加载器把指向不存在 .js 的导入改指同名 .ts。其余 TS 语法（as / satisfies / 参数属性等）
本来就是 Node 自带剥离器认的，不改写源码。
tests 直接 import src，不用先 build。scripts 下的 .ts 用显式 `.ts` 说明符互导，node 原生跑（build.ts 即如此）。

## 依赖

- 运行时：`chokidar`（文件源）、`croner`（cron 源）。spawn 的有界并发是手写 semaphore，不引 p-limit。
- peer：`@kernel4632/agent-core`（下界 = dev 实测版本，两边保持一致）、`zod ^4`。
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
