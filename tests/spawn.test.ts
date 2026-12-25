/*
 spawn 测试：单根 / n 根、limit 有界并发、cancel（跑着的 + 排队的）、sync boomerang、
 onEvent 与 handle.events 事件流、child 上下文（emit / signal / session）透传。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, Cancelled, isCancelled } from '../src/index.js'
import { resetTestIsolation, sleep, waitFor } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

test('spawn 单根：promise 拿到结果，cancel 幂等不炸', async () => {
    const h = spawn(async () => 42)
    assert.equal(await h.promise, 42)
    h.cancel()                       // 已完成：幂等
    h.cancel()
})

test('spawn n 根：给 Handle 数组，各拿各的结果', async () => {
    const handles = spawn(3, async child => child.session?.agentType ?? 'plain')
    assert.equal(handles.length, 3)
    assert.deepEqual(await Promise.all(handles.map(h => h.promise)), ['plain', 'plain', 'plain'])
})

test('limit：有界并发，同时跑的不超过 limit，全员完成', async () => {
    let active = 0
    let maxActive = 0
    const handles = spawn(6, async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await sleep(30)
        active--
        return 'ok'
    }, { limit: 2 })
    const results = await Promise.all(handles.map(h => h.promise))
    assert.equal(maxActive, 2)                          // 峰值恰好卡在 limit
    assert.equal(results.length, 6)
    assert.ok(results.every(r => r === 'ok'))
})

test('cancel 跑着的根：promise 立即以 Cancelled 拒绝，signal 被 abort', async () => {
    let started = false
    let signalRef: AbortSignal | undefined
    const h = spawn(async child => {
        started = true
        signalRef = child.signal
        await new Promise<void>((resolve, reject) => {
            child.signal.addEventListener('abort', () => reject(child.signal.reason))
            setTimeout(resolve, 5000)
        })
        return 'late'
    })
    await waitFor(() => started)
    h.cancel()
    await assert.rejects(h.promise, error => isCancelled(error))
    assert.equal(signalRef!.aborted, true)              // 协作退出的信号也拉了
})

test('cancel 排队的根：limit 满时排队的取消后根本不跑', async () => {
    let firstEntered = false
    let releaseFirst!: () => void
    const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve })
    let runs = 0
    const handles = spawn(2, async () => {
        runs++
        if (runs === 1) { firstEntered = true; await holdFirst }
        return runs
    }, { limit: 1 })
    await waitFor(() => firstEntered)
    handles[1].cancel()                                  // 第二个还在排队
    await assert.rejects(handles[1].promise, error => isCancelled(error))
    releaseFirst()
    assert.equal(await handles[0].promise, 1)
    assert.equal(runs, 1)                                // 排队的被取消后没跑
})

test('sync boomerang：n 根直接回结果数组（按根顺序），单根直接回结果', async () => {
    const results = await spawn(3, async () => Math.random(), { sync: true })
    assert.equal(results.length, 3)
    const single = await spawn(async () => 'one', { sync: true })
    assert.equal(single, 'one')
})

test('spawn sync：结果按根顺序；任何一根失败整体 reject（cancel 是 Handle 级的，sync 形没有句柄）', async () => {
    let n = 0
    const results = await spawn(3, async () => ++n, { sync: true })
    assert.deepEqual(results, [1, 2, 3])                        // Promise.all 保序：结果按根的顺序
    let m = 0
    await assert.rejects(
        spawn(2, async () => { m++; if (m === 2) throw new Error('half-way'); return m }, { sync: true }),
        /half-way/,
    )
    // sync 形直接回 Promise，没有句柄可抓；cancel 的覆盖在非 sync 形的"cancel 跑着的根 / cancel 排队的根"测试里
})

test('sync n 根：等全部——自己取消的根占位 undefined，不拖垮整批', async () => {
    let n = 0
    const results = await spawn(2, async () => {
        n++
        if (n === 1) { await sleep(10); throw new Cancelled() }   // 第一根自己报取消
        await sleep(30)
        return 'second'
    }, { sync: true })
    assert.deepEqual(results, [undefined, 'second'])               // 取消占位，第二根的结果保住了
})

test('sync n 根：真失败照样整批拒绝', async () => {
    await assert.rejects(spawn(2, async () => { throw new Error('boom') }, { sync: true }), /boom/)
})

test('session 每根浅拷贝：n 根的顶层字段互不影响', async () => {
    const results = await spawn(3, async child => {
        const s = child.session as { tag?: number; history: unknown[] }
        s.tag = (s.tag ?? 0) + 1                                   // 共享对象会是 1,2,3；每根拷贝是 1,1,1
        return s.tag
    }, { sync: true, session: { history: [] } })
    assert.deepEqual(results, [1, 1, 1])
})

test('handle.events 正常完成后正常关闭：for await 会结束，不永挂', async () => {
    const h = spawn(async child => {
        child.emit({ type: 'text-delta', text: 'a' })
        return 7
    })
    assert.equal(await h.promise, 7)
    const seen: unknown[] = []
    for await (const e of h.events) seen.push(e)        // work 落定后流已关：循环正常结束
    assert.deepEqual(seen, [{ type: 'text-delta', text: 'a' }])
})

test('sync n 根：返回的 promise 挂 cancel()，取消整批（取消的根占位 undefined）', async () => {
    const p = spawn(3, async child => {
        await new Promise<void>((resolve, reject) => {
            child.signal.addEventListener('abort', () => reject(new Cancelled()))
            setTimeout(resolve, 5000)
        })
        return 'late'
    }, { sync: true })
    setTimeout(() => p.cancel(), 20)                    // sync 没有句柄：cancel 挂在返回的 promise 上
    assert.deepEqual(await p, [undefined, undefined, undefined])
})

test('onEvent：子任务 emit 的事件实时流回父；handle.events 也拿得到', async () => {
    const seen: unknown[] = []
    const h = spawn(child => {
        child.emit({ type: 'text-delta', text: 'a' })
        child.emit({ type: 'tool-call', name: 'x' })
        return 1
    }, { onEvent: e => { seen.push(e) } })
    assert.equal(await h.promise, 1)
    assert.deepEqual(seen, [{ type: 'text-delta', text: 'a' }, { type: 'tool-call', name: 'x' }])
    const iterator = h.events[Symbol.asyncIterator]()
    assert.deepEqual((await iterator.next()).value, { type: 'text-delta', text: 'a' })
    assert.deepEqual((await iterator.next()).value, { type: 'tool-call', name: 'x' })
    await iterator.return?.()
})

test('child 上下文：session 原样透传，spawn 不解释', async () => {
    const h = spawn(async child => child.session, {
        session: { history: [{ role: 'user' }], agentType: 'shell', isolation: 'worktree' },
    })
    const session = await h.promise
    assert.deepEqual(session, { history: [{ role: 'user' }], agentType: 'shell', isolation: 'worktree' })
})

test('n / limit：不是 ≥ 1 的整数（小数 / Infinity / NaN / 0）入口抛清晰错误，不裸炸', () => {
    assert.throws(() => spawn(2.5, async () => 1), /n 必须是 ≥ 1 的整数/)      // 小数：只跑 2 根 IR 却记 2.5
    assert.throws(() => spawn(Infinity, async () => 1), /n 必须是 ≥ 1 的整数/) // Array.from length 超限会裸 RangeError
    assert.throws(() => spawn(0, async () => 1), /n 必须是 ≥ 1 的整数/)
    assert.throws(() => spawn(NaN, async () => 1), /n 必须是 ≥ 1 的整数/)
    assert.throws(() => spawn(async () => 1, { limit: 2.5 }), /limit 必须是 ≥ 1 的整数/)
    assert.throws(() => spawn(async () => 1, { limit: Infinity }), /limit 必须是 ≥ 1 的整数/)
})

test('Cancelled 错误类：名字和实例判断都对', () => {
    const error = new Cancelled()
    assert.equal(error.name, 'Cancelled')
    assert.ok(isCancelled(error))
    assert.ok(!isCancelled(new Error('other')))
})
