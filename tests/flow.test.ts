/*
 flow 记录测试：body 真跑一遍，组合子调用记成 Blueprint IR——
 store 工厂调用（声明进 IR）、agent 实例与 run、spawn / repeat / when / ask 节点、store 变更 op、control / ref 边。
 原生 JS（let / for / Promise.all）留在 runtime；IR 只记结构。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { agent, flow, store, when, spawn, repeat, ask, blueprint } from '../src/index.js'
import type { BlueprintIR, IRNode, SerializedTool } from '../src/index.js'
import { resetTestIsolation, script, modelOf, echo, mockServer, serverModel } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

// byKind：按 kind 过滤 IR 节点并收窄到那个 IRNode 成员（泛型下 filter 的类型谓词不化简，cast 是边界）。
const byKind = <K extends IRNode['kind']>(ir: BlueprintIR, kind: K) =>
    ir.nodes.filter(n => n.kind === kind) as Extract<IRNode, { kind: K }>[]

test('flow：run 真执行 body 并返回它的结果', async () => {
    const { model } = script([{ text: 'hello-back' }])
    const f = flow('greet', async context => {
        const worker = agent('writer').model(modelOf(model))
        const answer = await worker.run(context.input)
        return answer.text
    })
    assert.equal(await f.run('hi'), 'hello-back')
})

test('记录：store 工厂调用成 store 节点——schema 转 JSON Schema、default / scope / graph 声明原样进 IR', async () => {
    const f = flow('rec-store', async () => {
        const trace = store.log('t-flow-rec-log', { scope: 'task', schema: z.object({ text: z.string() }) })
        const done = store.json('t-flow-rec-flag', { scope: 'task', default: false })
        const jobs = store.queue('t-flow-rec-q', { scope: 'global' })
        const world = store.graph('t-flow-rec-graph', {
            scope: 'task',
            nodes: { asset: z.object({ id: z.string(), value: z.string() }) },
            edges: { parentOf: { from: 'asset', to: 'asset' } },
        })
        trace.append({ text: 'x' })
        done.save(true)
        jobs.push('job-1')
        world.addNode('asset', { id: 'a1', value: 'v1' })
        world.addEdge('parentOf', 'a1', 'a2')
        return 'ok'
    })
    await f.run('go')
    const ir: BlueprintIR = JSON.parse(f.serialize())
    const stores = byKind(ir, 'store')
    assert.equal(stores.length, 4)
    const [logNode, jsonNode, queueNode, graphNode] = stores
    assert.equal(logNode.type, 'log')
    assert.equal(logNode.name, 't-flow-rec-log')                         // store 节点记基名（scope 另记一个字段）
    // IR 里 schema / nodes 是 JSON Schema 原文（IRNode 类型是 unknown）：断言时收窄到用到的形状
    const logSchema = logNode.schema as { properties: { text: { type: string } } }
    assert.equal(logSchema.properties.text.type, 'string')               // zod schema 转 JSON Schema 进 IR
    assert.equal(jsonNode.default, false)
    assert.equal(queueNode.scope, 'global')
    const graphNodes = graphNode.nodes as { asset: { properties: { id: { type: string } } } }
    assert.equal(graphNodes.asset.properties.id.type, 'string')          // graph 节点类型 → JSON Schema
    assert.deepEqual(graphNode.edges, { parentOf: { from: 'asset', to: 'asset' } })   // 边声明纯数据原样

    // 变更操作记成 op 节点：value 是操作参数原样（数组形按参数展开；append 是 [{ id, value }] 对），
    // store 指回 store 节点 id
    const ops = byKind(ir, 'op')
    assert.deepEqual(ops.map(o => o.op), ['append', 'save', 'push', 'addNode', 'addEdge'])
    // append 记 [{ id, value }]：重放把 ids 回喂 append 复用原 id（blueprint.ts 的重放契约）
    const appended = ops[0].value as { id: string; value: { text: string } }[]
    assert.ok(appended[0].id)
    assert.deepEqual(appended[0].value, { text: 'x' })                  // value 是原对象，不是包装壳
    assert.equal(ops[1].value, true)
    assert.deepEqual(ops[3].value, ['asset', { id: 'a1', value: 'v1' }])
    assert.deepEqual(ops[4].value, ['parentOf', 'a1', 'a2'])
    assert.equal(ops[0].store, logNode.id)
})

test('记录：agent 实例成 agent 节点（spec 可序列化形），run 成 run 节点 + ref 边；同实例多次 run 共用 agent 节点', async () => {
    const { model } = script([{ text: 'one' }, { text: 'two' }])
    const f = flow('rec-agent', async context => {
        const worker = agent('writer').model(modelOf(model)).system('write').use(echo)
        worker.spec.description = '写手'    // description 是 spec 字段不是 builder 方法（types.ts 契约）
        const first = await worker.run(context.input)
        const second = await worker.run('again')
        return [first.text, second.text]
    })
    assert.deepEqual(await f.run('go'), ['one', 'two'])
    const ir: BlueprintIR = JSON.parse(f.serialize())
    const agents = byKind(ir, 'agent')
    const runs = byKind(ir, 'run')
    assert.equal(agents.length, 1)                                       // 同一 instance：只记一个 agent 节点
    assert.equal(runs.length, 2)
    assert.deepEqual(runs.map(r => r.input), ['go', 'again'])
    assert.equal(agents[0].spec.name, 'writer')
    assert.equal(agents[0].spec.system, 'write')
    assert.equal(agents[0].spec.description, '写手')
    // .use() 工具对象序列化：run 闭包不进 JSON，parameters 转 JSON Schema。
    // IR 的 spec 逐字段校验过（blueprint.ts 的 AgentSpecSchema），use 是 SerializedUse[] 联合：断言处收窄
    const use = agents[0].spec.use
    assert.ok(Array.isArray(use), 'spec.use 记成数组')
    const tool = use[0] as SerializedTool
    assert.equal(tool.name, 'echo')
    const toolParams = tool.parameters as { properties: { x: { type: string } } }   // IR 里 parameters 是 JSON Schema 原文
    assert.equal(toolParams.properties.x.type, 'number')
    assert.equal((tool as { run?: unknown }).run, undefined)             // SerializedTool 没 run 字段：闭包确实没进 JSON
    // run → agent 的 ref 边；run.agent 引用的是 spec.name
    assert.equal(runs[0].agent, 'writer')
    assert.ok(ir.edges.some(e => e.kind === 'ref' && e.from === runs[0].id && e.to === agents[0].id))
})

test('记录：同名多实例——运行时独立各带 history，IR 按名折成一个 agent 节点，重放合并成一个实例', async () => {
    const server = await mockServer([{ text: 'one' }, { text: 'two' }])
    try {
        const f = flow('rec-dedup', async () => {
            store.json('t-flow-dedup', { scope: 'task', default: 0 })     // 同名同 scope 调两次工厂
            store.json('t-flow-dedup', { scope: 'task', default: 0 })
            const workerA = agent('worker').model(serverModel(server.baseURL))   // 同名两个实例：运行时各自独立
            const workerB = agent('worker').model(serverModel(server.baseURL))
            await workerA.run('a')
            await workerB.run('b')
            return 'ok'
        })
        await f.run('go')
        // 运行时分叉：两个独立实例各自追加——workerB 的请求里只有自己的 'b'，没带 workerA 的 'a'
        //（运行时若像 store 那样真共享，这里会是 'a' + 'b' 两条 user 消息）
        const workerBUsers = (server.requests[1] as { messages: { role?: string }[] }).messages
            .filter(message => message.role === 'user')
        assert.equal(workerBUsers.length, 1)
        const ir: BlueprintIR = JSON.parse(f.serialize())
        assert.equal(byKind(ir, 'store').length, 1)                       // 同名同 scope：共用一个 store 节点
        assert.equal(byKind(ir, 'agent').length, 1)                       // 同名实例：IR 折成一个 agent 节点（先到先得）
        assert.equal(byKind(ir, 'run').length, 2)
        // 重放合并成一个实例：两次 run 都打在同一个 Agent.from 实例上——第二次 run 已经看得见 'a'，
        // 原 workerB 的独立对话在重放里丢失（flow.ts recordAgentInstance 的契约）
        await blueprint.deserialize(f.serialize()).run('go')
        const replayedUsers = (server.requests[3] as { messages: { role?: string }[] }).messages
            .filter(message => message.role === 'user')
        assert.equal(replayedUsers.length, 2)
    } finally {
        await server.close()
    }
})

test('记录：for 静态展开照实际执行记', async () => {
    const { model } = script([{ text: 'x' }])
    const f = flow('rec-loop', async () => {
        const worker = agent('w').model(modelOf(model))
        for (let i = 0; i < 3; i++) await worker.run(i)
        return 'done'
    })
    await f.run('go')
    const ir: BlueprintIR = JSON.parse(f.serialize())
    const runs = byKind(ir, 'run')
    assert.deepEqual(runs.map(r => r.input), [0, 1, 2])
})

test('记录：spawn / repeat / when / ask 各成节点；子结构挂父节点下（control 边）', async () => {
    const { model } = script([{ text: 'kid' }])
    const f = flow('rec-fork', async () => {
        const jobs = store.queue('t-flow-fork-q', { scope: 'task' })
        const world = store.json('t-flow-fork-flag', { scope: 'task', default: 0 })
        const worker = agent('worker').model(modelOf(model))
        jobs.push('job-1')
        const kids = spawn(2, async () => worker.run('kid-task'), { limit: 1 })
        await Promise.all(kids.map(k => k.promise))
        await repeat(async () => jobs.take(), { times: 3, until: () => jobs.empty(), fallback: () => 'fb' })
        const watcher = when(world, { debounce: 50, initial: true, run: () => {} })
        watcher.cancel()
        const asker = when('Notification', { matcher: 'Bash*', run: () => {} })
        asker.cancel()
        return await ask('confirm?', z.object({ ok: z.boolean() }),
            { default: { ok: true }, timeout: 20, options: ['y', 'n'], comment: true, tool: 'Bash' })
    })
    assert.deepEqual(await f.run('go'), { ok: true })
    const ir: BlueprintIR = JSON.parse(f.serialize())

    // spawn 节点：count / limit 原样记
    const spawnNode = byKind(ir, 'spawn')[0]
    assert.deepEqual({ count: spawnNode.count, limit: spawnNode.limit }, { count: 2, limit: 1 })
    // repeat 节点：times 是值，until / fallback 是闭包只记有无
    const repeatNode = byKind(ir, 'repeat')[0]
    assert.deepEqual(
        { times: repeatNode.times, until: repeatNode.until, fallback: repeatNode.fallback },
        { times: 3, until: true, fallback: true },
    )
    // when 节点：store 源记 qualified 句柄名（handle.name 原样，唯一）；手写 IR 也可用 store 节点 id，
    // 重放 resolveStore 两级解析（契约只留一处：blueprint.ts）。事件源记字符串，matcher 只记字符串（通配符）形。
    const whenNodes = byKind(ir, 'when')
    assert.deepEqual(whenNodes[0].source, { store: 't-flow-fork-flag@task' })
    assert.equal(whenNodes[0].debounce, 50)
    assert.equal(whenNodes[0].initial, true)
    assert.equal(whenNodes[1].source, 'Notification')
    assert.equal(whenNodes[1].matcher, 'Bash*')
    // ask 节点：prompt / tool / options / default / timeout / comment 原样记（schema 是闭包，不进 JSON）；
    // event 没给：不记，重放默认 Elicitation
    const asked = byKind(ir, 'ask')[0]
    assert.deepEqual(
        {
            prompt: asked.prompt, tool: asked.tool, options: asked.options, default: asked.default,
            timeout: asked.timeout, comment: asked.comment,
        },
        { prompt: 'confirm?', tool: 'Bash', options: ['y', 'n'], default: { ok: true }, timeout: 20, comment: true },
    )
    assert.equal(asked.event, undefined)
    // spawn 的子结构挂 spawn 节点下：1 个 agent 节点 + 2 个 run 节点 = 3 条 control 边
    const spawnChildren = ir.edges.filter(e => e.kind === 'control' && e.from === byKind(ir, 'spawn')[0].id)
    assert.equal(spawnChildren.length, 3)
    // repeat 每轮挂 repeat 节点下：一轮一次 take op
    const repeatChildren = ir.edges.filter(e => e.kind === 'control' && e.from === byKind(ir, 'repeat')[0].id)
    assert.equal(repeatChildren.length, 1)
    const repeatOp = byKind(ir, 'op').find(n => n.id === repeatChildren[0].to)   // 复用 byKind：kind 收窄已经做了
    assert.ok(repeatOp, 'control 边指向的节点在 IR 里')
    assert.equal(repeatOp.op, 'take')                                   // control 边挂的就是那条 take op 节点
    // agent 全程共享：2 个 kid run 共用一个 agent 节点
    assert.equal(byKind(ir, 'agent').length, 1)
    assert.equal(byKind(ir, 'run').length, 2)
})

test('记录：flow body 外调用组合子照常工作，只是不记录', async () => {
    const { model } = script([{ text: 'plain' }])
    const world = store.json('t-flow-outside', { scope: 'task', default: 'v' })
    world.save('saved')
    assert.equal(world.load(), 'saved')
    const a = agent('outside').model(modelOf(model))
    assert.equal((await a.run('go')).text, 'plain')
    const h = spawn(async () => 7)
    assert.equal(await h.promise, 7)
    assert.equal(await repeat(async () => 'r', { times: 1 }), 'r')
})

test('记录：每次 run 刷新 IR，结构照实际执行', async () => {
    const { model } = script([{ text: 'x' }])
    const f = flow('rec-refresh', async context => {
        const input = context.input as { first?: boolean }               // 边界收窄一次
        const worker = agent('w').model(modelOf(model))
        if (input.first) await worker.run(1)
        await worker.run(2)
        return 'ok'
    })
    await f.run({ first: true })
    const irA: BlueprintIR = JSON.parse(f.serialize())
    assert.equal(irA.nodes.filter(n => n.kind === 'run').length, 2)
    await f.run({ first: false })
    const irB: BlueprintIR = JSON.parse(f.serialize())
    assert.equal(irB.nodes.filter(n => n.kind === 'run').length, 1)
})

test('记录：context.warm 标 run 节点 warm（重放跳过）；hasInput 记显式传参', async () => {
    const { model } = script([{ text: 'x' }])
    const f = flow('rec-warm', async context => {
        const worker = agent('w').model(modelOf(model))
        await worker.run()                              // 不传参：hasInput 不记，重放落 flow 的 input
        context.warm(worker)                                // 标 warm：它之后的 run 重放跳过（when 订阅接管驱动）
        await worker.run(context.input)                     // 显式传参（哪怕是值）：照记
        return 'done'
    })
    await f.run('input-here')
    const ir: BlueprintIR = JSON.parse(f.serialize())
    const runs = byKind(ir, 'run')
    assert.equal(runs.length, 2)
    assert.equal(runs[0].hasInput, undefined)            // 没传参：不记 hasInput
    assert.equal(runs[0].input, undefined)
    assert.equal(runs[0].warm, undefined)                // 没标 warm
    assert.equal(runs[1].hasInput, true)                 // 显式传参就记
    assert.equal(runs[1].input, 'input-here')
    assert.equal(runs[1].warm, true)                     // context.warm 标过：重放跳过这条
})

test('记录：flow 第三参 ext 经 context.ext 原样给 body', async () => {
    const f = flow('rec-ext', async context => context.ext?.tag, { tag: 'from-host' })
    assert.equal(await f.run(), 'from-host')
})

test('并发：两个 flow 同时跑，记录会话各拿各的（ALS 不串）', async () => {
    const { model } = script([{ text: 'x' }])
    const fa = flow('conc-a', async context => {
        const input = context.input as { tag?: string }
        const w = agent('wa').model(modelOf(model))
        await w.run(input.tag)
        return input.tag
    })
    const fb = flow('conc-b', async context => {
        const input = context.input as { tag?: string }
        const w = agent('wb').model(modelOf(model))
        await w.run(input.tag)
        return input.tag
    })
    const [ra, rb] = await Promise.all([fa.run({ tag: 'ia' }), fb.run({ tag: 'ib' })])
    assert.equal(ra, 'ia')
    assert.equal(rb, 'ib')
    const irA: BlueprintIR = JSON.parse(fa.serialize())
    const irB: BlueprintIR = JSON.parse(fb.serialize())
    // 各记各的：input、agent 名、节点集合都不混
    assert.equal(byKind(irA, 'run')[0].input, 'ia')
    assert.equal(byKind(irB, 'run')[0].input, 'ib')
    assert.equal(byKind(irA, 'agent')[0].spec.name, 'wa')
    assert.equal(byKind(irB, 'agent')[0].spec.name, 'wb')
    assert.deepEqual(irA.nodes.map(n => n.kind), ['agent', 'run'])
    assert.deepEqual(irB.nodes.map(n => n.kind), ['agent', 'run'])
})

test('记录：body 抛错（不 catch）失败 run 也进 IR——serialize 有 agent+run 节点，错误照抛，重放照抛', async () => {
    const f = flow('rec-failed-run', async () => {
        const broken = agent('no-model')                  // 不 .model()：run 开工时 buildConfig 抛（点名缺 model）
        await broken.run('go')                            // recordRun 在抛之前已把 agent + run 节点记进记录会话
        return 'unreachable'
    })
    await assert.rejects(f.run('go'), /没有设置 model/)
    const ir: BlueprintIR = JSON.parse(f.serialize())     // 失败 run 的 IR 不丢：失败前记下的结构照常进 IR
    assert.deepEqual(ir.nodes.map(n => n.kind), ['agent', 'run'])
    assert.equal(byKind(ir, 'run')[0].agent, 'no-model')
    // 重放照跑、失败照抛：同一处同一错
    await assert.rejects(blueprint.deserialize(f.serialize()).run('go'), /没有设置 model/)
})

test('记录：body 同步抛错（不在 async 里）也进 IR——抛前记下的结构不丢', async () => {
    const f = flow('rec-sync-throw', () => {
        store.json('t-flow-sync-throw', { scope: 'task' })   // 记一个 store 节点
        throw new Error('sync boom')                          // 同步抛：recording.run 当场抛，runRecording 的 try 接住
    })
    await assert.rejects(f.run(), /sync boom/)
    const ir: BlueprintIR = JSON.parse(f.serialize())
    assert.deepEqual(ir.nodes.map(n => n.kind), ['store'])   // 抛前记下的结构照常进 IR
})
