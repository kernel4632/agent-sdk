/*
 store 测试：json / queue / log / graph 四种的全部方法、schema 校验、scope 共享、
 句柄名带 scope（name@scope）、onChange 订阅、useBackend 换持久化后端、queue 跨 flow 的 IR 记录。
 隔离由代码担保：beforeEach 每个测试前跑 resetTestIsolation（换全新空后端 + 清空 states 注册表），
 测试互不串；名字只是标识（useBackend 测试按名字断言 key 字符串）。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { store, useBackend, flow, blueprint } from '../src/index.js'
import { resetTestIsolation, sleep, waitFor } from './helpers.js'

// 隔离担保：store 注册表和后端都是模块级的——每个测试前换全新空后端 + 清空 states 注册表，
// 测试互不串，不用靠记唯一名字（名字照用：useBackend 测试按名字断言 key 字符串）。
beforeEach(resetTestIsolation)

test('json：save 覆写、load 落 default、snapshot 是原始值', () => {
    const done = store.json('t-json-basic', { scope: 'task', default: false })
    assert.equal(done.name, 't-json-basic@task')       // 句柄名带 scope
    assert.equal(done.load(), false)                    // 没写过：落 default
    assert.equal(done.snapshot(), undefined)            // snapshot 不套 default
    done.save(true)
    assert.equal(done.load(), true)
    done.save(false)                                    // 覆写不是追加
    assert.equal(done.load(), false)
    assert.equal(done.snapshot(), false)
})

test('json：没写过又没 default——load / snapshot 都是 undefined（T | undefined 契约）', () => {
    const fresh = store.json<number>('t-json-undef', { scope: 'task' })
    const loaded: number | undefined = fresh.load()
    const snap: number | undefined = fresh.snapshot()
    assert.equal(loaded, undefined)
    assert.equal(snap, undefined)
    fresh.save(42)
    assert.equal(fresh.load(), 42)
    assert.equal(fresh.snapshot(), 42)
})

test('json：save(undefined) 算「写过」——load 给 undefined，不落 default（hasValue 语义）', () => {
    const s = store.json<number | undefined>('t-json-save-undef', { scope: 'task', default: 7 })
    s.save(undefined)
    assert.equal(s.load(), undefined)                    // 存过 undefined：load 给 undefined，不是 default
    assert.equal(s.snapshot(), undefined)
})

test('json：schema 在写入边界校验，坏值写不进去', () => {
    const point = store.json('t-json-schema', { schema: z.object({ x: z.number() }) })
    point.save({ x: 1 })
    const bad = { x: 'nope' } as unknown as { x: number }   // 字符串冒充数字：边界坏值，schema 该拦
    assert.throws(() => point.save(bad))
    assert.equal(point.load()?.x, 1)                     // 坏的那次没生效（load() 诚实类型 T | undefined，?. 收）
})

test('queue：FIFO 投递，peek 不取走，size / empty / snapshot 如实报', async () => {
    const q = store.queue('t-queue-basic', { scope: 'task' })
    assert.equal(q.empty(), true)
    q.push('a')
    q.pushAll(['b', 'c'])
    assert.equal(q.size(), 3)
    assert.equal(q.peek(), 'a')
    assert.equal(q.size(), 3)                           // peek 不取走
    assert.equal(await q.take(), 'a')                   // take 走第一个
    assert.deepEqual(q.snapshot(), ['b', 'c'])
    assert.equal(q.empty(), false)
})

test('queue：空队列 take 等着，push 来的时候当场递条目', async () => {
    const q = store.queue('t-queue-wait', { scope: 'task' })
    const waiting = q.take()                            // 空：挂起等下一条，不返回 undefined
    let resolved = false
    void waiting.then(() => { resolved = true })
    await sleep(30)                                     // 负向断言的等待只需长到 bug 有机会表现：take 若错误地立即 resolve，30ms 内微任务早就落定了
    assert.equal(resolved, false, '还没 push：take 应该等着')
    q.push('later')
    assert.equal(await waiting, 'later')
})

test('queue：并发 take 各拿不同的条目（单线程同步交接，原子）', async () => {
    const q = store.queue('t-queue-atomic', { scope: 'task' })
    const taken = Promise.all([q.take(), q.take(), q.take()])   // 三个先挂起等着
    q.pushAll([1, 2, 3])                                          // 一次 push 按序递出
    assert.deepEqual(await taken, [1, 2, 3])
})

test('queue：schema 在 push 边界校验', () => {
    const q = store.queue('t-queue-schema', { schema: z.string() })
    q.push('ok')
    assert.throws(() => q.push(42 as unknown as string))   // 数字冒充字符串：schema 在 push 边界拦
})

test('log：append 包上 id 和时间，snapshot 按顺序给', () => {
    const log = store.log<{ kind: string; text: string }>('t-log-basic', { scope: 'task' })
    log.append({ kind: 'info', text: 'first' })
    log.append([{ kind: 'info', text: 'second' }, { kind: 'error', text: 'third' }])
    const entries = log.snapshot()
    assert.equal(entries.length, 3)
    assert.equal(typeof entries[0].id, 'string')       // id 是字符串（没给 ids 就 randomUUID）
    assert.ok(Number.isFinite(entries[0].at))          // at 是有限毫秒数
    assert.deepEqual(entries.map(e => e.value.text), ['first', 'second', 'third'])
})

test('log：search 关键词打分——相关的在前，topK / exclude / orderBy 都听', () => {
    const log = store.log<{ text: string }>('t-log-search', { scope: 'task' })
    log.append([{ text: 'nmap timeout again' }, { text: 'ssh banner' }, { text: 'nmap timeout fixed' }])
    const hits = log.search('timeout')
    assert.equal(hits.length, 3)                           // search 返回全部，按分排序
    assert.equal(hits[0].value.text, 'nmap timeout again') // 相关性高的在前
    assert.equal(hits[2].score, 0)                         // 不含关键词的得 0 分垫底（ScoredEntry：score 直取）
    assert.equal(log.search('timeout', { topK: 1 }).length, 1)
    // orderBy 函数收到的是打过分、带 score 的 ScoredEntry（types.ts 同契约）：-score 倒序，0 分的 'ssh banner' 排最前
    const reversed = log.search('nmap', { orderBy: e => -e.score })
    assert.equal(reversed.length, 3)
    assert.equal(reversed[0].value.text, 'ssh banner')
    const excluded = log.search('nmap timeout', { exclude: e => e.value.text.includes('fixed') })
    assert.ok(excluded.every(e => !e.value.text.includes('fixed')))
})

test('log：recency / importance 加权打分各管各的序', () => {
    const log = store.log<{ text: string }>('t-log-weight', { scope: 'task' })
    log.append([{ text: 'old important' }, { text: 'new trivial' }])
    const [old] = log.snapshot()
    log.update(old.id, { importance: 10 })
    const byRecency = log.search('anything', { recency: 1 })
    assert.equal(byRecency[0].value.text, 'new trivial')       // 后 append 的排前面
    const byImportance = log.search('anything', { importance: 1 })
    assert.equal(byImportance[0].value.text, 'old important')  // importance 高的排前面
})

test('log：sample 随机取 n 条、orderBy 取前 n；update 打补丁；read 按 id 查', () => {
    const log = store.log<{ text: string; score: number; extra?: string; importance?: number }>('t-log-sample', { scope: 'task' })
    log.append([{ text: 'a', score: 1 }, { text: 'b', score: 5 }, { text: 'c', score: 3 }])
    assert.equal(log.sample(2).length, 2)
    assert.equal(log.sample(1, { orderBy: 'score' })[0].value.text, 'b')   // score 字段取前
    const entry = log.snapshot()[0]
    log.update(entry.id, { importance: 7, extra: 'patch' })
    const patched = log.read(entry.id)!
    assert.equal(patched.importance, 7)                        // importance 是正式字段
    assert.equal(patched.value.text, 'a')                      // 原字段保留
    assert.equal(patched.value.extra, 'patch')                 // 补丁字段并入 value
    // 条目级 importance 赢：value 自带 importance 字段时，patch 的条目级值算数，value 里的留在 value（IR 记录同口径）
    log.append({ text: 'd', score: 9, importance: 1 })
    const own = log.snapshot()[3]
    log.update(own.id, { importance: 5 })
    assert.equal(log.read(own.id)!.importance, 5)             // 条目级赢
    assert.equal(log.read(own.id)!.value.importance, 1)       // value 自带的 importance 字段保留
    assert.equal(log.read('no-such-id'), undefined)
    assert.throws(() => log.update('no-such-id', {}))
})

test('log：append ids——给定 ids 生效、条数不符抛错、update 命中给定 id、重复 id 允许', () => {
    const log = store.log<{ text: string }>('t-log-ids', { scope: 'task' })
    log.append([{ text: 'a' }, { text: 'b' }], ['e1', 'e2'])
    assert.deepEqual(log.snapshot().map(e => e.id), ['e1', 'e2'])          // 给定 ids 生效
    log.append({ text: 'c' }, ['e3'])
    assert.equal(log.read('e3')?.value.text, 'c')                     // 单值 + 单 id
    assert.throws(() => log.append([{ text: 'd' }, { text: 'e' }], ['e4']), /个数 1 与值个数 2 不符/)
    log.update('e1', { text: 'a-updated' })
    assert.equal(log.read('e1')?.value.text, 'a-updated')             // update 命中给定 id
    log.append([{ text: 'dup' }, { text: 'dup2' }], ['e1', 'e6'])     // 重复 id 允许：e1 出现两次（条目顺序 = append 顺序）
    assert.equal(log.snapshot().filter(e => e.id === 'e1').length, 2)
    assert.equal(log.read('e1')?.value.text, 'a-updated')             // read / update 命中第一条
})

test('log：update——合并后重过 schema；非对象值空补丁不抹、非空补丁整体替换', () => {
    const log = store.log<{ text: string; n?: number }>('t-log-update', {
        scope: 'task', schema: z.object({ text: z.string(), n: z.number().optional() }),
    })
    log.append({ text: 'a', n: 1 })
    const [entry] = log.snapshot()
    log.update(entry.id, { text: 'a2' })
    assert.equal(log.read(entry.id)?.value.text, 'a2')        // 浅合并生效
    assert.equal(log.read(entry.id)?.value.n, 1)              // 原字段保留
    assert.throws(() => log.update(entry.id, { text: 42 }))   // 合并结果 { text: 42, n: 1 } 不过 schema：边界拒
    assert.equal(log.read(entry.id)?.value.text, 'a2')        // 被拒的那次 update 没生效
    // 先校验后落状态：schema 不过的那次 update，importance 也不能动（一次失败两半都不生效）
    log.update(entry.id, { importance: 9 })
    assert.throws(() => log.update(entry.id, { importance: 8, text: 42 }))
    assert.equal(log.read(entry.id)?.importance, 9)           // 抛错那次 importance 也没变

    const words = store.log('t-log-update-primitive', { scope: 'task' })   // LogStore<unknown>：value 可以是非对象
    words.append('hello')
    const [word] = words.snapshot()
    words.update(word.id, {})
    assert.equal(words.read(word.id)?.value, 'hello')         // 非对象值 + 空补丁：不抹成 {}
    words.update(word.id, { replaced: true })
    assert.deepEqual(words.read(word.id)?.value, { replaced: true })   // 非空补丁整体替换
})

test('log：search exclude + recency 加权——最新的排前', () => {
    const log = store.log<{ text: string }>('t-log-recency-exclude', { scope: 'task' })
    log.append([{ text: 'old one' }, { text: 'middle one' }, { text: 'newest one' }])
    const hits = log.search('anything', { recency: 1, exclude: e => e.value.text === 'middle one' })
    assert.equal(hits.length, 2)                                       // exclude 的那条不参与
    assert.equal(hits[0].value.text, 'newest one')                     // recency 加权：最新的排前
    assert.equal(hits[0].score, 1)                                     // recency 按过滤后集合内的位置归一：newest = 1 / (2-1) = 1
    assert.ok(hits[0].score > hits[1].score)                           // ScoredEntry：score 直取
})

test('log：带 embedder 时 search 走向量相似度（cosine），不是关键词', async () => {
    // 假向量化器：按文本内容给固定向量，两条记录正交。log 的 textOf 对对象取顶层字符串字段值（'cat'），精确匹配就够。
    // embeds 记下 embedder 的每次调用：waitFor 等的是确定信号，不用 sleep 赌时间。
    const embeds: string[] = []
    const fakeEmbed = async (text: string) => {
        embeds.push(text)
        return text === 'cat' ? [1, 0] : text === 'dog' ? [0, 1] : [0, 0]
    }
    const log = store.log<{ text: string }>('t-log-embed', { scope: 'task', embedder: { embed: fakeEmbed } })
    log.append([{ text: 'cat' }, { text: 'dog' }])
    await waitFor(() => embeds.length === 2)          // 两条 entry 向量后台 embed 完了
    log.search('cat')                                 // 第一笔只暖 query 向量（后台填）
    await waitFor(() => embeds.length === 3)          // query 向量填上了（embedder 为 'cat' 调了第三次）
    const hits = log.search('cat')                    // 第二笔：query 向量有了，走 cosine
    assert.equal(hits[0].value.text, 'cat')
    assert.ok(Math.abs(hits[0].score - 1) < 1e-9)     // 同向量：cosine = 1（ScoredEntry：score 直取）
    assert.ok(hits[1].score < 1e-9)                    // 正交：0
})

test('log：metric dot——相似度是点积原样，点积大的分高', async () => {
    // 假向量化器：cat → [1, 0]，其余 → [3, 4]。embeds 记下每次调用，waitFor 等确定信号。
    const embeds: string[] = []
    const log = store.log<{ text: string }>('t-log-metric-dot', {
        scope: 'task', metric: 'dot',
        embedder: { embed: async text => { embeds.push(text); return text === 'cat' ? [1, 0] : [3, 4] } },
    })
    log.append([{ text: 'cat' }, { text: 'dog' }])
    await waitFor(() => embeds.length === 2)          // 两条 entry 向量后台 embed 完了
    log.search('cat')                                 // 第一笔只暖 query 向量（后台填）
    await waitFor(() => embeds.length === 3)
    const hits = log.search('cat')                    // 第二笔：query 向量有了，走 dot
    // query [1,0]：dog entry [3,4] 点积 = 3，cat entry 点积 = 1——dot 无界，dog 分高在前
    assert.equal(hits[0].value.text, 'dog')
    assert.ok(Math.abs(hits[0].score - 3) < 1e-9)
    assert.ok(Math.abs(hits[1].score - 1) < 1e-9)
})

test('log：metric euclidean——相似度压成 1/(1+距离)，距离近的分高', async () => {
    const embeds: string[] = []
    const log = store.log<{ text: string }>('t-log-metric-euclidean', {
        scope: 'task', metric: 'euclidean',
        embedder: { embed: async text => { embeds.push(text); return text === 'cat' ? [1, 0] : [3, 4] } },
    })
    log.append([{ text: 'cat' }, { text: 'dog' }])
    await waitFor(() => embeds.length === 2)
    log.search('cat')
    await waitFor(() => embeds.length === 3)
    const hits = log.search('cat')
    // query [1,0]：cat entry 距离 0 → 1/(1+0) = 1；dog entry [3,4] 距离 √20 → 1/(1+√20) ≈ 0.183
    assert.equal(hits[0].value.text, 'cat')
    assert.ok(Math.abs(hits[0].score - 1) < 1e-9)
    assert.ok(Math.abs(hits[1].score - 1 / (1 + Math.sqrt(20))) < 1e-9)
})

test('log：embedder 抛错 → onEmbedError 收到，search 退回关键词打分仍有结果', async () => {
    const errors: unknown[] = []
    const log = store.log<{ text: string }>('t-log-embed-fail', {
        scope: 'task',
        embedder: { embed: async () => { throw new Error('embed 服务挂了') } },
        onEmbedError: error => { errors.push(error) },
    })
    log.append([{ text: 'nmap timeout' }, { text: 'ssh banner' }])
    await waitFor(() => errors.length > 0)             // embed 失败出口归宿主：onEmbedError 收到
    const hits = log.search('timeout')                 // 向量没有：退回关键词打分，不是空手
    assert.equal(hits.length, 2)
    assert.equal(hits[0].value.text, 'nmap timeout')   // 含关键词的排前
    assert.equal(hits[0].score, 1)
    assert.equal(hits[1].score, 0)
})

test('graph：节点过 schema，未声明的类型直接报错', () => {
    const world = store.graph('t-graph-basic', {
        scope: 'task',
        nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) },
        edges: { prereq: { from: 'intent', to: 'intent' } },
    })
    world.addNode('intent', { id: 'i1', status: 'pending' })
    assert.throws(() => world.addNode('intent', { id: 'i2', status: 'nope' }))   // schema 拦
    assert.throws(() => world.addNode('asset', { id: 'a1' }))                    // 未声明的节点类型
    assert.throws(() => world.addEdge('nope', 'i1', 'i1'))                       // 未声明的边类型
    assert.equal(world.readNode('intent', 'i1')?.id, 'i1')
    assert.equal(world.readNode('asset', 'i1'), undefined)                       // 类型不对：查不到
})

test('graph：updateNode 合并后重新过 schema；不能改节点类型', () => {
    const world = store.graph('t-graph-update', {
        scope: 'task',
        nodes: {
            intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }),
            asset: z.object({ id: z.string(), value: z.string() }),
        },
    })
    world.addNode('intent', { id: 'i1', status: 'pending' })
    assert.equal(world.updateNode('intent', 'i1', { status: 'done' }).status, 'done')
    assert.throws(() => world.updateNode('intent', 'i1', { status: 'broken' }))
    assert.throws(() => world.updateNode('intent', 'ghost', {}))
    // 类型在 addNode 定死（addNode 对同 id 换类型显式抛）：updateNode 的 types.set 也不能静默改类型
    world.addNode('intent', { id: 'i2', status: 'pending' })
    assert.throws(() => world.updateNode('asset', 'i2', { value: 'x' }), /已是类型 intent/)
    assert.equal(world.readNode('intent', 'i2')?.status, 'pending')   // 抛错那次没生效：类型和值都还在
})

test('graph：updateNode 不改 id——patch 带不同 id 抛错，原节点原状态还在', () => {
    const world = store.graph('t-graph-update-id', {
        scope: 'task',
        nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) },
    })
    world.addNode('intent', { id: 'i1', status: 'pending' })
    assert.throws(() => world.updateNode('intent', 'i1', { id: 'i2', status: 'done' }), /updateNode 不改 id/)
    assert.equal(world.readNode('intent', 'i1')?.status, 'pending')   // 抛错那次没生效：原 id 原状态还在
    assert.equal(world.readNode('intent', 'i2'), undefined)           // 新 id 也没冒出来
})

test('graph：边是一等记录——from 端查类型，to 端允许跨图 id', () => {
    const assets = store.graph('t-graph-assets', {
        scope: 'global', nodes: { asset: z.object({ id: z.string(), value: z.string() }) }
    })
    const world = store.graph('t-graph-world', {
        scope: 'task',
        nodes: { intent: z.object({ id: z.string() }) },
        edges: { targets: { from: 'intent', to: 'asset' }, prereq: { from: 'intent', to: 'intent' } },
    })
    assets.addNode('asset', { id: 'web1', value: 'example.com' })
    world.addNode('intent', { id: 'i1' })
    world.addNode('intent', { id: 'i2' })
    assert.deepEqual(world.addEdge('targets', 'i1', 'web1'), { type: 'targets', from: 'i1', to: 'web1' })  // to 指向资产图
    assert.deepEqual(world.outgoing('i1', 'targets'), ['web1'])
    assert.deepEqual(world.children('i1'), [])                     // 跨图的 to 在本图取不到值：跳过
    assert.equal(assets.readNode('asset', 'web1')?.value, 'example.com')   // 资产详情去资产图拿
    assert.throws(() => world.addEdge('targets', 'web1', 'i1'))    // from 端必须是本图的 intent
    assert.throws(() => world.addEdge('targets', 'i1', 'i2'))      // to 端在本图时类型必须对
})

test('graph：outgoing / incoming / parents / removeEdge', () => {
    const world = store.graph('t-graph-traverse', {
        scope: 'task',
        nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) },
        edges: { prereq: { from: 'intent', to: 'intent' } },
    })
    for (const id of ['scan', 'brute', 'login']) world.addNode('intent', { id, status: 'pending' })
    world.addEdge('prereq', 'brute', 'scan')     // brute 依赖 scan
    world.addEdge('prereq', 'login', 'scan')
    assert.deepEqual(world.outgoing('brute', 'prereq'), ['scan'])
    assert.deepEqual(world.incoming('scan', 'prereq'), ['brute', 'login'])
    assert.deepEqual(world.parents('scan', 'prereq').map(n => n.id), ['brute', 'login'])
    assert.deepEqual(world.children('scan'), [])                     // scan 没有出边
    world.removeEdge('prereq', 'brute', 'scan')
    assert.deepEqual(world.incoming('scan', 'prereq'), ['login'])
    world.removeEdge('prereq', 'login', 'scan')
    assert.deepEqual(world.incoming('scan', 'prereq'), [])             // 修到空：邻接表条目直接删掉，不留空数组残留
    world.removeEdge('prereq', 'ghost', 'scan')                       // 没有这条边：安静返回
})

test('graph：ready = prereq 指向的节点全 done（或没有 prereq）', () => {
    const world = store.graph('t-graph-ready', {
        scope: 'task',
        nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) },
        edges: { prereq: { from: 'intent', to: 'intent' } },
    })
    world.addNode('intent', { id: 'scan', status: 'pending' })
    world.addNode('intent', { id: 'brute', status: 'pending' })
    world.addNode('intent', { id: 'loot', status: 'pending' })
    world.addEdge('prereq', 'brute', 'scan')
    assert.deepEqual(world.ready('intent', { edge: 'prereq' }).map(n => n.id).sort(), ['loot', 'scan'])   // brute 在等 scan
    world.updateNode('intent', 'scan', { status: 'done' })
    assert.deepEqual(world.ready('intent', { edge: 'prereq' }).map(n => n.id).sort(), ['brute', 'loot', 'scan'])
})

test('graph：ready 的 edge 必填；field / value 可换（非 prereq 图）', () => {
    const world = store.graph('t-graph-ready-opts', {
        scope: 'task',
        nodes: { task: z.object({ id: z.string(), state: z.enum(['open', 'closed']) }) },
        edges: { blocks: { from: 'task', to: 'task' } },
    })
    world.addNode('task', { id: 'a', state: 'open' })
    world.addNode('task', { id: 'b', state: 'open' })
    world.addNode('task', { id: 'c', state: 'open' })
    world.addEdge('blocks', 'a', 'b')     // a 被 b 挡着
    world.addEdge('blocks', 'b', 'c')     // b 被 c 挡着
    // 换 edge / field / value：c 没出边先 ready；b 等 c 关闭；a 等 b 关闭
    const ready = () => world.ready('task', { edge: 'blocks', field: 'state', value: 'closed' }).map(n => n.id).sort()
    assert.deepEqual(ready(), ['c'])
    world.updateNode('task', 'c', { state: 'closed' })
    assert.deepEqual(ready(), ['b', 'c'])
    world.updateNode('task', 'b', { state: 'closed' })
    assert.deepEqual(ready(), ['a', 'b', 'c'])
})

test('graph：subgraph 沿出边递归且容忍环；query / snapshot', () => {
    const world = store.graph('t-graph-sub', {
        scope: 'task',
        nodes: { asset: z.object({ id: z.string() }) },
        edges: { parentOf: { from: 'asset', to: 'asset' } },
    })
    for (const id of ['root', 'mid', 'leaf', 'cycle-a', 'cycle-b']) world.addNode('asset', { id })
    world.addEdge('parentOf', 'root', 'mid')
    world.addEdge('parentOf', 'mid', 'leaf')
    world.addEdge('parentOf', 'cycle-a', 'cycle-b')
    world.addEdge('parentOf', 'cycle-b', 'cycle-a')     // 环：seen 防死循环
    const sub = world.subgraph('root')
    assert.deepEqual(sub.nodes.map(n => n.id).sort(), ['leaf', 'mid', 'root'])
    assert.equal(sub.edges.length, 2)
    assert.equal(world.subgraph('cycle-a').nodes.length, 2)
    assert.equal(world.query({ node: 'asset' }).length, 5)               // 按类型查走 query({ node })
    assert.deepEqual(world.query({ where: v => v.id === 'leaf' }).map(n => n.id), ['leaf'])
    assert.equal(world.snapshot().nodes.length, 5)
    assert.equal(world.snapshot().edges.length, 4)                       // 具体形状：4 条边原样在快照里
})

test('graph：持久化 round-trip——读进程水合后邻接表重建，遍历 / ready 都真', () => {
    const disk = new Map<string, unknown>()
    useBackend({ load: key => disk.get(key), save: (key, value) => disk.set(key, value) })
    const graphOpts = {
        scope: 'task' as const,
        nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) },
        edges: { prereq: { from: 'intent', to: 'intent' } },
    }
    // 写进程：建图落盘（addNode / addEdge 每次 persist 整图，含节点类型名和全部边）
    const writer = store.graph('t-graph-round-w', graphOpts)
    writer.addNode('intent', { id: 'scan', status: 'pending' })
    writer.addNode('intent', { id: 'brute', status: 'pending' })
    writer.addNode('intent', { id: 'loot', status: 'pending' })
    writer.addEdge('prereq', 'brute', 'scan')
    writer.addEdge('prereq', 'loot', 'scan')
    // 读进程模拟：注册表按 name+scope 缓存状态，同进程里只有没建过的名字才走水合——
    // 把写进程落盘的整图原样搬到读进程的 key 上，读进程从盘上读回。
    disk.set('graph/t-graph-round-r@task', disk.get('graph/t-graph-round-w@task'))
    const reader = store.graph('t-graph-round-r', graphOpts)
    // 邻接表水合重建：出 / 入 / 子 / 父都真（空邻接表时这些全是空结果）
    assert.deepEqual(reader.outgoing('brute', 'prereq'), ['scan'])
    assert.deepEqual(reader.incoming('scan', 'prereq'), ['brute', 'loot'])
    assert.deepEqual(reader.parents('scan', 'prereq').map(n => n.id).sort(), ['brute', 'loot'])
    assert.deepEqual(reader.children('scan'), [])                     // scan 没有出边
    // ready 不 vacuous：brute / loot 的 prereq（scan）还 pending，只有没有 prereq 出边的 scan 自己 ready
    //（邻接表空的话 every 对空数组恒真，三个节点会全部 ready）
    assert.deepEqual(reader.ready('intent', { edge: 'prereq' }).map(n => n.id), ['scan'])
    assert.deepEqual(reader.subgraph('brute').nodes.map(n => n.id).sort(), ['brute', 'scan'])
    assert.equal(reader.query({ node: 'intent' }).length, 3)
    assert.equal(reader.snapshot().edges.length, 2)
})

test('scope：同名同 scope 是同一个 store，不同 scope 是不同 store', () => {
    const first = store.json('t-scope-shared', { scope: 'task', default: 0 })
    const second = store.json('t-scope-shared', { scope: 'task' })
    first.save(42)
    assert.equal(second.load(), 42)                       // 同一份状态
    const elsewhere = store.json('t-scope-shared', { scope: 'global', default: 0 })
    assert.equal(elsewhere.load(), 0)                      // 不同 scope：不同 store
    const otherName = store.json('t-scope-other', { scope: 'task' })
    assert.equal(otherName.load(), undefined)              // 不同名字：不同 store
})

test('onChange：store 变更通知订阅者，off 之后不再通知', () => {
    const done = store.json('t-store-change', { scope: 'task' })
    const seen: unknown[] = []
    const off = done.onChange(value => { seen.push(value) })
    done.save(1)
    done.save(2)
    off()
    done.save(3)
    assert.deepEqual(seen, [1, 2])
})

test('useBackend：写入走换上的后端，key 是 kind/name@scope', () => {
    const written: [string, unknown][] = []
    useBackend({ load: key => undefined, save: (key, value) => { written.push([key, value]) } })
    store.json('t-backend', { scope: 'global' }).save({ theme: 'dark' })
    store.queue('t-backend-q', { scope: 'task' }).push('job')
    assert.deepEqual(written, [
        ['json/t-backend@global', { hasValue: true, value: { theme: 'dark' } }],   // json 存信封：hasValue 标记要活过进程
        ['queue/t-backend-q@task', ['job']],                                        // queue 存裸值
    ])
})

test('useBackend：round-trip——第一次创建从后端读回；换后端存量不迁移、新写入走新后端', () => {
    // 盘上预置 json 信封：后端存的是 { hasValue, value }，不是裸值
    const disk = new Map<string, unknown>([['json/t-backend-round@global', { hasValue: true, value: 'preloaded' }]])
    useBackend({ load: key => disk.get(key), save: (key, value) => { disk.set(key, value) } })
    // 第一次创建从后端读回：load 是后端信封里的值，不是 undefined
    assert.equal(store.json('t-backend-round', { scope: 'global' }).load(), 'preloaded')
    // 换到另一个空后端：存量状态不再读后端（不迁移），新写入只走新后端
    const other = new Map<string, unknown>()
    useBackend({ load: key => other.get(key), save: (key, value) => { other.set(key, value) } })
    store.json('t-backend-round', { scope: 'global' }).save('after')
    assert.equal(store.json('t-backend-round', { scope: 'global' }).load(), 'after')   // 存量：状态留在内存
    assert.deepEqual([...other.values()], [{ hasValue: true, value: 'after' }])        // 新写入走新后端（信封形）
    assert.deepEqual(disk.get('json/t-backend-round@global'), { hasValue: true, value: 'preloaded' })   // 旧后端原样：存量没迁过去
})

test('json：save(undefined) 的 hasValue 活过持久化——读进程 load 仍是 undefined，不落 default', () => {
    // 模拟两个进程：写进程 save(undefined) 落盘退出；读进程（本进程从没创建过的名字）从盘上读回
    const disk = new Map<string, unknown>([['json/t-json-undef-cross@global', { hasValue: true, value: undefined }]])
    useBackend({ load: key => disk.get(key), save: (key, value) => { disk.set(key, value) } })
    // 读进程：读回信封，hasValue 是 true → load 给 undefined 不落 default（裸值带不过这个标记）
    const reader = store.json<number | undefined>('t-json-undef-cross', { scope: 'global', default: 7 })
    assert.equal(reader.load(), undefined)
    // 写端同一形状：save(undefined) 往后端写信封 { hasValue: true, value: undefined }
    store.json<number | undefined>('t-json-undef-cross-write', { scope: 'global', default: 7 }).save(undefined)
    assert.deepEqual(disk.get('json/t-json-undef-cross-write@global'), { hasValue: true, value: undefined })
})

test('graph：结构快照 snapshot() 就是 { nodes, edges }', () => {
    const world = store.graph('t-graph-snapshot-only', {
        scope: 'task', nodes: { asset: z.object({ id: z.string() }) }
    })
    world.addNode('asset', { id: 'a1' })
    assert.equal('all' in world, false, '结构快照只有 snapshot()')
    assert.deepEqual(world.snapshot(), { nodes: [{ id: 'a1' }], edges: [] })
})

test('queue：END 哨兵唤醒所有阻塞的 worker（ARTEX endShift 收工形状）', async () => {
    // take 空队列是阻塞等待（不是返回 undefined），worker 没法靠"取到空"退出——
    // 所以派完工的一方要发 END 哨兵，每个 worker 一个；worker 取到 END 就收工。
    const frontier = store.queue<string>('t-queue-end-sentinel', { scope: 'task' })
    frontier.pushAll(['i1', 'END', 'END', 'END'])
    const taken: string[] = []
    await Promise.all([0, 1, 2].map(async () => {
        for (;;) {
            const id = await frontier.take()     // 空队列阻塞等；这里哨兵够分（4 条给 3 个 worker），取不到空
            taken.push(id)
            if (id === 'END') return
        }
    }))
    assert.deepEqual(taken.sort(), ['END', 'END', 'END', 'i1'])
    assert.equal(frontier.empty(), true)
})

test('queue 跨 flow：A 挂起 take、B push 唤醒——take op 落进 B 的 IR，B deserialize 不炸', async () => {
    // 回归点：句柄捕获的是节点声明不是建句柄那个 flow 的节点 id。A 的 queue 节点是 n2（json n1 之后），
    // B 的会话从头编号（queue = n1）；B 的 push 唤醒 A 挂起的等待者时，take op 必须落进 B 的 n1。
    // 旧实现把 A 的 n2 拽进 B 的 IR——deserialize 时 validateIR 报「引用的 store 节点 n2 不存在」。
    let taken: string | undefined
    const a = flow('t-cross-a', async () => {
        const flag = store.json('t-cross-flag', { scope: 'task' })   // A IR n1：json store 节点
        const q = store.queue<string>('t-cross-q', { scope: 'task' })  // A IR n2：queue store 节点；take 在它上空队列挂起
        void q.take().then(value => { taken = value })                // 挂起的等待者：等 B 的 push 唤醒
        flag.save(1)                                                  // A IR n3：save op
        return 'a-done'
    })
    await a.run()
    const b = flow('t-cross-b', async () => {
        const q = store.queue<string>('t-cross-q', { scope: 'task' })  // B IR n1：B 自己的 store 节点（同名同 scope 共享状态）
        q.push('y')                                                   // B IR n2：push op；wake 同步记 n3 take op
        return 'b-done'
    })
    await b.run()
    assert.equal(taken, 'y')                                          // A 的等待者被 B 的 push 唤醒
    const restored = blueprint.deserialize(b.serialize())             // 旧代码在这炸：take op 指向 A 的 n2，B 的 IR 里没有
    assert.equal(restored.name, 't-cross-b')
})
