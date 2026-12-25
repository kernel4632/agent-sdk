/*
 包入口契约测试：src/index.ts（唯一公共出口）和根 index.ts 的运行时导出
 恰好是 EXPECTED_EXPORTS 集合（八主体 + Agent + useBackend + qualify + DEFAULT_SCOPE + 六个错误工具 + LIFECYCLE_EVENTS），不多不少。
 跑法：npm test（node --test --import ./scripts/ts-resolve.mjs，直接吃 src）。
*/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as sdk from '../src/index.js'
import * as root from '../index.js'
import { EXPECTED_EXPORTS } from '../scripts/expected-exports.js'   // 验收契约单一登记处（scripts/build.ts 自检用同一份）

test('src/index.ts：运行时导出集合与 EXPECTED_EXPORTS 一致（八主体 + Agent + useBackend + qualify + DEFAULT_SCOPE + 错误工具 + LIFECYCLE_EVENTS）', () => {
    assert.deepEqual(Object.keys(sdk).sort(), EXPECTED_EXPORTS)
})

test('根 index.ts：只转手 src/index.ts，导出集合一致', () => {
    assert.deepEqual(Object.keys(root).sort(), EXPECTED_EXPORTS)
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
