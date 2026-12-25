/*
  包入口契约测试：src/index.ts（唯一公共出口；构建 rootDir 是 src，dist/index.js 就是它的编译产物，
  没有根转手文件）的运行时导出恰好是 EXPECTED_EXPORTS 集合（八主体 + Agent + useBackend + qualify +
  DEFAULT_SCOPE + IR_VERSION + LIFECYCLE_EVENTS + 九个枚举 const + 六个错误工具），不多不少。
  跑法：npm test（node --test --import ./scripts/ts-resolve.mjs，直接吃 src）。
  隔离由代码担保：beforeEach 每个测试前跑 resetTestIsolation（清 bus 事件订阅——最后一个测试的
  flow body 里 when('Stop') 建的是真 bus 订阅，句柄丢了订阅还活着；不清的话往这文件加
  第二个测试就踩幽灵订阅，形状见 tests/helpers.ts 的 resetTestIsolation 注释）。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as sdk from '../src/index.js'
import { EXPECTED_EXPORTS } from '../scripts/expected-exports.js'   // 从 src/index.ts 源码解析的导出集合（scripts/build.ts 自检用同一份）
import { resetTestIsolation } from './helpers.js'

// 和所有测试文件一致：每个测试前换全新空后端 + 清 states 注册表 + 清 bus 订阅 + 清 ask 待答表
beforeEach(resetTestIsolation)

// 导出集合覆盖：八主体 + Agent + useBackend + qualify + DEFAULT_SCOPE + IR_VERSION + LIFECYCLE_EVENTS + 九个枚举 const + 六个错误工具
// 两边都 .sort() 再比（和 scripts/build.ts 的 dist 自检同一契约）：「排好序」由代码担保，不靠手写字面量的记忆。
test(`src/index.ts：运行时导出集合与 EXPECTED_EXPORTS 一致（${EXPECTED_EXPORTS.length} 项）`, () => {
    assert.deepEqual(Object.keys(sdk).sort(), [...EXPECTED_EXPORTS].sort())
})

test('八个主体各有该有的形状', () => {
    assert.equal(typeof sdk.agent, 'function')       // agent(name) builder 入口
    assert.equal(typeof sdk.flow, 'function')        // flow(name, body)
    assert.equal(typeof sdk.store, 'object')         // store.json / queue / log / graph 四工厂
    assert.equal(typeof sdk.when, 'function')        // when(source, opts)
    assert.equal(typeof sdk.spawn, 'function')       // spawn(task | n, task, opts)
    assert.equal(typeof sdk.repeat, 'function')      // repeat(task, opts)
    assert.equal(typeof sdk.ask, 'function')         // ask(prompt, schema, opts)
    assert.equal(typeof sdk.blueprint, 'object')     // blueprint.deserialize / run / serialize / toGraph
})

test('挂载点齐全：ask.answer、blueprint 四件、Agent.from、store 四工厂、错误工具', () => {
    assert.equal(typeof sdk.ask.answer, 'function')                       // 人的回答入口挂在 ask 上
    for (const method of ['run', 'serialize', 'toGraph', 'deserialize']) {
        assert.equal(typeof (sdk.blueprint as Record<string, unknown>)[method], 'function')
    }
    assert.equal(typeof sdk.Agent.from, 'function')                       // 从 JSON spec 重建实例
    assert.equal(typeof sdk.useBackend, 'function')                       // 换持久化后端
    assert.equal(sdk.DEFAULT_SCOPE, 'session')                            // 默认 scope const（手写 IR 的调用方也用）
    for (const kind of ['json', 'queue', 'log', 'graph']) {
        assert.equal(typeof (sdk.store as unknown as Record<string, unknown>)[kind], 'function')
    }
    assert.equal(typeof sdk.NonRetryable, 'function')
    assert.equal(typeof sdk.Cancelled, 'function')
    assert.equal(typeof sdk.isNonRetryable, 'function')
    assert.equal(typeof sdk.isCancelled, 'function')
    assert.equal(typeof sdk.isAskTimeout, 'function')                      // ask 超时判断（第六件错误工具）
    assert.equal(typeof sdk.AskTimeoutError, 'function')
})

test('IR JSON 无 apiKey 明文：agent spec.model、json store default、run input 都被剥', async () => {
    const f = sdk.flow('t-secrets', async () => {
        // default 带 key 直接进 store 节点：trackStore 的 stripApiKey 剥
        sdk.store.json('t-secrets-cfg', { scope: 'task', default: { model: 'm', apiKey: 'sk-store-plain' } })
        const worker = sdk.agent('w').model({ model: 'm', baseURL: 'http://relay', apiKey: 'sk-agent-plain' })
        sdk.when('Stop', { agent: worker, run: () => {} })   // when 引用 agent → recordAgent 把 spec 序列化进 IR
        // runner 不给 .model()：run 在 #ensure 就失败，零网络依赖；recordRun 发生在 #ensure 之前，
        // 失败 run 的 input 照进 IR——recordRun 的 stripApiKey 剥 input 里的 key（和 spec / default 同纪律）。
        const runner = sdk.agent('w-run')
        await runner.run({ prompt: 'go', apiKey: 'sk-run-plain', nested: { apiKey: 'sk-run-nested' } }).catch(() => {})
    })
    await f.run({})
    const json = f.serialize()
    assert.ok(!json.includes('sk-store-plain'), 'store default 的 apiKey 应被剥（store.ts trackStore）')
    assert.ok(!json.includes('sk-agent-plain'), 'agent spec.model 的 apiKey 应被剥（blueprint.ts serializeSpec）')
    assert.ok(!json.includes('sk-run-plain'), 'run input 的 apiKey 应被剥（flow.ts recordRun）')
    assert.ok(!json.includes('sk-run-nested'), 'run input 嵌套的 apiKey 也应被剥（stripApiKey 递归）')
})
