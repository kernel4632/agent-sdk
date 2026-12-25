/*
 when 测试：四种源（store 变更 / 文件 / cron / 生命周期事件）、matcher（通配符 / regex /
 subject 字段）、debounce、initial、decision 聚合、agent 过滤、cancel、events 流、
 run 抛错的语义、事件名拼错立刻抛。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, appendFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { agent, when, store } from '../src/index.js'
import type { FilePayload, GraphChange } from '../src/index.js'
import { resetTestIsolation, sleep, waitFor, tempDir } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

test('when store：变更触发 run，payload 是新值；cancel 后不再触发', async () => {
    const done = store.json('t-when-json', { scope: 'task', default: 'idle' })
    const seen: unknown[] = []
    const h = when(done, { run: value => { seen.push(value) } })
    done.save('working')
    await waitFor(() => seen.length === 1)
    done.save('done')
    await waitFor(() => seen.length === 2)
    assert.deepEqual(seen, ['working', 'done'])
    h.cancel()
    done.save('after-cancel')
    await sleep(80)
    assert.equal(seen.length, 2)                       // 取消后不再触发
    await h.promise                                     // cancel 让 promise resolve
})

test('when store：graph 源的 payload 是变更记录（addedNodes 等四个数组）', async () => {
    const world = store.graph('t-when-graph', { scope: 'task', nodes: { asset: z.object({ id: z.string() }) } })
    const seen: GraphChange[] = []
    const h = when<GraphChange>(world, { run: change => { seen.push(change) } })
    world.addNode('asset', { id: 'a1' })
    await waitFor(() => seen.length === 1)
    assert.deepEqual(seen[0].addedNodes?.map(n => n.id), ['a1'])
    assert.deepEqual(seen[0].removedEdges, [])
    h.cancel()
})

test('when store：graph 源 updateNode 进 updatedNodes，不进 addedNodes', async () => {
    const world = store.graph('t-when-graph-update', { scope: 'task', nodes: { asset: z.object({ id: z.string(), status: z.string() }) } })
    const seen: GraphChange[] = []
    const h = when<GraphChange>(world, { run: change => { seen.push(change) } })
    world.addNode('asset', { id: 'a1', status: 'pending' })
    await waitFor(() => seen.length === 1)
    world.updateNode('asset', 'a1', { status: 'done' })
    await waitFor(() => seen.length === 2)
    // 更新走 updatedNodes：订阅方（如 artex 的 enrich）不会把已有节点当新增重新处理
    assert.deepEqual(seen[1].updatedNodes?.map(n => [n.id, n.status]), [['a1', 'done']])
    assert.deepEqual(seen[1].addedNodes, [])
    h.cancel()
})

test('when store：initial 立刻用当前值跑一轮', async () => {
    const done = store.json('t-when-initial', { scope: 'task', default: 'startup' })
    const seen: unknown[] = []
    const h = when(done, { initial: true, run: v => { seen.push(v) } })
    await waitFor(() => seen.length === 1)
    assert.deepEqual(seen, ['startup'])                // 没写过：initial 值就是 default
    done.save('later')
    await waitFor(() => seen.length === 2)
    assert.deepEqual(seen, ['startup', 'later'])
    h.cancel()
})

test('when store：debounce 等静默期过去，用最后的值只跑一次', async () => {
    const done = store.json('t-when-debounce', { scope: 'task', default: 0 })
    const seen: unknown[] = []
    const h = when(done, { debounce: 40, run: v => { seen.push(v) } })
    done.save(1)
    done.save(2)
    done.save(3)
    await sleep(20)
    assert.equal(seen.length, 0)                       // 静默期没过：还没跑
    await waitFor(() => seen.length === 1, 2000)
    assert.deepEqual(seen, [3])                        // 静默期满：最后的值，只一次
    h.cancel()
})

test('when 文件：新增 / 修改触发，payload 带 path、event、content', async () => {
    const dir = tempDir()
    const file = join(dir, 'AGENTS.md')
    const seen: FilePayload[] = []
    const h = when<FilePayload>(file, { run: e => { seen.push(e) } })
    await h.ready                                       // chokidar 布防完成（初始扫描完）：此时写文件必被收到，不 sleep 赌时间
    await writeFile(file, '# 规矩\n')
    await waitFor(() => seen.length >= 1, 5000)
    assert.equal(seen[0].event, 'add')
    assert.ok(seen[0].path.endsWith('AGENTS.md'))
    assert.equal(seen[0].content, '# 规矩\n')
    await appendFile(file, '更多\n')
    await waitFor(() => seen.some(e => e.event === 'change'), 5000)
    const changed = seen.find(e => e.event === 'change')!
    assert.equal(changed.content, '# 规矩\n更多\n')
    h.cancel()
    await rm(dir, { recursive: true, force: true })            // 临时目录收尾清掉，不留系统 temp
})

test('when 文件：initial 读当前内容跑一轮', async () => {
    const dir = tempDir({ 'AGENTS.md': '已有内容' })
    const seen: FilePayload[] = []
    const h = when<FilePayload>(join(dir, 'AGENTS.md'), { initial: true, run: e => { seen.push(e) } })
    await waitFor(() => seen.length === 1)
    assert.equal(seen[0].event, 'init')
    assert.equal(seen[0].content, '已有内容')
    h.cancel()
    await rm(dir, { recursive: true, force: true })
})

test('when 文件：unlink 触发，content 是 undefined', async () => {
    const dir = tempDir({ 'notes.md': '先有的内容' })
    const file = join(dir, 'notes.md')
    const seen: FilePayload[] = []
    const h = when<FilePayload>(file, { run: e => { seen.push(e) } })
    await h.ready                                       // 布防完成：此时删文件必被收到，不 sleep 赌时间
    await rm(file)
    await waitFor(() => seen.some(e => e.event === 'unlink'), 5000)
    const unlinked = seen.find(e => e.event === 'unlink')!
    assert.equal(unlinked.content, undefined)            // 文件没了：读不出内容
    assert.ok(unlinked.path.endsWith('notes.md'))
    h.cancel()
    await rm(dir, { recursive: true, force: true })
})

test('when cron：到点触发，payload 是时间戳；宏（@daily）也收', async () => {
    const seen: number[] = []
    const h = when('* * * * * *', { run: (at: number) => { seen.push(at) } })    // 每秒一次
    await waitFor(() => seen.length >= 1, 3000)
    assert.equal(typeof seen[0], 'number')
    h.cancel()
    assert.doesNotThrow(() => when('@daily', { run: () => {} }).cancel())   // 宏也收：构造 + 取消不抛
})

test('when cron：表达式不合法直接抛，不静默', () => {
    assert.throws(() => when('@badmacro', { run: () => {} }))
})

test('when 事件：emit 触发，run 返回值就是 decision；matcher 按 subject 过滤', async () => {
    const cc = agent('cc')                              // emit 只走 bus，不需要模型
    const hits: { tool: string; command?: string }[] = []
    const h = when<{ tool: string; command?: string }>('PreToolUse', {
        agent: cc, matcher: 'Bash*',
        run: e => { hits.push(e); return { effect: 'deny', reason: 'rm blocked by org policy' } },
    })
    const decision = await cc.emit('PreToolUse', { tool: 'Bash', command: 'rm -rf /' })
    assert.deepEqual(decision, { effect: 'deny', reason: 'rm blocked by org policy' })
    assert.equal(hits.length, 1)
    await cc.emit('PreToolUse', { tool: 'Read' })       // matcher 不中
    assert.equal(hits.length, 1)
    h.cancel()
})

test('when 事件：subject 按 tool → action → name → type → source → reason 取值，regex matcher 也收', async () => {
    const a = agent('subj')                             // emit 只走 bus，不需要模型
    const seen: string[] = []
    const hTool = when('Notification', { matcher: 'Bash', run: () => { seen.push('tool') } })
    const hAction = when('Notification', { matcher: /git/, run: () => { seen.push('action') } })
    const hStar = when('Notification', { matcher: '*', run: () => { seen.push('star') } })
    await a.emit('Notification', { action: 'git push' })
    assert.deepEqual(seen, ['action', 'star'])          // action 字段被 regex 撞上；* 匹配一切
    await a.emit('Notification', { tool: 'Bash' })
    assert.equal(seen.length, 4)                         // tool 字段被通配符撞上
    await a.emit('Notification', { unrelated: 1 })       // 载荷没有 subject 字段：谁都不中
    assert.equal(seen.length, 4)
    hTool.cancel()
    hAction.cancel()
    hStar.cancel()
})

test('when：run 抛错 → promise 以该错误 reject，订阅停掉', async () => {
    const done = store.json('t-when-throw', { scope: 'task' })
    const seen: unknown[] = []
    const h = when(done, { run: value => { seen.push(value); throw new Error('boom') } })
    done.save(1)
    await assert.rejects(h.promise, /boom/)
    done.save(2)                                          // 订阅已结束：不再触发
    await sleep(50)
    assert.deepEqual(seen, [1])
})

test('when 事件源：run 抛错——订阅结束、错误进流和 promise；emit 接住，后面的订阅照跑', async () => {
    const a = agent('throw-event')                        // emit 不需要 model：bus 只认 instance 身份
    const h = when('Notification', { run: () => { throw new Error('src-boom') } })
    const order: string[] = []
    const h2 = when('Notification', { run: () => { order.push('second') } })   // 抛错订阅之后的订阅：应照跑
    const seen: unknown[] = []
    void (async () => { for await (const e of h.events) seen.push(e) })()
    assert.equal(await a.emit('Notification', { tool: 'x' }), undefined)       // emit 接住错：没 decision、也不抛
    assert.deepEqual(order, ['second'])                                        // 循环继续：后面的订阅不被抛错中止
    await assert.rejects(h.promise, /src-boom/)                                // 句柄 promise 以同一错误拒绝
    assert.equal(await a.emit('Notification', { tool: 'x' }), undefined)      // 第一个订阅已结束：不再有它的订阅者
    await sleep(20)
    assert.equal(seen.length, 2)                             // 事件流：payload 和错误都在
    assert.deepEqual(seen[0], { tool: 'x' })
    assert.ok(seen[1] instanceof Error && (seen[1] as Error).message === 'src-boom')
    h.cancel()
    h2.cancel()
})

test('when 事件源：回调里取消自己不跳过下一个订阅（快照遍历）', async () => {
    const a = agent('snapshot-src')
    const hits: string[] = []
    const h1 = when('Notification', { run: () => { hits.push('first'); h1.cancel() } })   // 回调里取消自己：off 会 splice 活数组
    const h2 = when('Notification', { run: () => { hits.push('second') } })
    await a.emit('Notification', { tool: 'x' })
    assert.deepEqual(hits, ['first', 'second'])    // 活数组遍历会跳过 second；快照不会
    h2.cancel()
})

test('when 文件：cancel 后的残留触发被吞掉（watcher.close 异步窗口诚实处理）', async () => {
    const dir = tempDir()
    const file = join(dir, 'late.md')
    let runs = 0
    const h = when(file, { run: () => { runs++ } })
    await h.ready                                      // 布防完成：watcher 是活的
    h.cancel()                                      // 立刻取消：watcher.close 是异步的，写入仍可能溜进来
    await writeFile(file, '晚到的内容')
    await sleep(400)
    assert.equal(runs, 0)                            // stopped 守卫：残留触发不跑 run
    await rm(dir, { recursive: true, force: true })
})

test('when：events 流出每次触发的 payload', async () => {
    const done = store.json('t-when-events', { scope: 'task' })
    const h = when(done, { run: () => {} })
    const iterator = h.events[Symbol.asyncIterator]()
    done.save('v1')
    assert.equal((await iterator.next()).value, 'v1')
    h.cancel()
    await iterator.return?.()
})

test('when：事件名拼错立刻抛清晰错误，不静默当事件源', () => {
    assert.throws(() => when('PreToolUsee', { run: () => {} }), /不是生命周期事件名/)
})

test('when：Handle events 泛型——events 流出 payload（T）和 run 抛的 Error', async () => {
    const a = agent('evt')                              // emit 只走 bus，不需要模型
    const h = when<string>('Notification', { run: s => s.toUpperCase() })
    const events: AsyncIterable<string | Error> = h.events   // 契约：Handle<unknown, T | Error>，流里是 payload 和 run 抛的错
    const iterator = events[Symbol.asyncIterator]()
    await a.emit('Notification', 'hello')
    assert.equal((await iterator.next()).value, 'hello')
    h.cancel()
    await iterator.return?.()
})

test('when 事件：run 抛错 → emit 不抛（接住），payload 和错误都进 events 流', async () => {
    const a = agent('evt-throw')                        // emit 只走 bus，不需要模型
    const seen: unknown[] = []
    const h = when('Notification', { run: p => { seen.push(p); throw new Error('handler boom') } })
    const iterator = h.events[Symbol.asyncIterator]()
    assert.equal(await a.emit('Notification', { tool: 'Bash' }), undefined)   // emit 接住错：返回 undefined，不 reject
    assert.deepEqual(seen, [{ tool: 'Bash' }])
    // 流里先 payload 后错误：for await 的消费者两个都看得见
    assert.deepEqual((await iterator.next()).value, { tool: 'Bash' })
    const second = await iterator.next()
    assert.ok(second.value instanceof Error)
    assert.equal((second.value as Error).message, 'handler boom')
    h.cancel()
    await iterator.return?.()
})
