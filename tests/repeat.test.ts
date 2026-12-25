/*
 repeat 测试：until 条件循环、times 重试契约、fallback 兜底、NonRetryable 直抛、
 until 不真且次数用完、无限消息循环（阻塞 take）。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { repeat, store, when, agent, NonRetryable, isNonRetryable } from '../src/index.js'
import { resetTestIsolation, waitFor, script, modelOf, bash } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

test('until：循环到条件真，返回那轮的结果，task 拿到尝试次数', async () => {
    const attempts: number[] = []
    const result = await repeat(async attempt => { attempts.push(attempt); return attempt }, { until: n => n >= 3 })
    assert.equal(result, 3)
    assert.deepEqual(attempts, [1, 2, 3])
})

test('until：谓词拿得到这轮的结果', async () => {
    const result = await repeat(() => 'x', { until: value => value === 'x' })
    assert.equal(result, 'x')
})

test('until 一直不真、times 用完没出错：返回最后一次成功的结果，不报错', async () => {
    const result = await repeat(async attempt => attempt, { times: 3, until: n => n >= 10 })
    assert.equal(result, 3)
})

test('times：0 / NaN / 小数 / Infinity 入口就抛清晰错误', async () => {
    await assert.rejects(repeat(() => 1, { times: 0 }), /times 必须是 ≥ 1 的整数/)
    await assert.rejects(repeat(() => 1, { times: NaN }), /times 必须是 ≥ 1 的整数/)
    await assert.rejects(repeat(() => 1, { times: 2.5 }), /times 必须是 ≥ 1 的整数/)       // 小数：跑整 2 轮 IR 却记 2.5
    await assert.rejects(repeat(() => 1, { times: Infinity }), /times 必须是 ≥ 1 的整数/)  // Infinity 进 IR 变 null
})

test('times：第一次成功就返回（重试契约，吃掉 agent-core 的 .retry）', async () => {
    let attempts = 0
    const result = await repeat(async () => { attempts++; return 'ok' }, { times: 5 })
    assert.equal(result, 'ok')
    assert.equal(attempts, 1)
})

test('times：失败重试，第三轮成功', async () => {
    let attempts = 0
    const result = await repeat(async () => {
        attempts++
        if (attempts < 3) throw new Error(`boom ${attempts}`)
        return 'recovered'
    }, { times: 5 })
    assert.equal(result, 'recovered')
    assert.equal(attempts, 3)
})

test('全失败：fallback 兜底，拿得到错误和第几次尝试', async () => {
    const result = await repeat(async () => { throw new Error('always') }, {
        times: 3,
        fallback: (error, attempt) => `caught ${error instanceof Error ? error.message : error} at ${attempt}`,
    })
    assert.equal(result, 'caught always at 3')
})

test('全失败没 fallback：原错误原样抛出', async () => {
    await assert.rejects(repeat(async () => { throw new Error('original') }, { times: 2 }), /original/)
})

test('NonRetryable：跳过剩余重试原样抛，fallback 不接', async () => {
    let attempts = 0
    let fallbackUsed = false
    await assert.rejects(repeat(async () => {
        attempts++
        throw new NonRetryable('permissions denied')
    }, { times: 5, fallback: () => { fallbackUsed = true; return 'fb' } }), error => isNonRetryable(error))
    assert.equal(attempts, 1)
    assert.equal(fallbackUsed, false)
})

test('until 自己抛错也算这轮失败，走重试路径', async () => {
    let attempts = 0
    await assert.rejects(repeat(async () => { attempts++; return 'v' }, {
        times: 3,
        until: () => { attempts++; throw new Error('until boom') },
    }), /until boom/)
    assert.equal(attempts, 6)                            // task 3 次 + until 3 次，每轮都算失败
})

test('什么都不给 = 无限循环：成功也进下一轮，靠阻塞的 take 当消息循环', async () => {
    const inbox = store.queue('t-repeat-inbox', { scope: 'task' })
    let rounds = 0
    // times / until 都不给：成功也进下一轮。循环靠 NonRetryable 收场（跳过剩余重试直接抛出）。
    const running = repeat(async () => {
        rounds++
        const message = await inbox.take()               // 空队列阻塞着等
        if (message === 'END') throw new NonRetryable('shift over')
        return message
    })
    inbox.push('m1')
    await waitFor(() => rounds >= 1)
    inbox.push('m2')
    await waitFor(() => rounds >= 2)     // 微任务推进快，轮次可能一轮跳两级：用 >= 别用 ===
    inbox.push('END')
    await assert.rejects(running, /shift over/)          // END 那轮 NonRetryable：循环收场
    assert.equal(rounds, 3)
})

test('消息循环：run 抛错（permissions deny NonRetryable），消息仍被消费计数，循环不死锁', async () => {
    // 模型第一笔调被 deny 的 Bash(git push)：core 写拒绝结果、模型收尾，run() 结束时抛 NonRetryable。
    // 不 catch 的话：repeat 吃掉错误进下一轮，队列已空，take 永久阻塞——死锁。catch 记下、计数照增。
    const { model } = script([{ calls: [{ name: 'Bash', input: { command: 'git push origin' }, id: 'c1' }] }, { text: 'x' }])
    const main = agent('loop-fail').model(modelOf(model)).use(bash).permissions({
        order: 'last-wins',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'Bash', resource: 'git push *', effect: 'deny' },
        ],
    })
    const inbox = store.queue('t-loop-fail-inbox', { scope: 'task' })
    inbox.pushAll(['msg-1', 'msg-2'])
    let processed = 0
    const failures: string[] = []
    await repeat(async () => {
        const message = await inbox.take()
        processed++                                          // 先计数：消息消费掉就算，失败也不例外
        try {
            await main.run(message)
        } catch (error) {
            failures.push(String(error))                     // 记下：循环不死锁
        }
        return processed
    }, { until: n => n >= 2 })
    assert.equal(processed, 2)
    assert.equal(failures.length, 1)                         // 第一笔抛 NonRetryable；第二笔脚本用完回文字，成功
})

test('消息循环：UserPromptSubmit blocked——消息仍被消费计数，run 跳过', async () => {
    const { model, calls } = script([{ text: 'ran' }])
    const main = agent('blocked-loop').model(modelOf(model))
    const inbox = store.queue('t-loop-blocked-inbox', { scope: 'task' })
    inbox.pushAll(['hello', 'world'])
    const h = when('UserPromptSubmit', {
        agent: main,
        run: ({ prompt }: { prompt?: string }) => prompt === 'hello' ? { decision: 'blocked' } : undefined,
    })
    let processed = 0
    let ran = 0
    await repeat(async () => {
        const message = await inbox.take()
        processed++                                          // blocked 也计数：否则 until 永不真，下轮 take 永久阻塞
        const decision = await main.emit('UserPromptSubmit', { prompt: message })
        if (decision?.decision === 'blocked') return processed   // blocked：跳过 run
        await main.run(message)
        ran++
        return processed
    }, { until: n => n >= 2 })
    h.cancel()
    assert.equal(processed, 2)
    assert.equal(ran, 1)                                     // 第一笔 blocked 跳过，第二笔真跑
    assert.equal(calls.length, 1)                            // 模型只被调一次
})
