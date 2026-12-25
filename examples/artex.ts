/*
 ARTEX — AI 自主渗透：双业务图（资产图 global 持久库存 + 探索图 task 攻击状态）+
 planner/worker 事件驱动闭环 + prove_goal + 漏洞归并 + 复测 + 人在环路。7 个 agent。
 闭环：goals 种子 → planner 读态势派意图（结构进 graph，id 走 frontier queue）→
 8 个 worker take id 读图执行写回 → 图变更唤醒 planner → done → reporter 归并报告 → 可选复测。
 take 是阻塞的（空队列等下一条），所以 planner 派完工要发 endShift：每个 worker 一个 END 哨兵收工。
 运行：scripts/run-examples.ts 统一跑（假服务按 system 提示词分派回复）；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, when, spawn, repeat, ask } from 'agent-sdk'
import type { GraphChange } from 'agent-sdk'
import { z } from 'zod'
import { tool } from './userland/tool.js'
import { sandboxedBash } from './userland/os-sandbox.js'

import { model, askTimeout } from './model.js'

const ASSET_TYPE = z.enum(['root_domain', 'subdomain', 'ip', 'service', 'app', 'endpoint'])
const SEVERITY = z.enum(['critical', 'high', 'medium', 'low', 'info'])

export const artex = flow('artex', async context => {
    const input = context.input as { target?: string; retest?: boolean }   // 边界收窄一次：input 结构由宿主定
    // ── 资产图：global 持久库存，跨任务共享 ──
    const assets = store.graph('artex-assets', {
        scope: 'global',
        nodes: { asset: z.object({ id: z.string(), type: ASSET_TYPE, value: z.string() }) },
        edges: { parentOf: { from: 'asset', to: 'asset' } },              // 资产树：host → service → endpoint
    })

    // ── 探索图：本任务攻击状态 ──
    const world = store.graph('artex-world', {
        scope: 'task',
        nodes: {
            goal:    z.object({ id: z.string(), description: z.string(), status: z.enum(['open', 'proven']) }),
            intent:  z.object({ id: z.string(), description: z.string(), chainStep: z.number(), status: z.enum(['pending', 'done', 'skipped']) }),
            fact:    z.object({ id: z.string(), text: z.string() }),
            finding: z.object({ id: z.string(), vuln: z.string(), severity: SEVERITY, conclusion: z.enum(['reproducible', 'fixed', 'unconfirmed']).optional() }),
        },
        edges: {
            prereq:       { from: 'intent', to: 'intent' },                // 攻击链：爆破 SSH 依赖 扫端口
            targets:      { from: 'intent', to: 'asset' },                 // to 指向资产图的资产 id（跨图，id 是字符串）
            discoveredOn: { from: 'finding', to: 'asset' },                // 发现挂在哪个资产上
            supports:     { from: 'fact', to: 'goal' },                    // 事实支撑哪个目标
        },
    })
    const frontier = store.queue('artex-frontier', { scope: 'task' })      // 传输：意图 id，8 worker take
    const activity = store.log('artex-activity', { scope: 'task' })       // 过程：append 流
    const done     = store.json('artex-done', { scope: 'task', default: false })
    const report   = store.json('artex-report', { scope: 'task' })

    // ── 路由工具：graph 操作的薄包装（run 里直接写图：结构进 graph，传输走 queue）──
    const dispatchIntent = tool('dispatchIntent', '派发意图：写探索图（节点 + prereq / targets 边），意图 id 进 frontier 队列',
        z.object({ intents: z.array(z.object({ id: z.string(), description: z.string(), chainStep: z.number(), targets: z.array(z.string()), prereqs: z.array(z.string()) })) }),
        ({ intents }) => {
            for (const i of intents) {
                world.addNode('intent', { ...i, status: 'pending' })
                for (const t of i.targets) world.addEdge('targets', i.id, t)
                for (const p of i.prereqs) world.addEdge('prereq', i.id, p)
                frontier.push(i.id)
            }
            return { ok: true }
        })
    const endShift = tool('endShift', '通知所有 worker 收工：每个 worker 一个 END 哨兵（阻塞的 take 靠它醒）',
        z.object({ workers: z.number() }),
        ({ workers }) => { for (let i = 0; i < workers; i++) frontier.push('END'); return { ok: true } })
    const insertAsset = tool('insertAsset', '写一个资产进资产图',
        z.object({ id: z.string(), type: ASSET_TYPE, value: z.string() }),
        ({ id, type, value }) => { assets.addNode('asset', { id, type, value }); return { ok: true } })
    const graphOverview = tool('graphOverview', '读态势：资产图 + 探索图全貌，或某资产的子树',
        z.object({ root: z.string().optional() }),
        ({ root }) => root ? { subtree: assets.subgraph(root), world: world.snapshot() } : { assets: assets.snapshot(), world: world.snapshot() })
    const readyIntents = tool('readyIntents', 'prereq 全 done 的意图（排程取活入口）', z.object({}), () => world.ready('intent', { edge: 'prereq' }))
    const markGoalProven = tool('markGoalProven', '目标已证明：done = true，reporter 会被唤醒归并', z.object({}), () => { done.save(true); return { ok: true } })
    const readIntent = tool('readIntent', '读意图详情：targets 拿资产图详情（跨图 id）',
        z.object({ id: z.string() }),
        ({ id }) => ({
            intent: world.readNode('intent', id),
            targets: world.outgoing(id, 'targets').map(a => assets.readNode('asset', a)),
            prereqs: world.incoming(id, 'prereq'),
        }))
    const updateIntentStatus = tool('updateIntentStatus', '标记意图 done / skipped',
        z.object({ id: z.string(), status: z.enum(['done', 'skipped']) }),
        ({ id, status }) => { world.updateNode('intent', id, { status }); return { ok: true } })
    const writeFact = tool('writeFact', '写一条事实进探索图',
        z.object({ id: z.string(), text: z.string() }),
        ({ id, text }) => { world.addNode('fact', { id, text }); return { ok: true } })
    const recordFinding = tool('recordFinding', '记一个漏洞发现，挂到资产上',
        z.object({ id: z.string(), vuln: z.string(), severity: SEVERITY, asset: z.string() }),
        ({ id, vuln, severity, asset }) => {
            world.addNode('finding', { id, vuln, severity })
            world.addEdge('discoveredOn', id, asset)
            return { ok: true }
        })
    const appendActivity = tool('appendActivity', '追加一条过程记录',
        z.object({ kind: z.string(), text: z.string() }),
        ({ kind, text }) => { activity.append({ kind, text }); return { ok: true } })
    const mergeFindings = tool('mergeFindings', '按根因归并发现', z.object({}), () => world.query({ node: 'finding' }))
    const generateReport = tool('generateReport', '写统一报告',
        z.object({ text: z.string() }),
        ({ text }) => { report.save(text); return { ok: true } })
    const confirmMerge = tool('confirmMerge', '人在环路：归并结果要人确认', z.object({}), async () => {
        const { ok } = await ask('把发现归并进报告？', z.object({ ok: z.boolean() }), {
            default: { ok: true },                                       // 演示不等真人：超时落 default
            timeout: askTimeout,
        })
        return { ok }
    })
    const recordConclusion = tool('recordConclusion', '写复测结论',
        z.object({ id: z.string(), conclusion: z.enum(['reproducible', 'fixed', 'unconfirmed']) }),
        ({ id, conclusion }) => { world.updateNode('finding', id, { conclusion }); return { ok: true } })
    const taskStatus = tool('taskStatus', '任务状态：意图 / 发现 / done', z.object({}),
        () => ({ done: done.load(), intents: world.query({ node: 'intent' }).length, findings: world.query({ node: 'finding' }).length }))
    const requestDecision = tool('requestDecision', '问 operator 要一个决定',
        z.object({ question: z.string() }),
        async ({ question }) => ask(question, z.object({ answer: z.string() }), {
            default: { answer: 'no-decision' },
            timeout: askTimeout,
        }))

    // ── 7 个 agent ──
    // ① goals：目标分解 + 种子攻击链（写资产图 + 探索图）
    const goals = agent('goals').model(model).system('Decompose target into scope. Populate asset graph. Seed attack chain.').use(insertAsset, dispatchIntent).recall('none')
    // ② planner：读态势 → 挑能干的意图 → 派活 → 判 prove_goal
    const planner = agent('planner').model(model)
        .system('Read the graph (graphOverview/subgraph). Dispatch only intents whose prereqs are proven. Each wake is fresh; the graph is your only memory. When goal proven, call markGoalProven.')
        .use(graphOverview, readyIntents, dispatchIntent, endShift, updateIntentStatus, markGoalProven)
        .recall('none')
    // ③ worker：领意图 → 读图拿 targets → 真实执行 → fact/finding 写回图 → 留过程
    const worker = agent('worker').model(model)
        .system("Execute this intent. Read its targets from the graph. Use real tools. Write back every fact, asset, finding. Append your trace to activity. Search other workers' traces before duplicating.")
        .use(readIntent, sandboxedBash(), writeFact, recordFinding, appendActivity, updateIntentStatus)
        .recall('none')
        .permissions({
            order: 'last-wins',
            rules: [
                { action: '*', resource: '*', effect: 'allow' },            // allow-all 打底写在前面
                { action: 'shell', resource: 'nmap *', effect: 'ask' },     // 后面两条 ask 压过 allow：扫描和 shell 都要问人
                { action: 'shell', resource: 'bash *', effect: 'ask' },
            ],
        })
    // ④ enrich：DNS / HTTP 异步补全，写回资产图
    const enrich = agent('enrich').model(model).system('For each new asset, resolve DNS, fingerprint HTTP, probe services. Write back enriched records to the graph.').use(insertAsset).recall('none')
    // ⑤ reporter：漏洞归并 + 统一报告
    const reporter = agent('reporter').model(model).system('Merge findings by root cause and evidence. Same actual defect forms one folder. Generate unified report.').use(mergeFindings, generateReport, confirmMerge).recall('none')
    // ⑥ retester：复测
    const retester = agent('retester').model(model).system('Retest a confirmed vulnerability. Conclude: reproducible / fixed / unconfirmed. Call recordConclusion.').use(sandboxedBash(), recordConclusion).recall('none')
    // ⑦ mainagent：人在环路
    const mainagent = agent('mainagent').model(model).system('Talk to operator. Answer questions, show progress, request decisions.').use(taskStatus, graphOverview, requestDecision).recall('far')

    // ── 闭环（句柄都收着，finally 统一取消：body 中途抛错也不留野订阅）──
    const wakes: { cancel(): void }[] = []
    wakes.push(when(world, { debounce: 2000, initial: true, agent: planner, run: () => planner.run({ tick: Date.now() }) }))       // 图变更唤醒 planner
    // done → reporter 是事件驱动链；演示 body 收尾前等它跑完（reporterRun），产出的报告才在返回值里看得见
    let reporterRun: Promise<unknown> | undefined
    wakes.push(when(done, { agent: reporter, run: async d => {
        if (d) { reporterRun = reporter.run({ findings: world.query({ node: 'finding' }) }); await reporterRun }
    } }))
    wakes.push(when<GraphChange>(assets, { debounce: 5000, agent: enrich, run: change => enrich.run({ newAssetIds: (change.addedNodes ?? []).map(a => a.id) }) }))  // 新资产 → enrich

    try {
        await goals.run({ target: input.target })                         // 先种子：资产 + 攻击链
        // 8 worker 抢意图：take id（阻塞等）→ END 收工；执行失败重试 2 次，全失败记过程。
        // END 哨兵是阻塞 take 的收工信号：take 空队列会一直等，worker 没法靠"取到 undefined"退出，
        // 所以 planner 派完工要发 endShift，每个 worker 一个 END（测试见 store.test 的"END 哨兵唤醒所有阻塞 worker"）。
        const workers = spawn(8, async () => {
            for (;;) {
                const id = await frontier.take()
                if (id === 'END') return
                await repeat(() => worker.run({ intentId: id }), {
                    times: 2,
                    fallback: error => activity.append({ kind: 'error', intentId: id, error: String(error) }),
                })
            }
        }, { limit: 8 })
        await Promise.all(workers.map(w => w.promise))

        if (input.retest) for (const f of world.query({ node: 'finding' })) await retester.run({ findingId: f.id })
        await reporterRun   // 等 when(done) 链的 reporter 跑完；undefined = done 从没变真，不用等
        return { done: done.load(), report: report.load(), assets: assets.snapshot(), world: world.snapshot(), activity: activity.snapshot().length }
    } finally {
        for (const w of wakes) w.cancel()
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ target: 'example.com', retest: true })

// planner 脚本：第一笔派两个意图（进 graph + frontier）；
// 第二笔（world 变更 debounce 唤醒）发 endShift 收工哨兵 + markGoalProven——
// done 变 true，when(done) 的 reporter 闭环由它触发；endShift 只 push frontier 不改 world，不会有第三笔
let plannerCalls = 0
// reporter：第一笔调 generateReport 真写报告（report.save），第二笔文字收尾——
// 假模型必须停调工具，否则 agent-core 的循环会一直跑（模型不停调工具它就继续）
let reporterCalls = 0

export const reply = (system: string) => {
    if (/Decompose target into scope/.test(system)) return { text: 'seeded' }                     // goals：种子回复
    if (/Read the graph|Dispatch only intents/.test(system)) {                                   // planner：派活 → 收工 + 证明目标
        plannerCalls++
        if (plannerCalls === 1) return { calls: [{ name: 'dispatchIntent', input: { intents: [
            { id: 'i1', description: 'scan ports', chainStep: 1, targets: ['web1'], prereqs: [] },
            { id: 'i2', description: 'brute ssh', chainStep: 2, targets: ['web1'], prereqs: ['i1'] },
        ] } }] }
        if (plannerCalls === 2) return { calls: [
            { name: 'endShift', input: { workers: 8 } },
            { name: 'markGoalProven', input: {} },
        ] }
        return { text: 'ok' }
    }
    if (/Execute this intent/.test(system)) return { text: 'worked' }                             // worker：执行意图
    if (/For each new asset|resolve DNS/.test(system)) return { text: 'enriched' }                // enrich：资产补全
    if (/Merge findings by root cause/.test(system)) {                                            // reporter：调 generateReport 真写报告，done 闭环才看得见产出
        reporterCalls++
        if (reporterCalls === 1) return { calls: [{ name: 'generateReport', input: { text: 'unified report: goal proven, 0 findings' } }] }
        return { text: 'report done' }
    }
    if (/Retest a confirmed vulnerability/.test(system)) return { text: 'retested' }              // retester：复测结论
    return /Talk to operator/.test(system) ? { text: 'operator ack' } : undefined                 // mainagent：人在环路
}
