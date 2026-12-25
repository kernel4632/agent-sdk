/*
 ask 测试：Elicitation 卡片发出、ask.answer 作答、zod 校验、timeout 用 default、
 没 default 以 AskTimeoutError 拒绝、未知 id、卡片推送失败直达调用方、event 选项换卡片事件、
 bus decision 直接拍板（不等真人）、PermissionRequest 卡片形状（按 id 与探针判别）、
 tool 进卡片载荷（matcher 订阅按工具名过滤卡片）。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { ask, when, AskTimeoutError, isAskTimeout } from '../src/index.js'
import { resetTestIsolation, waitFor } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

const Choice = z.object({ choice: z.enum(['once', 'always', 'reject']) })

// ask 发出的卡片形状（ask.ts 契约）：id 供 ask.answer 找回这个问题；tool 是 opts.tool 给的卡片载荷字段
// （matcher 订阅按它过滤）；prompt / options / comment 按给没给
type Card = { id: string; prompt: string; tool?: string; options?: string[]; comment?: boolean }

test('ask：卡片经 Elicitation 发出，ask.answer 作答后 resolve（zod 校验通过）', async () => {
    const cards: Card[] = []
    const h = when<Card>('Elicitation', { run: card => { cards.push(card) } })
    // options 和 Choice 的 enum 对齐（ask.ts 契约）
    const waiting = ask('允许 Bash 运行？', Choice, { options: ['once', 'always', 'reject'], comment: true })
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

test('ask：tool 进卡片载荷——matcher 订阅按工具名过滤卡片，不再静默丢', async () => {
    // 刺的现场：卡片载荷原本没有 subject 字段，matches() 恒 false——matcher 订阅收到 0 张卡片。
    // 现在 opts.tool 进载荷，subject = tool，matcher 和探针走同一套匹配（ask.ts 契约）。
    const cards: Card[] = []
    const h = when<Card>('PermissionRequest', { matcher: 'Bash', run: card => { cards.push(card) } })
    const all: Card[] = []
    const hAll = when<Card>('PermissionRequest', { run: card => { all.push(card) } })   // 不带 matcher：全收，当发牌时序参照
    const bashCard = ask('允许 Bash？', Choice, { event: 'PermissionRequest', tool: 'Bash', options: ['once', 'always'] })
    const readCard = ask('允许 Read？', Choice, { event: 'PermissionRequest', tool: 'Read' })
    await waitFor(() => all.length === 2)                   // 两张卡片都已发出（两次 emit 并发，all 的顺序不定，按 tool 找）
    assert.equal(cards.length, 1)                           // matcher 'Bash'：Bash 卡片进，Read 卡片被 subject 滤掉
    assert.equal(cards[0].tool, 'Bash')
    ask.answer(cards[0].id, { choice: 'once' })
    assert.deepEqual(await bashCard, { choice: 'once' })
    const read = all.find(c => c.tool === 'Read')!
    ask.answer(read.id, { choice: 'reject' })
    assert.deepEqual(await readCard, { choice: 'reject' })
    h.cancel()
    hAll.cancel()
})
