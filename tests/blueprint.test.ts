/*
 blueprint 测试：serialize / deserialize / toGraph / run 三合一 + 重放引擎。
 重放要真发模型请求：用 helpers 的 mockServer（本地 HTTP，OpenAI chat 协议）——
 字符串 model + baseURL 活得过 JSON，重放出来的 agent.run 真的打请求。
 等时机用确定信号（Stop 计数等），不用 sleep 赌时间；负向断言除外——
 「之后不再发生」只能等一段再数来证明。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { agent, flow, store, when, spawn, repeat, ask, blueprint, Agent, IR_VERSION } from '../src/index.js'
import type { BlueprintIR, IRNode, GraphEdgeRecord } from '../src/index.js'
import { resetTestIsolation, mockServer, serverModel, script, modelOf, sleep, waitFor, lastAnswer } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

test('serialize：JSON IR 带 kind / version / name / nodes / edges', async () => {
    const { model } = script([{ text: 'x' }])
    const f = flow('bp-basic', async context => (await agent('worker').model(modelOf(model)).run(context.input)).text)
    await f.run('go')
    const ir: BlueprintIR = JSON.parse(f.serialize())                // serialize 出 JSON 字符串，parse 成 IR 断言
    assert.equal(ir.kind, 'blueprint')                               // kind 判别：deserialize 白名单的第一关
    assert.equal(ir.version, IR_VERSION)                             // IR 版本号：和 src/index.ts 的单一 const 一致
    assert.equal(ir.name, 'bp-basic')                                // flow 名原样进 IR
    assert.ok(Array.isArray(ir.nodes) && ir.nodes.length > 0)        // agent 和 run 都记成了节点
    assert.ok(Array.isArray(ir.edges))                               // edges 数组恒在（这个例子是空的）
})

test('deserialize：round-trip IR 一致；非蓝图 JSON 拒绝', async () => {
    const { model } = script([{ text: 'x' }])
    const f = flow('bp-round', async context => (await agent('w').model(modelOf(model)).run(context.input)).text)
    await f.run('go')
    const restored = blueprint.deserialize(f.serialize())
    assert.deepEqual(restored.ir, JSON.parse(f.serialize()))
    const notBp = `{"kind":"nope","version":${IR_VERSION},"name":"x","nodes":[],"edges":[]}`
    assert.throws(() => blueprint.deserialize(notBp), /IR 校验失败/)
    const wrongVersion = `{"kind":"blueprint","version":${IR_VERSION + 1},"name":"x","nodes":[],"edges":[]}`
    assert.throws(() => blueprint.deserialize(wrongVersion), /IR 校验失败/)
    assert.throws(() => blueprint.deserialize('not json'), SyntaxError)
})

test('toGraph：节点带人话标签，边带 source / target / kind，params 带 name 和 version', async () => {
    const { model } = script([{ text: 'g' }])
    const f = flow('bp-viz', async context => {
        const flag = store.json('t-bp-viz-flag', { scope: 'task', default: false })
        const worker = agent('worker').model(modelOf(model))
        const answer = await worker.run(context.input)
        flag.save(true)
        const kids = spawn(2, async () => worker.run('kid'), { limit: 1 })   // 同一实例一次只跑一件事（core 契约），limit 1 串行
        await Promise.all(kids.map(k => k.promise))
        await repeat(async () => 'r', { times: 3 })
        return answer.text
    })
    await f.run('go')
    const graph = f.toGraph()
    assert.deepEqual(graph.params, { name: 'bp-viz', version: IR_VERSION })
    const labelOf = (kind: string) => graph.nodes.find(n => n.kind === kind)?.label
    assert.equal(labelOf('store'), 'store:t-bp-viz-flag')               // store 标签：基名（scope 在 IR 里另记一个字段）
    assert.equal(labelOf('agent'), 'worker')
    assert.equal(labelOf('run'), 'run:worker')
    assert.equal(labelOf('op'), 'save:t-bp-viz-flag')         // op 标签：操作名:store 名（toGraph 扫 store 节点把流水号 id 换回名字）
    assert.equal(labelOf('spawn'), 'spawn×2')
    assert.equal(labelOf('repeat'), 'repeat×3')
    assert.ok(graph.nodes.every(n => n.id && n.data))         // 每个节点带 IR 原文
    assert.ok(graph.edges.every(e => e.source && e.target && e.kind))
    assert.ok(graph.edges.some(e => e.kind === 'ref'))
})

test('blueprint 命名空间：手写字面 IR 走同一条 run / serialize / toGraph 路径', async () => {
    const server = await mockServer([{ text: 'literal' }])
    try {
        const ir = {
            kind: 'blueprint', version: IR_VERSION, name: 'hand',
            nodes: [
                { id: 'a1', kind: 'agent', spec: { name: 'worker', model: serverModel(server.baseURL) } },
                { id: 'r1', kind: 'run', agent: 'worker', input: 'direct-run' },
            ],
            edges: [{ from: 'r1', to: 'a1', kind: 'ref' }],
        } as BlueprintIR        // 字面就是完整 IR 形状：cast 给 blueprint.run，入口 validateIR 会再校验
        const result = lastAnswer(await blueprint.run(ir))
        assert.equal(result.text, 'literal')                                   // 重放真打了请求
        assert.match(JSON.stringify(server.requests[0]), /direct-run/)         // 记录的 input 进了请求
        assert.equal(JSON.parse(blueprint.serialize(ir)).name, 'hand')
        assert.equal(blueprint.toGraph(ir).params.name, 'hand')
        assert.equal(blueprint.toGraph(JSON.stringify(ir)).params.name, 'hand')   // JSON 字符串也收
    } finally {
        await server.close()
    }
})

test('重放：run 节点真再发请求，op 按记录重跑，返回是最后一个 run / op 产出', async () => {
    const server = await mockServer([{ text: 'original' }, { text: 'replayed' }])
    try {
        const f = flow('bp-replay', async context => {
            const jobs = store.queue('t-bp-replay-q', { scope: 'task' })
            const worker = agent('worker').model(serverModel(server.baseURL)).system('w')
            jobs.push('payload')
            const answer = await worker.run(context.input)
            return answer.text
        })
        assert.equal(await f.run('first-input'), 'original')
        assert.equal(store.queue('t-bp-replay-q', { scope: 'task' }).size(), 1)

        const restored = blueprint.deserialize(f.serialize())
        const result = lastAnswer(await restored.run('second-input'))
        assert.equal(result.text, 'replayed')                                   // 重放真又问了一遍模型
        assert.equal(result.reason, 'no-tool')
        // run 节点用记录的 input（node.input ?? flow input，重放确定性）
        assert.match(JSON.stringify(server.requests[1]), /first-input/)
        // op push 重放了：队列里多一份 payload（重放和活 flow 共享同一份 name+scope 注册表）
        assert.equal(store.queue('t-bp-replay-q', { scope: 'task' }).size(), 2)
    } finally {
        await server.close()
    }
})

test('重放：json save / log append / graph addNode + addEdge 都重跑（数组形 op 按参数展开）', async () => {
    const f = flow('bp-ops', async () => {
        const flag = store.json('t-bp-ops-flag', { scope: 'task', default: 'off' })
        const trace = store.log('t-bp-ops-log', { scope: 'task' })
        const world = store.graph('t-bp-ops-graph', {
            scope: 'task',
            nodes: { asset: z.object({ id: z.string(), value: z.string() }) },
            edges: { parentOf: { from: 'asset', to: 'asset' } },
        })
        flag.save('on')
        trace.append({ text: 'logged' })
        world.addNode('asset', { id: 'root', value: 'example.com' })
        world.addNode('asset', { id: 'www', value: 'www.example.com' })
        world.addEdge('parentOf', 'www', 'root')
        return 'done'
    })
    await f.run('go')
    const restored = blueprint.deserialize(f.serialize())
    const result = await restored.run() as GraphEdgeRecord   // 重放结果是 unknown：最后一个 op 的产出是 addEdge 的记录
    // 重放返回 = 最后一个 op 的产出：addEdge 的记录
    assert.deepEqual(result, { type: 'parentOf', from: 'www', to: 'root' })
    // 重放写进同一份注册表：活句柄直接看到
    assert.equal(store.json('t-bp-ops-flag', { scope: 'task' }).load(), 'on')
    // append 重放：复用原 id（op 记 [{id, value}]，重放把 ids 回喂），value 是原对象不是包装壳
    const trace = store.log<{ text: string }>('t-bp-ops-log', { scope: 'task' })
    assert.equal(trace.snapshot().length, 2)                         // 原本 1 + 重放 1
    const [original] = trace.snapshot()
    const replayed = trace.snapshot()[1]
    assert.equal(replayed.id, original.id)                       // 重放条目 id === 原 id
    assert.deepEqual(replayed.value, { text: 'logged' })         // value 是原对象，不是 {id, value} 包装壳
    trace.update(original.id, { text: 'logged-updated' })        // update(原 id) 命中
    assert.equal(trace.read(original.id)?.value.text, 'logged-updated')
    const graph = store.graph('t-bp-ops-graph', {
        scope: 'task', nodes: { asset: z.object({ id: z.string(), value: z.string() }) }
    })
    assert.equal(graph.snapshot().nodes.length, 2)
    assert.equal(graph.snapshot().edges.length, 2)                                // 同一条边重放又加了一次（store 不去重）
})

test('重放：when store 源按节点 id 重订阅；重复 run 取消旧订阅不翻倍；cancelSubscriptions 手动收', async () => {
    const server = await mockServer([{ text: 'wake-1' }, { text: 'wake-2' }, { text: 'wake-3' }])
    // Stop 事件是 run 收尾的确定信号：等 Stop 数符合预期再收服务，不用 sleep 赌时间
    // （并行负载下 sleep 赌不过来的时候，close 打断在飞的响应 → ECONNRESET → agent-core 无限重试挂进程）
    const stops: unknown[] = []
    const hStop = when('Stop', { run: e => { stops.push(e) } })
    try {
        const f = flow('bp-when', async context => {
            const done = store.json('t-bp-when-flag', { scope: 'task', default: 'idle' })
            const worker = agent('worker').model(serverModel(server.baseURL))
            context.warm(worker)                                     // 标 warm：这条 run 由 when 订阅接管驱动，重放跳过
            await worker.run('warm')                             // 跑一轮：agent 节点和 run 节点（warm）进 IR
            when(done, { agent: worker, run: () => {} })         // 原订阅的 run 是闭包，重放后丢成 agent.run(payload)
            return 'flow-done'
        })
        await f.run('go')                                        // 请求 #1：warm
        await waitFor(() => stops.length === 1)                  // warm run 收尾
        const restored = blueprint.deserialize(f.serialize())
        await restored.run()                                    // 第一次重放：warm run 跳过，建订阅 A
        const flag = store.json('t-bp-when-flag', { scope: 'task' })
        flag.save('ping-1')
        await waitFor(() => stops.length === 2)                  // ping-1 唤醒的 run 收尾
        assert.match(JSON.stringify(server.requests[1]), /ping-1/)   // 重订阅被变更唤醒，payload 就是新值

        await restored.run()                                    // 第二次重放：先取消 A 再订阅 B；warm 依旧不重跑
        flag.save('ping-2')
        await waitFor(() => stops.length === 3)
        assert.equal(server.requests.length, 3)                 // 没翻倍：只有 B 在响应

        restored.cancelSubscriptions()                          // 手动取消：save 不再唤醒
        flag.save('ping-3')
        await sleep(100)
        assert.equal(stops.length, 3)
    } finally {
        hStop.cancel()
        await server.close()
    }
})

test('重放：when initial——重放立刻用当前值跑一轮，不等下次变更', async () => {
    const server = await mockServer([{ text: 'warm' }, { text: 'initial-fired' }])
    try {
        const f = flow('bp-when-initial', async context => {
            const flag = store.json('t-bp-when-initial', { scope: 'task', default: 'off' })
            const worker = agent('worker').model(serverModel(server.baseURL))
            context.warm(worker)
            await worker.run('warm')                                        // 请求 #1
            when(flag, { agent: worker, initial: true, run: () => {} })     // initial：立刻用当前值跑一轮（这里是空 run）
            return 'ok'
        })
        await f.run('go')
        assert.equal(server.requests.length, 1)                             // 只有 warm：原订阅的 initial 跑的是空 run（闭包不进 IR）
        const restored = blueprint.deserialize(f.serialize())
        await restored.run()                                    // 重放：warm run 跳过，initial 用 agent.run(当前值) 驱动
        await waitFor(() => server.requests.length === 2)
        assert.match(JSON.stringify(server.requests[1]), /off/) // initial 的 payload 是 json 当前值（default 'off'）
        restored.cancelSubscriptions()
    } finally {
        await server.close()
    }
})

test('重放：when 事件源重订阅回总线带 agent 过滤——只有记录 agent 实例自己的 emit 唤醒它', async () => {
    const server = await mockServer([
        { text: 'warm' },                                        // 原 flow 那轮：文字回复，正常收尾
        { calls: [{ name: 'boom', input: { x: 'go' } }] },       // 重放 run 节点：模型调 boom → 规则 deny
        { text: 'settled' },                                     // deny 结果回给模型 → 文字收尾 → run 因 denials 抛 NonRetryable
    ])
    try {
        const f = flow('bp-when-event-agent', async context => {
            const worker = agent('worker')
                .model(serverModel(server.baseURL))
                .permissions({ rules: [{ action: 'boom', resource: 'go', effect: 'deny' }] })
                .use({
                    name: 'boom', description: 'deny 演示',
                    parameters: z.object({ x: z.string() }), run: () => ({ denied: true }),
                })
            // 事件源 + agent 过滤：只认这个 instance 的 emit；when 在 run 前，重放先订阅再重跑
            when('StopFailure', { agent: worker, run: () => {} })
            await worker.run('warm').catch(() => {})             // 原阶段：请求 #1 文字收尾，Stop 没人听
            return 'ok'
        })
        await f.run('go')
        const restored = blueprint.deserialize(f.serialize())
        // 重放：when 先订阅（agent = 重放建的实例），run 节点重跑 → 请求 #2 调 boom 被 deny → 请求 #3 文字收尾
        // → send 返回后 run 抛 NonRetryable → StopFailure emit → 重放的订阅醒 → agent.run(payload) → 请求 #4。
        // 唤醒的 run 收尾发 Stop：订阅在 StopFailure 上，不成环。
        await assert.rejects(restored.run(), /permissions denied/)
        assert.equal(server.requests.length, 4)
        // StopFailure 的载荷（{ reason }）进了唤醒的请求：最后一条 user 消息就是它（JSON.stringify 整包会双重转义，取消息原文断言）
        const wakeMessages = (server.requests[3] as { messages: { role: string; content?: unknown }[] }).messages
        assert.match(String(wakeMessages.at(-1)?.content), /"reason"/)
        // 别的 instance 的 emit：agent 过滤拦住（重放的订阅只认重放实例，原 flow 订阅只认原实例）
        const notifier = agent('notifier')
        await notifier.emit('StopFailure', { reason: '别的实例' })
        await sleep(120)
        assert.equal(server.requests.length, 4)                  // 没醒
        restored.cancelSubscriptions()
    } finally {
        await server.close()
    }
})

test('重放：无 agent 的 when 节点抛清晰错——run 是闭包进不了 JSON，没 agent 就没驱动者', async () => {
    // withAgent 决定 IR 里有没有 agent 节点和 when.agent：有 → 重订阅靠 agent.run(payload) 驱动；无 → 重放抛错。
    const irOf = (withAgent: boolean) => ({
        kind: 'blueprint', version: IR_VERSION, name: 'when-agent-required',
        nodes: [
            { id: 's1', kind: 'store', type: 'json', name: `t-bp-wna-${withAgent}`, scope: 'task' },
            ...(withAgent ? [{ id: 'a1', kind: 'agent', spec: { name: 'worker' } }] : []),
            { id: 'w1', kind: 'when', source: { store: 's1' }, ...(withAgent ? { agent: 'worker' } : {}) },
        ],
        edges: [],
    })
    const withAgent = blueprint.deserialize(JSON.stringify(irOf(true)))
    await withAgent.run()                                    // 有 agent：重订阅不抛
    withAgent.cancelSubscriptions()
    await assert.rejects(() => blueprint.run(JSON.stringify(irOf(false))), /没有记 agent/)   // 无 agent：清晰抛错
})

test('when matcher：flow 内 RegExp 进不了 IR 记录端直接抛；字符串 matcher 原样记进 IR 并重放重订阅', async () => {
    // RegExp 是闭包进不了 JSON：记录端抛错，重放不静默丢
    const bad = flow('bp-matcher-re', async () => {
        when('Notification', { matcher: /git/, run: () => {} })
        return 'ok'
    })
    await assert.rejects(() => bad.run('go'), /RegExp matcher/)
    // 字符串 matcher（通配符）：原样记进 IR；重放按它重订阅，subject 命中唤醒 agent。
    // 事件选 StopFailure（run 收尾后才发）：send 进行中的事件（PermissionDenied）唤醒时，
    // 唤醒的 agent.run 会排在同实例 send 的后面（core send 单飞），死锁；StopFailure 发出时 send 已结束。
    // StopFailure 载荷的 reason（错误消息）是 subject：matcher 'permissions*' 命中它。
    // when 在 run 前：重放先订阅再重跑 run 节点，run 的 StopFailure 才有人听。
    const server = await mockServer([
        { calls: [{ name: 'git', input: { x: 'go' } }] },          // 原阶段 #1：调 git（输入 go）→ 命中 scoped deny
        { text: 'settled' },                                       // deny 结果回给模型 → 文字收尾 → run 因 denials 抛 NonRetryable
        { calls: [{ name: 'git', input: { x: 'go' } }] },          // 重放 run 节点 #3：再调 git → 再 deny
        { text: 'settled' },                                       // 重放 run 节点的收尾和唤醒的 run 都吃这步（用完一直重复）
    ])
    try {
        const f = flow('bp-matcher-str', async context => {
            const worker = agent('worker')
                .model(serverModel(server.baseURL))
                // scoped deny（resource 不是 '*'）：工具留在可见列表里，core 才发 tool-approve；
                // bare deny 会把工具从 context 移除，模型调它直接判"工具调用无效"，approve 都不发。
                .permissions({ rules: [{ action: 'git', resource: 'go', effect: 'deny' }] })
                .use({
                    name: 'git', description: 'git 演示',
                    parameters: z.object({ x: z.string() }), run: () => ({ ok: true }),
                })
            when('StopFailure', { agent: worker, matcher: 'permissions*', run: () => {} })   // 字符串 matcher 原样进 IR
            await worker.run('warm').catch(() => {})               // deny → run 抛 NonRetryable：body 接住，run 节点照进 IR
            return 'ok'
        })
        await f.run('go')
        const ir: BlueprintIR = JSON.parse(f.serialize())
        const whenNode = ir.nodes.find((n): n is Extract<IRNode, { kind: 'when' }> => n.kind === 'when')
        assert.equal(whenNode?.matcher, 'permissions*')            // 字符串 matcher 原样进 IR
        const restored = blueprint.deserialize(f.serialize())
        // 重放：when 先重订阅（agent = 重放实例），run 节点重跑 → #3 git deny → #4 settled 收尾 →
        // run 因 denials 抛 NonRetryable → StopFailure { reason }，'permissions denied: …'
        // 命中 matcher 'permissions*' → 唤醒 agent.run(payload) → #5 settled 收尾。
        // 唤醒的 run 成功收尾发 Stop：订阅在 StopFailure 上，不成环。
        await assert.rejects(restored.run(), /permissions denied/)
        // 原阶段 2 笔（#1 git deny → #2 settled）+ 重放 3 笔（#3 git deny → #4 settled → #5 唤醒）
        assert.equal(server.requests.length, 5)
        // StopFailure 的载荷（reason）进了唤醒的请求：最后一条 user 消息就是它
        const wakeMessages = (server.requests[4] as { messages: { role: string; content?: unknown }[] }).messages
        assert.match(String(wakeMessages.at(-1)?.content), /"reason":"permissions denied/)
        restored.cancelSubscriptions()
    } finally {
        await server.close()
    }
})

test('重放：when store 源按节点 id 精确解析，同名不同 scope 不拿错图', async () => {
    const server = await mockServer([{ text: 'task-wake' }, { text: 'task-wake-2' }])
    const stops: unknown[] = []
    const hStop = when('Stop', { run: e => { stops.push(e) } })   // Stop = run 收尾的确定信号，替代 sleep 赌时间
    try {
        const f = flow('bp-scope', async context => {
            const taskFlag = store.json('t-bp-scope-flag', { scope: 'task', default: 't' })
            const globalFlag = store.json('t-bp-scope-flag', { scope: 'global', default: 'g' })
            const worker = agent('worker').model(serverModel(server.baseURL))
            context.warm(worker)                                     // 标 warm：重放跳过，两个 when 订阅接管驱动
            await worker.run('warm')                             // 跑一轮：agent 节点和 run 节点（warm）进 IR
            when(taskFlag, { agent: worker, run: () => {} })
            when(globalFlag, { agent: worker, run: () => {} })
            return 'ok'
        })
        await f.run('go')                                        // 请求 #1：warm
        await waitFor(() => stops.length === 1)
        const restored = blueprint.deserialize(f.serialize())
        await restored.run()                                    // 重放：warm run 跳过，两个 when 重订阅
        const ir = restored.ir
        const whenNodes = ir.nodes.filter((n): n is Extract<IRNode, { kind: 'when' }> => n.kind === 'when')
        const whenSource = (n: Extract<IRNode, { kind: 'when' }>) =>
            typeof n.source === 'string' ? n.source : n.source.store
        assert.notEqual(whenSource(whenNodes[0]), whenSource(whenNodes[1]))   // 两个 when 指向不同 store（qualified 名天然唯一）
        // store 节点记基名 + scope 两个字段；when.source.store 记 qualified 名（基名@scope，store.ts qualify 同一拼法）：
        // 直接断言拼接结果，重放的 resolveStore 按它解析回节点。
        assert.equal(whenSource(whenNodes[0]), 't-bp-scope-flag@task')
        assert.equal(whenSource(whenNodes[1]), 't-bp-scope-flag@global')
        // 存 task 那份：只有绑 task 的订阅醒（原 flow 订阅是空跑，不计请求）
        store.json('t-bp-scope-flag', { scope: 'task' }).save('t-ping')
        await waitFor(() => stops.length === 2)                  // t-ping 唤醒的 run 收尾
        assert.match(JSON.stringify(server.requests[1]), /t-ping/)
        assert.equal(server.requests.length, 2)                 // global 那份没动：不醒
        restored.cancelSubscriptions()
    } finally {
        hStop.cancel()
        await server.close()
    }
})

test('重放：ask 节点靠记录的 default / timeout 落地（schema 是闭包，passthrough）', async () => {
    const ir = {
        kind: 'blueprint', version: IR_VERSION, name: 'ask-replay',
        nodes: [{ id: 'q1', kind: 'ask', prompt: 'Continue?', default: { ok: true }, timeout: 20 }],
        edges: [],
    } as BlueprintIR        // 字面就是完整 IR 形状：cast 给 blueprint.run，入口 validateIR 会再校验
    const started = Date.now()
    const result = await blueprint.run(ir)
    assert.deepEqual(result, { ok: true })
    assert.ok(Date.now() - started >= 19)                       // timeout 真的等到了
})

test('重放：ask 的 comment / event 原样记——serialize → deserialize → run 后卡片语义不静默变', async () => {
    const cards: unknown[] = []
    const elicitation: unknown[] = []
    const hReq = when('PermissionRequest', { run: card => { cards.push(card) } })
    const hEli = when('Elicitation', { run: card => { elicitation.push(card) } })
    try {
        const f = flow('bp-ask-card', async () =>
            ask('允许 Bash？', z.object({ choice: z.enum(['once', 'reject']) }), {
                default: { choice: 'once' as const }, timeout: 20,
                options: ['once', 'reject'], comment: true, event: 'PermissionRequest',
            }))
        assert.deepEqual(await f.run('go'), { choice: 'once' })        // 原调用：timeout 落 default
        assert.equal(cards.length, 1)                                   // 原订阅收到卡片
        cards.length = 0
        const restored = blueprint.deserialize(f.serialize())
        assert.deepEqual(await restored.run(), { choice: 'once' })     // 重放：timeout 落 default
        assert.equal(cards.length, 1)                                   // 重放的卡片也走 PermissionRequest（计数已清零）
        assert.equal(elicitation.length, 0)                             // 没走 Elicitation
        const card = cards[0] as { id: string; prompt: string; options?: string[]; comment?: boolean }
        assert.equal(card.prompt, '允许 Bash？')
        assert.deepEqual(card.options, ['once', 'reject'])
        assert.equal(card.comment, true)                                // comment 活过 serialize → deserialize
    } finally {
        hReq.cancel()
        hEli.cancel()
    }
})

test('source：agent 节点的原始配置原文逐字保留过 serialize / deserialize（Roo mode 例子）', async () => {
    const server = await mockServer([{ text: 'mode ran' }])
    try {
        const source = '---\nslug: code\nrules: .roo/rules-code/*.md\n---\nEveryday coding: edits, file ops.\n'
        const f = flow('bp-source', async context => {
            const mode = Agent.from({ name: 'code', source, model: serverModel(server.baseURL) })
            return (await mode.run(context.input)).text
        })
        await f.run('fix the bug')
        const restored = blueprint.deserialize(f.serialize())
        const agentNode = restored.ir.nodes.find((n): n is Extract<IRNode, { kind: 'agent' }> => n.kind === 'agent')
        assert.ok(agentNode, 'agent 节点在 IR 里')
        assert.equal(agentNode.spec.source, source)              // round-trip 后逐字一致
        const result = lastAnswer(await restored.run())
        assert.equal(result.text, 'mode ran')                    // 重放照跑
    } finally {
        await server.close()
    }
})

test('graph 声明进 IR：节点类型转 JSON Schema，边声明纯数据原样', async () => {
    const f = flow('bp-graph-schema', async () => {
        const world = store.graph('t-bp-gs', {
            scope: 'task',
            nodes: { asset: z.object({ id: z.string(), value: z.string() }) },
            edges: { parentOf: { from: 'asset', to: 'asset' } },
        })
        world.addNode('asset', { id: 'a1', value: 'v1' })
        return 'ok'
    })
    await f.run('go')
    const ir: BlueprintIR = JSON.parse(f.serialize())
    const storeNode = ir.nodes.find((n): n is Extract<IRNode, { kind: 'store' }> => n.kind === 'store')
    assert.ok(storeNode)
    assert.equal(storeNode.type, 'graph')
    assert.equal(storeNode.name, 't-bp-gs')
    // nodes 在 IR 里是 Record<string, unknown>（JSON Schema 原文）：断言时收窄到用到的形状
    const assetSchema = storeNode.nodes?.asset as { properties: { id: { type: string }; value: { type: string } } }
    assert.equal(assetSchema.properties.id.type, 'string')
    assert.equal(assetSchema.properties.value.type, 'string')
    assert.deepEqual(storeNode.edges, { parentOf: { from: 'asset', to: 'asset' } })
})

test('重放：graph 的 passthrough 节点 schema——IR 占位保键（JSON 不丢类型），重放 addNode 不报未声明', async () => {
    const f = flow('bp-graph-passthrough', async () => {
        const world = store.graph('t-bp-gs-passthrough', {
            scope: 'task',
            nodes: { asset: { parse: (value: unknown) => value } },   // passthrough：非 zod 实例，转不成 JSON Schema
        })
        world.addNode('asset', { id: 'a1', value: 'v1' })
        return 'ok'
    })
    await f.run('go')
    const ir: BlueprintIR = JSON.parse(f.serialize())
    const storeNode = ir.nodes.find((n): n is Extract<IRNode, { kind: 'store' }> => n.kind === 'store')
    assert.ok(storeNode, 'store 节点在 IR 里')
    assert.deepEqual(Object.keys(storeNode.nodes ?? {}), ['asset'])   // 占位 true 保住键：JSON.stringify 不丢 undefined 键
    assert.equal(storeNode.nodes?.asset, true)
    // 重放：类型表按 IR 的键建（passthrough parse），addNode op 重放不报「未声明的节点类型」
    const restored = blueprint.deserialize(f.serialize())
    await restored.run()
    const live = store.graph('t-bp-gs-passthrough', { scope: 'task', nodes: { asset: { parse: (value: unknown) => value } } })
    assert.equal(live.readNode('asset', 'a1')?.value, 'v1')          // 原节点 + 重放的 addNode 都在
})

test('重放：spawn / repeat 节点不再展开，子结构按记录顺序线性重放', async () => {
    const replies = ['f1', 'f2', 'f3', 'r1', 'r2', 'r3']
    const server = await mockServer(replies.map(text => ({ text })))
    try {
        const f = flow('bp-fork-replay', async () => {
            const worker = agent('worker').model(serverModel(server.baseURL))
            const kids = spawn(2, async () => worker.run('kid'), { limit: 1 })   // 同一实例一次只跑一件事（core 契约），limit 1 串行
            await Promise.all(kids.map(k => k.promise))
            await repeat(async attempt => worker.run(`attempt-${attempt}`), { times: 2 })
            return 'done'
        })
        await f.run('go')                                        // 3 次 run：kid ×2 + repeat 第一轮（成功即返回）
        assert.equal(server.requests.length, 3)
        const restored = blueprint.deserialize(f.serialize())
        const result = lastAnswer(await restored.run())
        assert.equal(result.text, 'r3')                          // 重放线性再跑 3 个 run 节点，产出是最后一个
        assert.equal(server.requests.length, 6)
    } finally {
        await server.close()
    }
})

test('重放：手写 IR——agent 按 spec.name 引用，op / when 的 store 按节点 id 或 qualified 名解析', async () => {
    const server = await mockServer([{ text: 'by-name' }, { text: 'by-id' }])
    const stops: unknown[] = []
    const hStop = when('Stop', { run: e => { stops.push(e) } })   // Stop = run 收尾的确定信号
    try {
        const ir = {
            kind: 'blueprint', version: IR_VERSION, name: 'hand-ref',
            nodes: [
                { id: 's1', kind: 'store', type: 'json', name: 'hand-flag', scope: 'task', default: 'off' },
                { id: 'a1', kind: 'agent', spec: { name: 'worker', model: serverModel(server.baseURL) } },
                { id: 'o1', kind: 'op', store: 's1', op: 'save', value: 'on' },
                { id: 'w1', kind: 'when', source: { store: 'hand-flag@task' }, agent: 'worker' },   // qualified 名也认
                { id: 'r1', kind: 'run', agent: 'worker', input: 'run-by-name' },
            ],
            edges: [],
        }
        const restored = blueprint.deserialize(JSON.stringify(ir))
        const result = lastAnswer(await restored.run())
        assert.equal(result.text, 'by-name')                                    // run 节点最后，产出是它
        await waitFor(() => stops.length === 1)                                // 这条 run 收尾
        assert.equal(store.json('hand-flag', { scope: 'task' }).load(), 'on')  // op save 重放了
        // when 按 qualified 名重订阅：save 唤醒 agent
        store.json('hand-flag', { scope: 'task' }).save('woken')
        await waitFor(() => stops.length === 2)                                // 唤醒的 run 收尾了再收服务
        assert.match(JSON.stringify(server.requests[1]), /woken/)
        restored.cancelSubscriptions()
    } finally {
        hStop.cancel()
        await server.close()
    }
})

test('重放：take op——push 先进 take 后取，队列回到原样，产出是 take 的返回值', async () => {
    const f = flow('bp-take-replay', async () => {
        const jobs = store.queue('t-bp-take-q', { scope: 'task' })
        jobs.push('payload')
        return await jobs.take()                              // take 也是变更：记 op（消息循环的重放靠它）
    })
    assert.equal(await f.run('go'), 'payload')
    assert.equal(store.queue('t-bp-take-q', { scope: 'task' }).size(), 0)      // 被 take 走了
    const restored = blueprint.deserialize(f.serialize())
    const result = await restored.run()
    assert.equal(result, 'payload')                           // 重放：push 先重跑（队列又有一份），take 再重跑取走它
    assert.equal(store.queue('t-bp-take-q', { scope: 'task' }).size(), 0)      // 回到原样
})

test('重放：run→when→run 交错——没标的 run 重放照跑，context.warm 标的跳过，when 唤醒再触发 run', async () => {
    const server = await mockServer([{ text: 'warm' }, { text: 'second' }])
    const stops: unknown[] = []
    const hStop = when('Stop', { run: e => { stops.push(e) } })   // Stop = run 收尾的确定信号
    try {
        const f = flow('bp-interleave', async context => {
            const flag = store.json('t-bp-interleave-flag', { scope: 'task', default: 'idle' })
            const worker = agent('worker').model(serverModel(server.baseURL))
            await worker.run('warm')                            // 第一条 run 没标：重放照跑
            when(flag, { agent: worker, run: () => {} })        // when 节点在中（引用同一个 agent）
            context.warm(worker)                                    // when 之后标 warm：它的 run 重放跳过（订阅接管驱动）
            await worker.run('second')                          // warm run
            return 'ok'
        })
        await f.run('go')
        assert.equal(server.requests.length, 2)                 // warm + second
        await waitFor(() => stops.length === 2)                 // 两条 run 都收尾

        // IR 顺序真是 run → when → run；warm 标记照记
        const ir: BlueprintIR = JSON.parse(f.serialize())
        const kinds = ir.nodes.map(n => n.kind)
        assert.ok(kinds.indexOf('run') < kinds.indexOf('when') && kinds.indexOf('when') < kinds.lastIndexOf('run'),
            `IR 顺序应为 run→when→run：${kinds.join(',')}`)
        const runNodes = ir.nodes.filter((n): n is Extract<IRNode, { kind: 'run' }> => n.kind === 'run')
        assert.equal(runNodes[0].warm, undefined)                // 第一条没标：照记照重跑
        assert.equal(runNodes[1].warm, true)                     // context.warm 标的：重放跳过

        const restored = blueprint.deserialize(f.serialize())
        await restored.run()                                    // 重放：第一条 run 重跑（请求 #3），warm second 跳过，when 重订阅
        await waitFor(() => stops.length === 3)
        assert.equal(server.requests.length, 3)                 // 只有第一条重跑了
        const flag = store.json('t-bp-interleave-flag', { scope: 'task' })
        flag.save('ping')
        await waitFor(() => stops.length === 4)                 // when 被变更唤醒，run 收尾
        assert.match(JSON.stringify(server.requests[3]), /ping/)
        restored.cancelSubscriptions()
    } finally {
        hStop.cancel()
        await server.close()
    }
})

test('IR 白名单：deserialize 在系统边界校验——未知节点 kind / op / 边 kind / scope / 重复 id / 悬空引用全拒', () => {
    const base = { kind: 'blueprint', version: IR_VERSION, name: 'wl', nodes: [], edges: [] }
    const store1 = { id: 's1', kind: 'store', type: 'json', name: 'a' }
    const reject = (ir: unknown, pattern: RegExp) =>
        assert.throws(() => blueprint.deserialize(JSON.stringify(ir)), pattern)
    // 节点 kind 不在判别联合里
    reject({ ...base, nodes: [{ id: 'x1', kind: 'weird' }] }, /IR 校验失败/)
    // scope 不在枚举里
    reject({ ...base, nodes: [{ ...store1, scope: 'galaxy' }] }, /IR 校验失败/)
    // op 不在十件白名单里
    reject({ ...base, nodes: [store1, { id: 'o1', kind: 'op', store: 's1', op: 'destroy' }] }, /IR 校验失败/)
    // 边 kind 不在 ref / control 里
    reject({ ...base, nodes: [store1], edges: [{ from: 's1', to: 's1', kind: 'data' }] }, /IR 校验失败/)
    // 重复节点 id
    reject({ ...base, nodes: [store1, { id: 's1', kind: 'store', type: 'json', name: 'b' }] }, /重复/)
    // 边端点悬空
    reject({ ...base, nodes: [store1], edges: [{ from: 's1', to: 'ghost', kind: 'ref' }] }, /不存在/)
    // run 引用不存在的 agent
    reject({ ...base, nodes: [{ id: 'r1', kind: 'run', agent: 'nobody' }] }, /不存在/)
    // op 参数个数：addEdge 要三元组（zod tuple 按 op 强制形状和长度）
    const graphStore = { id: 's1', kind: 'store', type: 'graph', name: 'g', nodes: {} }
    const shortArgs = { id: 'o1', kind: 'op', store: 's1', op: 'addEdge', value: ['x', 'y'] }
    reject({ ...base, nodes: [graphStore, shortArgs] }, /IR 校验失败/)
    // 重复 agent 名：spec.name 是 run.agent / when.agent 的引用键，重放先到先得会静默吞掉后一份
    reject({ ...base, nodes: [
        { id: 'a1', kind: 'agent', spec: { name: 'worker' } },
        { id: 'a2', kind: 'agent', spec: { name: 'worker' } },
    ] }, /重复的 agent 名 worker/)
    // op ↔ store 类型对应（OP_DEFS 单一表）：queue 的 push 挂在 log store 上点名
    const logStore = { id: 's2', kind: 'store', type: 'log', name: 'l' }
    const pushOnLog = { id: 'o1', kind: 'op', store: 's2', op: 'push', value: 'x' }
    reject({ ...base, nodes: [logStore, pushOnLog] }, /应引用 queue store/)
})

test('重放：updateNode op——记 [type, id, parse 后的完整节点]，重放展开三参，节点状态一致', async () => {
    const f = flow('bp-update-node', async () => {
        const world = store.graph('t-bp-update-graph', {
            scope: 'task',
            nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) },
        })
        world.addNode('intent', { id: 'i1', status: 'pending' })
        world.updateNode('intent', 'i1', { status: 'done' })
        return 'ok'
    })
    await f.run('go')
    const ir: BlueprintIR = JSON.parse(f.serialize())
    const updateOp = ir.nodes.find((n): n is Extract<IRNode, { kind: 'op' }> =>
        n.kind === 'op' && n.op === 'updateNode')
    assert.ok(updateOp, 'updateNode 记成 op')
    assert.deepEqual(updateOp.value, ['intent', 'i1', { id: 'i1', status: 'done' }])   // 记 parse 后的完整节点：重放合并结果一致
    const restored = blueprint.deserialize(f.serialize())     // IR 白名单要认 updateNode
    await restored.run()
    const live = store.graph('t-bp-update-graph', {
        scope: 'task', nodes: { intent: z.object({ id: z.string(), status: z.enum(['pending', 'done']) }) }
    })
    assert.equal(live.readNode('intent', 'i1')?.status, 'done')
})

test('并发 generation：两个重放同时跑，只有最新一代的 when 订阅存活', async () => {
    const server = await mockServer([{ text: 'gen' }])
    try {
        const ir = {
            kind: 'blueprint', version: IR_VERSION, name: 'gen-race',
            nodes: [
                { id: 's1', kind: 'store', type: 'json', name: 't-bp-gen-flag', scope: 'task', default: 'idle' },
                { id: 'a1', kind: 'agent', spec: { name: 'worker', model: serverModel(server.baseURL) } },
                { id: 'w1', kind: 'when', source: { store: 's1' }, agent: 'worker' },
            ],
            edges: [],
        }
        const restored = blueprint.deserialize(JSON.stringify(ir))
        // 两个重放并发：第二代起跑时取消第一代的订阅；第一代收尾时发现自己代号旧了，也取消自己这批
        await Promise.all([restored.run(), restored.run()])
        const flag = store.json('t-bp-gen-flag', { scope: 'task' })
        flag.save('ping')
        await waitFor(() => server.requests.length === 1)     // 只有最新一代的订阅在响应：一笔请求
        await sleep(150)
        assert.equal(server.requests.length, 1)               // 没翻倍
        restored.cancelSubscriptions()
    } finally {
        await server.close()
    }
})
