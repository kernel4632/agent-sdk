/*
 ask 测试：Elicitation 卡片发出、ask.answer 作答、zod 校验、timeout 用 default、
 没 default 以 AskTimeoutError 拒绝、未知 id、卡片推送失败直达调用方、event 选项换卡片事件、
 bus decision 直接拍板（不等真人）、PermissionRequest 卡片形状（按 id 与探针判别）。
 跑法：npm test。
*/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { ask, when, AskTimeoutError, isAskTimeout } from '../src/index.js'
import { waitFor } from './helpers.js'

const Choice = z.object({ choice: z.enum(['once', 'always', 'reject']) })

// ask 发出的卡片形状（ask.ts 契约）：id 供 ask.answer 找回这个问题；prompt / options / comment 按给没给
type Card = { id: string; prompt: string; options?: string[]; comment?: boolean }

test('ask：卡片经 Elicitation 发出，ask.answer 作答后 resolve（zod 校验通过）', async () => {
    const cards: Card[] = []
    const h = when<Card>('Elicitation', { run: card => { cards.push(card) } })
    const waiting = ask('允许 Bash 运行？', Choice, { options: ['once', 'always', 'reject'], comment: true })   // options 和 Choice 的 enum 对齐（ask.ts 契约）
    await waitFor(() => cards.length === 1)
    assert.equal(cards[0].prompt, '允许 Bash 运行？')
    assert.deepEqual(cards[0].options, ['once', 'always', 'reject'])
    assert.equal(cards[0].comment, true)
    assert.ok(cards[0].id)
    ask.answer(cards[0].id, { choice: 'always' })
    assert.deepEqual(await waiting, { choice: 'always' })
    h.cancel()
})

test('ask：答错了在 ask.answer 处抛（宿主回 400），问题继续等重答', async () => {
    const cards: Card[] = []
    const h = when<Card>('Elicitation', { run: card => { cards.push(card) } })
    const waiting = ask('选一个', Choice)
    await waitFor(() => cards.length === 1)
    assert.throws(() => ask.answer(cards[0].id, { choice: 'maybe' }))   // zod 拦下坏答案
    ask.answer(cards[0].id, { choice: 'reject' })                       // 重答就好
    assert.deepEqual(await waiting, { choice: 'reject' })
    h.cancel()
})

test('ask：timeout 到了用 default，不挂死', async () => {
    const started = Date.now()
    const value = await ask('q', Choice, { timeout: 30, default: { choice: 'once' } })
    assert.deepEqual(value, { choice: 'once' })
    assert.ok(Date.now() - started >= 25)
})

test('ask：timeout 没给 default：以 AskTimeoutError 拒绝（isAskTimeout 认得）', async () => {
    await assert.rejects(ask('q', Choice, { timeout: 20 }), error => error instanceof AskTimeoutError && isAskTimeout(error))
})

test('ask：回答未知 id 直接抛', () => {
    assert.throws(() => ask.answer('no-such-id', { choice: 'once' }), /没有 id 为/)
})

test('ask：卡片推送失败（Elicitation 订阅者抛错）→ ask 以该错误拒绝', async () => {
    const h = when('Elicitation', { run: () => { throw new Error('sse down') } })
    await assert.rejects(ask('q', Choice), /sse down/)
    h.cancel()
})

test('ask：event 选项指定卡片走哪个生命周期事件（默认 Elicitation）', async () => {
    const cards: Card[] = []
    const h = when<Card>('PermissionRequest', { run: card => { cards.push(card) } })
    const waiting = ask('允许 Bash？', z.string(), { event: 'PermissionRequest' })
    await waitFor(() => cards.length === 1)
    ask.answer(cards[0].id, 'yes')
    assert.equal(await waiting, 'yes')
    h.cancel()
})

test('ask 双形状：默认 Elicitation 卡片和 PermissionRequest 卡片（permissions 引擎形状）都经 ask.answer 落地', async () => {
    const elicitation: Card[] = []
    const permission: Card[] = []
    const h1 = when<Card>('Elicitation', { run: c => { elicitation.push(c) } })
    const h2 = when<Card>('PermissionRequest', { run: c => { permission.push(c) } })
    const plain = ask('默认形状', z.object({ ok: z.boolean() }))                                // flow / 模型工具直接调：Elicitation
    const permissionsShaped = ask('权限形状', z.object({ ok: z.boolean() }), { event: 'PermissionRequest' })   // permissions 引擎发起
    await waitFor(() => elicitation.length === 1 && permission.length === 1)
    ask.answer(elicitation[0].id, { ok: true })
    ask.answer(permission[0].id, { ok: false })
    assert.deepEqual(await plain, { ok: true })
    assert.deepEqual(await permissionsShaped, { ok: false })
    h1.cancel()
    h2.cancel()
})

test('ask：bus decision 直接拍板——按 schema 转成答案，不等真人', async () => {
    const h = when('Elicitation', { run: () => ({ choice: 'always', reason: 'durable approval' }) })
    const value = await ask('允许 Bash 运行？', Choice)
    assert.deepEqual(value, { choice: 'always' })      // schema 字段真实存在：reason 被 zod 剥掉，返回恒是 T
    h.cancel()
})

test('ask：decision 过不了 schema → ask 以该错误拒绝（订阅者形状不对，明确报）', async () => {
    const h = when('Elicitation', { run: () => ({ decision: 'always' }) })   // Choice schema 要 choice，它给了 decision
    await assert.rejects(ask('允许 Bash 运行？', Choice), /choice/)
    h.cancel()
})

test('ask：PermissionRequest 卡片形状带 id/prompt/options/comment（与探针按 id 判别）', async () => {
    // 同一事件两种载荷形状（ask.ts 契约）：卡片带 id；探针（#approve 发的）是 { tool, resources }
    type Probe = { tool: string; resources: string[] }
    const cards: Card[] = []
    const h = when<Card | Probe>('PermissionRequest', { run: card => { if ('id' in card) cards.push(card) } })
    const waiting = ask('允许 Bash？', Choice, { event: 'PermissionRequest', options: ['once', 'always'] })
    await waitFor(() => cards.length === 1)
    assert.ok(cards[0].id)
    assert.equal(cards[0].prompt, '允许 Bash？')
    assert.deepEqual(cards[0].options, ['once', 'always'])
    ask.answer(cards[0].id, { choice: 'always' })
    assert.deepEqual(await waiting, { choice: 'always' })
    h.cancel()
})
