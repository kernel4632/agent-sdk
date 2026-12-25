# agent-sdk

用 TypeScript 组合任意 agent 结构的编排库。一个 Blueprint 同时是运行时结构、块编辑器数据、可序列化 JSON。

和 agent-core 配对：agent-core 是底层引擎（单次模型调用 + send() 全循环），agent-sdk 是上层开发套件（组合多 agent 软件）。

## 安装

```bash
npm install agent-sdk @kernel4632/agent-core zod
```

要求 Node >= 20。peer 依赖：`@kernel4632/agent-core`（模型调用引擎）、`zod`（工具参数和 store schema）。

## 四层心智模型

| 层 | 是什么 | 导出 |
|---|---|---|
| 大脑 | 一个模型 + 一段 prompt + 一套工具 + 一套规则 | `agent` |
| 接线 | TS 里把 agent 接起来 | `flow` `spawn` `repeat` `when` `ask` |
| 记忆 | 跨 agent 共享的黑板 | `store` |
| 存档 | 接线的保存/加载/可视化 | `blueprint` |

一句话：**agent 是大脑，flow 是接线，store 是记忆，blueprint 是存档。**

## 快速上手

```ts
import { agent, flow, store, repeat, ask, blueprint } from 'agent-sdk'
import { z } from 'zod'

// 大脑：builder 写 spec（纯数据），instance 跑
const worker = agent('worker')
  .model({ model: 'claude-sonnet-4-5', baseURL: 'https://relay.example.com/v1', apiKey: 'sk-xxx', protocol: 'anthropic' })
  .system('Execute this intent. Write back every fact.')
  .use({
    name: 'search', description: '搜索',
    parameters: z.object({ q: z.string() }),
    run: async ({ q }) => ({ hits: [`hit: ${q}`] }),   // run 是普通 async 函数，工具执行环境用户自选
  })
  .recall('none')
  .permissions({ order: 'last-wins', rules: [{ action: '*', resource: '*.env', effect: 'ask' }] })

// 接线：body 是原生 async，跑一遍记成 Blueprint
const job = flow('job', async context => {
  const frontier = store.queue('frontier', { scope: 'task' })   // 记忆：任务 id 流
  const done = store.json('done', { scope: 'task', default: false })

  frontier.pushAll(['job-1', 'job-2', 'END'])                   // 派活，最后发 END 哨兵

  for (;;) {
    const id = await frontier.take()                            // take 空队列挂起等 push，永不返回 undefined
    if (id === 'END') break                                     // 哨兵：收工
    await repeat(() => worker.run({ intentId: id }), {
      times: 2,                                                  // 重试；permissions deny（NonRetryable）不再重试
      fallback: error => done.save(false),
    })
  }

  return done.load()
})

const result = await job.run({})          // 执行
const json = job.serialize()              // JSON IR：进 git / store / 喂模型
const restored = blueprint.deserialize(json)  // 反序列化，照样能跑
```

## 八个主体

| 名字 | 是什么 | 常用形状 |
|---|---|---|
| `agent(name)` | builder 写 spec，instance 跑 | `.model() .system() .use() .recall() .permissions() .workingDir()` → `.run(input, {onEvent?})` / `.swap(spec)` / `.emit(event)` / `.stop()` / `.evaluate(action, resources)` |
| `flow(name, body)` | TS 闭包编排，body 跑一遍记成 Blueprint | `body(context)` 里用四个动词；`.run(input)` / `.serialize()` / `.toGraph()` |
| `store` | 跨 agent 共享黑板，name+scope 跨 flow 解析 | `store.json / queue / log / graph(name, {scope, schema?, ...})` |
| `when(source, opts)` | 唯一订阅 API | 源：store 句柄 / 文件路径 / cron / 事件名；opts：`matcher?（仅事件源） agent? debounce? initial? run`。agent 所有源都记进 IR，重放靠 agent.run(payload) 驱动；事件源还按它过滤 emit |
| `spawn(fn, opts?)` | 独立根 | 单根给 `Handle`（promise + cancel + events），n 根给数组；`limit` 有界并发，`sync: true` boomerang |
| `repeat(fn, opts?)` | 循环 + 重试 | `until? times? fallback?`，退出三档见下 |
| `ask(prompt, schema, opts?)` | 人在环路 | `timeout? default? options? comment? event?`（卡片走哪个事件，默认 Elicitation）；人的回答走 `ask.answer(id, value)` |
| `blueprint` | 存档三合一 | `.run(ir, input)` / `.serialize(ir)` / `.deserialize(json)` / `.toGraph(ir)` |

store 四种各管一种访问模式：**json** 覆写快照（状态位）、**queue** 原子投递（任务流）、**log** append + 检索（过程流，可带 embedder）、**graph** 类型化节点 + 边 + 遍历（业务图：资产树、攻击链、依赖）。

### repeat 的退出三档

- **都不给**（无 `until` 无 `times`）：无限循环。消息循环靠 queue 的阻塞 `take()`——空队列挂起等 push，循环自然停不下来，收到一条干一条。
- **`until` 给条件**：条件真那轮返回；`times` 也给了就最多试 `times` 次。
- **`until` 一直不真、`times` 用完**（全程没出错）：返回最后一次成功的结果，不报错。
- 全失败（最后一轮仍出错）：给了 `fallback` 返回它的结果，没给把原错误抛出；`NonRetryable`（permissions deny 这类）跳过剩余重试直接原样抛。

### 无人值守时的 ask 默认行为

permissions 引擎碰到 `ask` 规则时的完整链路，**默认不会永久挂死**：

1. 先发探针（PermissionRequest 事件）：userland 的 durable 记录在 `when('PermissionRequest', ...)` 订阅里拍板；
2. 没人拍板 → ask 卡片经同一个 PermissionRequest 事件发出（载荷带 id，与探针判别），等人回答；
3. 等不到人 → `askTimeout`（默认 **60 秒**）后落 `askDefault`（默认 **`{ decision: 'reject' }`：没人看着 = 不开，拒绝并触发 PermissionDenied**）。

两个参数都在 `.permissions()` 里配：

```ts
agent('worker').permissions({
  rules: [{ action: 'Bash', resource: 'rm *', effect: 'ask' }],
  askTimeout: 30_000,                          // 超时缩短到 30 秒
  askDefault: { decision: 'once' },            // 无人值守也继续跑：放行这一次，下次再问
})
```

## 错误

| 错误 | 什么时候遇到 | 判断 |
|---|---|---|
| `NonRetryable` | permissions deny——重试也没用，repeat 见它停手 | `isNonRetryable(e)` |
| `Cancelled` | `handle.cancel()` 叫停了任务 | `isCancelled(e)` |
| `AskTimeoutError` | ask 超时且没给 default | `isAskTimeout(e)` |

catch 里用判断函数，别 instanceof 满文件飞。

## 持久化后端

store 默认 memory。换 sqlite / postgres 等持久化：实现 `StoreBackend`（整值读写）传给 `useBackend`。

```ts
import { useBackend } from 'agent-sdk'
useBackend({ load: key => db.read(key), save: (key, value) => db.write(key, value) })
```

## 完整例子

ARTEX（AI 自主渗透，双业务图 + planner/worker 闭环）和 ADAS（meta agent 设计 agent）的完整编排见 `plan.md`。

`examples/` 下有 11 个可跑示例：chat / pipeline / parallel / artex / adas / voyager / smallville / evolve / opencode / roo-code / claude-code
（一个示例对应一种架构；`userland/` 是宿主自己组装的示范）。统一对本地假模型服务真跑：

```bash
node --import ./scripts/ts-resolve.mjs scripts/run-examples.ts
```

命令会先 build 再逐个执行示例。接真实模型：设 SDK_BASE_URL / SDK_API_KEY / SDK_MODEL 后跑同一条命令。

## 设计文档

`plan.md`——四层模型、API 全表、permissions 引擎、16 架构覆盖、产品实现（opencode / Roo Code / Claude Code）。
