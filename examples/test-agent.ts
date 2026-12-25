/*
  TestAgent — 通用任务闭环：和 artex 同架构（双图 + planner/worker 事件驱动 + 结果归并 + 人在环路），
  但任务无关：建网站、写文档、重构代码、调研，什么活都能干。7 个 agent。
  闭环：seeder 种子（库存 + goal + 工作链）→ planner 读态势派意图（结构进 graph，id 走 frontier queue）→
  workers take id 读图执行写回 → 图变更唤醒 planner → done → reporter 归并结果成报告 →
  mainagent 呈报告给 operator → 可选复核（recheck）。
  take 是阻塞的（空队列等下一条），所以 planner 派完工要发 endShift：每个 worker 一个 END 哨兵收工
  （workers 不给就默认满编 WORKER_COUNT，planner 不用数数；单槽位模型机设 TEST_AGENT_WORKERS env 调低）。
  运行：scripts/run-examples.ts 统一跑（假服务按 system 提示词分派回复）；或设 SDK_* env 接真实模型。
*/

import { agent, flow, store, when, spawn, repeat, ask } from '@kernel4632/agent-sdk'   // 全动词 + 四种 store + agent：闭环全用它
import type { GraphChange, GraphStore, JsonStore, LogStore, QueueStore } from '@kernel4632/agent-sdk'
import { z } from 'zod'                                      // store schema / 工具 parameters
import { tool } from './userland/tool.js'                    // userland 工具薄包装（显式泛型保 run 参数推导）
import { sandboxedBash } from './userland/os-sandbox.js'     // userland 沙箱 bash 工具（rechecker 用）
import { mcpClient } from './mcp/client.js'                   // MCP client：起临时 base-tool 服务，12 个基础工具转成 ToolDefinition[]
import { model, askTimeout } from './model.js'               // 共用模型配置 + ask 等人超时

const ITEM_KIND = z.enum(['file', 'doc', 'code', 'service', 'url', 'other'])
const QUALITY = z.enum(['critical', 'high', 'medium', 'low', 'info'])

// worker 数：spawn 数 = endShift 默认发数 = 这一个常量。单槽位模型机用 TEST_AGENT_WORKERS env 调低（如 =3）
const WORKER_COUNT = Number(process.env.TEST_AGENT_WORKERS) > 0 ? Number(process.env.TEST_AGENT_WORKERS) : 8

// ── 宿主观察钩子 ──
// setObserver(fn)：fn(agentName, agent实例, event)——event 是 agent-core 流式事件
//（text-delta / reasoning-delta / tool-call / tool-result 等），agent 实例带 history（完整对话历史，CoreMessage[]）。
// tmp/webapp 经它把流式输出推给前端 + 取每个 agent 的历史；不设 = 无观察，零开销。
export type AgentObserver = (agentName: string, agent: { history: unknown[] }, event: unknown) => void
let observer: AgentObserver | undefined
export function setObserver(fn: AgentObserver | undefined): void { observer = fn }

// ── 路由工具族：graph / json / log 操作的薄包装（run 里直接写图：结构进 graph，传输走 queue）──
// 工厂一次收五个 store：每个工具的 store 依赖在签名里一处看全；body 里一行解构拿全套。
const graphTools = (
    world: GraphStore, inventory: GraphStore, frontier: QueueStore,
    activity: LogStore, report: JsonStore<unknown>, done: JsonStore<boolean>,
) => ({
    // --- 派活族：planner 四件套 + 种子 goal ---
    dispatchIntent: tool('dispatchIntent', '派发意图：写探索图（节点 + prereq / targets 边），意图 id 进 frontier 队列',
        z.object({
            intents: z.array(z.object({
                id: z.string(), description: z.string(), chainStep: z.number(),
                targets: z.array(z.string()), prereqs: z.array(z.string()),
            })),
        }),
        ({ intents }) => {
            for (const i of intents) {
                world.addNode('intent', { ...i, status: 'pending' })        // 写意图节点（status 从 pending 起）
                for (const t of i.targets) world.addEdge('targets', i.id, t) // 连 targets 边：意图指向库存项
                for (const p of i.prereqs) world.addEdge('prereq', i.id, p)  // 连 prereq 边：工作链依赖
                frontier.push(i.id)                                          // 意图 id 进 frontier 队列，worker take 它
            }
            return { ok: true }
        }),
    seedGoal: tool('seedGoal', '种下目标：goal 节点进探索图（status open），markGoalProven 之后会把它翻成 proven',
        z.object({ id: z.string(), description: z.string() }),
        ({ id, description }) => { world.addNode('goal', { id, description, status: 'open' }); return { ok: true } }),
    endShift: tool('endShift', '通知所有 worker 收工：每个 worker 一个 END 哨兵（阻塞的 take 靠它醒）；workers 不给就发满编数',
        z.object({ workers: z.number().optional() }),
        ({ workers }) => {
            const count = workers ?? WORKER_COUNT                   // 默认满编：planner 不用数数，发少了 worker 挂死在 take()
            for (let i = 0; i < count; i++) frontier.push('END')
            return { ok: true }
        }),
    readyIntents: tool('readyIntents', 'prereq 全 done 的意图（排程取活入口）',
        z.object({}), () => world.ready('intent', { edge: 'prereq' })),
    markGoalProven: tool('markGoalProven', '目标已达成：goal 节点翻 proven，done = true，reporter 会被唤醒归并',
        z.object({}), () => {
            for (const goal of world.query({ node: 'goal' })) world.updateNode('goal', goal.id, { status: 'proven' })
            done.save(true)
            return { ok: true }
        }),

    // --- 写图族：库存 / 意图 / 事实 / 结果的读写、过程记录、归并、报告、复核结论 ---
    insertItem: tool('insertItem', '写一个库存项进库存图（任务碰到的东西：文件、服务、文档、url 都算）',
        z.object({ id: z.string(), kind: ITEM_KIND, value: z.string() }),
        ({ id, kind, value }) => { inventory.addNode('item', { id, kind, value }); return { ok: true } }),
    graphOverview: tool('graphOverview', '读态势：库存图 + 探索图全貌，或某库存项的子树',
        z.object({ root: z.string().optional() }),
        ({ root }) => root
            ? { subtree: inventory.subgraph(root), world: world.snapshot() }
            : { inventory: inventory.snapshot(), world: world.snapshot() }),
    readIntent: tool('readIntent', '读意图详情：targets 拿库存图详情（跨图 id）',
        z.object({ id: z.string() }),
        ({ id }) => ({
            intent: world.readNode('intent', id),
            targets: world.outgoing(id, 'targets').map(item => inventory.readNode('item', item)),
            prereqs: world.incoming(id, 'prereq'),
        })),
    updateIntentStatus: tool('updateIntentStatus', '标记意图 done / skipped',
        z.object({ id: z.string(), status: z.enum(['done', 'skipped']) }),
        ({ id, status }) => { world.updateNode('intent', id, { status }); return { ok: true } }),
    writeFact: tool('writeFact', '写一条事实进探索图',
        z.object({ id: z.string(), text: z.string() }),
        ({ id, text }) => { world.addNode('fact', { id, text }); return { ok: true } }),
    recordResult: tool('recordResult', '记一个结果（工作产出：页面、文档、指标、问题），挂到库存项上',
        z.object({ id: z.string(), title: z.string(), quality: QUALITY, item: z.string() }),
        ({ id, title, quality, item }) => {
            world.addNode('result', { id, title, quality })
            world.addEdge('producedOn', id, item)
            return { ok: true }
        }),
    appendActivity: tool('appendActivity', '追加一条过程记录',
        z.object({ kind: z.string(), text: z.string() }),
        ({ kind, text }) => { activity.append({ kind, text }); return { ok: true } }),
    mergeResults: tool('mergeResults', '按根因归并结果，连同事实一起交给报告（facts 不再是只写不读的死数据）',
        z.object({}), () => ({ results: world.query({ node: 'result' }), facts: world.query({ node: 'fact' }) })),
    generateReport: tool('generateReport', '写统一报告',
        z.object({ text: z.string() }),
        ({ text }) => { report.save(text); return { ok: true } }),
    recordConclusion: tool('recordConclusion', '写复核结论',
        z.object({ id: z.string(), conclusion: z.enum(['reproduced', 'fixed', 'unconfirmed']) }),
        ({ id, conclusion }) => { world.updateNode('result', id, { conclusion }); return { ok: true } }),

    // --- 人在环路：operator——确认归并、查状态、要决定 ---
    confirmMerge: tool('confirmMerge', '人在环路：归并结果要人确认', z.object({}), async () => {
        const { ok } = await ask('把结果归并进报告？', z.object({ ok: z.boolean() }), {
            default: { ok: true },                                       // 演示不等真人：超时落 default
            timeout: askTimeout,
        })
        return { ok }
    }),
    taskStatus: tool('taskStatus', '任务状态：意图 / 结果 / done', z.object({}),
        () => ({
            done: done.load(),
            intents: world.query({ node: 'intent' }).length,
            results: world.query({ node: 'result' }).length,
        })),
    requestDecision: tool('requestDecision', '问 operator 要一个决定',
        z.object({ question: z.string() }),
        async ({ question }) => ask(question, z.object({ answer: z.string() }), {
            default: { answer: 'no-decision' },
            timeout: askTimeout,
        })),
})

export const testAgent = flow('test-agent', async context => {
    resetReplyCounters()   // 每次 run 开头把分派计数器清零：同进程二跑从 0 计（见文件末尾的计数器）
    const input = context.input as { target?: string; recheck?: boolean }   // 边界收窄一次：input 结构由宿主定
    // ── 库存图：global 持久库存，跨任务共享 ──
    const inventory = store.graph('testagent-inventory', {
        scope: 'global',
        nodes: { item: z.object({ id: z.string(), kind: ITEM_KIND, value: z.string() }) },
        edges: { parentOf: { from: 'item', to: 'item' } },              // 层级：目录 → 文件 → 资源
    })

    // ── 探索图：本任务状态 ──
    const world = store.graph('testagent-world', {
        scope: 'task',
        nodes: {
            goal:    z.object({ id: z.string(), description: z.string(), status: z.enum(['open', 'proven']) }),
            intent:  z.object({
                id: z.string(), description: z.string(), chainStep: z.number(),
                status: z.enum(['pending', 'done', 'skipped']),
            }),
            fact:    z.object({ id: z.string(), text: z.string() }),
            result: z.object({
                id: z.string(), title: z.string(), quality: QUALITY,
                conclusion: z.enum(['reproduced', 'fixed', 'unconfirmed']).optional(),
            }),
        },
        edges: {
            prereq:     { from: 'intent', to: 'intent' },                // 工作链：写样式依赖先写页面
            targets:    { from: 'intent', to: 'item' },                  // to 指向库存图的库存项 id（跨图，id 是字符串）
            producedOn: { from: 'result', to: 'item' },                  // 结果挂在哪个库存项上
            supports:   { from: 'fact', to: 'goal' },                    // 事实支撑哪个目标
        },
    })
    const frontier = store.queue('testagent-frontier', { scope: 'task' })      // 传输：意图 id，worker take
    const activity = store.log('testagent-activity', { scope: 'task' })       // 过程：append 流
    const done     = store.json('testagent-done', { scope: 'task', default: false })
    const report   = store.json('testagent-report', { scope: 'task' })

    // ── 路由工具族：graphTools 工厂一次产出全套（每个工具的 store 依赖见工厂签名）──
    const {
        dispatchIntent, seedGoal, endShift, insertItem, graphOverview, readyIntents, markGoalProven, readIntent,
        updateIntentStatus, writeFact, recordResult, appendActivity, mergeResults, generateReport,
        confirmMerge, recordConclusion, taskStatus, requestDecision,
    } = graphTools(world, inventory, frontier, activity, report, done)

    // ── 临时 MCP 服务：base-tool 的 12 个基础工具（bash / read / write / edit / grep 等），finally 里 close() ──
    const mcp = await mcpClient()

    // ── 7 个 agent ──
    // ① seeder：任务分解 + 种子库存 / goal / 工作链
    const seeder = agent('seeder').model(model)
        .system('Decompose the task into scope. Populate the inventory graph with items the task touches. Seed the goal (seedGoal) and the work chain (dispatchIntent). '
            + 'The task text is the ONLY source of work items: do not invent organizations, rosters, headcounts, OKRs, meetings or offices unless the task names them.')
        .use(insertItem, dispatchIntent, seedGoal)
        .recall('none')
    // ② planner：读态势 → 挑能干的意图 → 派活 → 判 goal proven
    const planner = agent('planner').model(model)
        .system('Read the TASK graph (graphOverview/subgraph). Dispatch only task intents whose prereqs are done. '
            + 'Each wake is fresh; the graph is your only memory. '
            + 'When every intent is done or skipped and no new work remains, call endShift (workers optional—defaults to the full crew), then markGoalProven. '
            + 'Do not dispatch the same work twice; workers block on take() until an END sentinel arrives—endShift is what lets them exit, so do not leave the crew hanging. '
            + 'Intents must be concrete deliverables named in the task text (the files, pages, docs it asks for). '
            + 'No side quests: no extra documents, spreadsheets, rosters, meetings or reports unless the task names them.')
        .use(graphOverview, readyIntents, dispatchIntent, endShift, updateIntentStatus, markGoalProven)
        .recall('none')
    // ③ worker：领意图 → 读图拿 targets → 真实执行 → fact/result 写回图 → 留过程
    const worker = agent('worker').model(model)
        .system("Execute this TASK intent. Read its targets from the inventory. Use real tools. "
            + 'Write back every fact, inventory item, and result. Append your trace to activity. '
            + "Search other workers' traces before duplicating. "
            + 'Execute the intent literally: one intent = its named deliverable and nothing else. '
            + 'No side quests: no extra files, documents, spreadsheets or rosters beyond what the intent names. '
            + 'To understand existing code, read files with read/ls/glob. Never run example suites, test runners or builds unless the intent explicitly asks for it — they are long commands that stall the tool server.')
        .use(readIntent, ...mcp.tools, writeFact, recordResult, appendActivity, updateIntentStatus)
        .recall('none')
        .permissions({
            order: 'last-wins',
            rules: [
                { action: '*', resource: '*', effect: 'allow' },            // allow-all 打底写在前面
                { action: 'shell', resource: 'nmap *', effect: 'ask' },     // 后面两条 ask 压过 allow：扫描和 shell 都要问人
                { action: 'shell', resource: 'bash *', effect: 'ask' },
            ],
        })
    // ④ verifier：新库存项检查，写验证事实回图
    const verifier = agent('verifier').model(model)
        .system('For each new inventory item, inspect it: read the file, check it matches the intent that produced it, record its state. Write back verification facts. '
            + 'Never re-insert an item already in the inventory; if inspection yields nothing new, insert nothing. '
            + 'Verify only the deliverables named by the intent (the files/output paths in the inventory targets). Do not inspect run state files or write inspection scripts.')
        .use(insertItem, ...mcp.tools)
        .recall('none')
    // ⑤ reporter：结果归并 + 统一报告
    const reporter = agent('reporter').model(model)
        .system('Merge results by root cause and evidence. Same actual defect forms one group. Generate a unified report.')
        .use(mergeResults, generateReport, confirmMerge)
        .recall('none')
    // ⑥ rechecker：复核
    const rechecker = agent('rechecker').model(model)
        .system('Recheck a confirmed result. Conclude: reproduced / fixed / unconfirmed. Call recordConclusion.')
        .use(sandboxedBash(), recordConclusion)
        .recall('none')
    // ⑦ mainagent：人在环路（report 产出时被 when(report) 唤醒，呈报告给 operator）
    const mainagent = agent('mainagent').model(model)
        .system('Talk to the operator. The report is in your run input—present it: summarize, answer questions, request a decision (recheck?) via requestDecision.')
        .use(taskStatus, graphOverview, requestDecision)
        .recall('far')

    // ── 闭环（句柄都收着，finally 统一取消：body 中途抛错也不留野订阅）──
    const wakes: { cancel(): void }[] = []
    // 图变更唤醒 planner
    wakes.push(when(world, { debounce: 2000, initial: true, agent: planner, run: () => planner.run({ tick: Date.now() }, { onEvent: e => observer?.('planner', planner, e) }) }))
    // done → reporter 是事件驱动链；演示 body 收尾前等它跑完（reporterRun），产出的报告才在返回值里看得见
    let reporterRun: Promise<unknown> | undefined
    wakes.push(when(done, { agent: reporter, run: async d => {
        if (d) { reporterRun = reporter.run({ results: world.query({ node: 'result' }) }, { onEvent: e => observer?.('reporter', reporter, e) }); await reporterRun }
    } }))
    // report 产出 → mainagent 呈给 operator：人在环路；演示等它跑完再收尾
    let mainagentRun: Promise<unknown> | undefined
    wakes.push(when(report, { agent: mainagent, run: text => { mainagentRun = mainagent.run({ report: text }, { onEvent: e => observer?.('mainagent', mainagent, e) }); return mainagentRun } }))
    // 新库存项 → verifier
    wakes.push(when<GraphChange>(inventory, {
        debounce: 5000,
        agent: verifier,
        run: change => verifier.run({ newItemIds: (change.addedNodes ?? []).map(a => a.id) }, { onEvent: e => observer?.('verifier', verifier, e) }),
    }))

    try {
        await seeder.run({ target: input.target }, { onEvent: e => observer?.('seeder', seeder, e) })   // 先种子：库存 + goal + 工作链
        // worker 抢意图：take id（阻塞等）→ END 收工；执行失败重试 2 次，全失败记过程。
        // END 哨兵是阻塞 take 的收工信号：take 空队列会一直等，worker 没法靠"取到 undefined"退出，
        // 所以 planner 派完工要发 endShift（默认满编 WORKER_COUNT 个 END）。
        const workers = spawn(WORKER_COUNT, async () => {
            for (;;) {
                const id = await frontier.take()
                if (id === 'END') return
                await repeat(() => worker.run({ intentId: id }, { onEvent: e => observer?.('worker', worker, e) }), {
                    times: 2,
                    fallback: error => activity.append({ kind: 'error', intentId: id, error: String(error) }),
                })
            }
        }, { limit: WORKER_COUNT })
        await Promise.all(workers.map(w => w.promise))

        if (input.recheck) {
            for (const r of world.query({ node: 'result' })) {
                await rechecker.run({ resultId: r.id }, { onEvent: e => observer?.('rechecker', rechecker, e) })
            }
        }
        await reporterRun   // 等 when(done) 链的 reporter 跑完；undefined = done 从没变真，不用等
        await mainagentRun  // 等 when(report) 链的 mainagent 呈完报告；undefined = report 从没产出
        return {
            done: done.load(), report: report.load(),
            inventory: inventory.snapshot(), world: world.snapshot(), activity: activity.snapshot().length,
        }
    } finally {
        mcp.close()                                          // 杀掉临时 MCP 服务：不留野进程
        for (const w of wakes) w.cancel()
    }
})

// --- run-examples 约定（见 scripts/run-examples.ts 文件头）：demo input + 假模型分派 ---
export const demoInput = () => ({ target: 'build a hello-world static page', recheck: true })

// planner 脚本：第一笔派两个意图（进 graph + frontier）；
// 第二笔（world 变更 debounce 唤醒）发 endShift 收工哨兵 + markGoalProven——
// done 变 true，when(done) 的 reporter 闭环由它触发；endShift 只 push frontier 不改 world，不会有第三笔
let plannerCalls = 0
// reporter：第一笔调 generateReport 真写报告（report.save），第二笔文字收尾——
// 假模型必须停调工具，否则 agent-core 的循环会一直跑（模型不停调工具它就继续）
let reporterCalls = 0

// 两个计数器清零：每次 testAgent run 的开头（body 第一行）调用。不清零的话同进程二跑会继承上一次的计数——
// planner 已越过 1 / 2，直接回文字不派活、worker 空等 END、整个 flow 挂死。
// 模块级计数：同进程并发跑两个 testAgent flow 会互踩（A 的计数被 B 的 reset 抹掉），示例按串行设计。
function resetReplyCounters(): void {
    plannerCalls = 0
    reporterCalls = 0
}

export const reply = (system: string) => {
    if (/Decompose the task into scope/.test(system)) return { text: 'seeded' }                   // seeder：种子回复
    if (/Read the TASK graph|Dispatch only task intents/.test(system)) {                         // planner：派活 → 收工 + 证明目标（措辞和 artex 错开：run-examples 按文件名序分派，artex 在前先匹配）
        plannerCalls++
        if (plannerCalls === 1) return { calls: [{ name: 'dispatchIntent', input: { intents: [
            { id: 'i1', description: 'write index.html', chainStep: 1, targets: ['site'], prereqs: [] },
            { id: 'i2', description: 'write style.css', chainStep: 2, targets: ['site'], prereqs: ['i1'] },
        ] } }] }
        if (plannerCalls === 2) return { calls: [
            { name: 'endShift', input: {} },                        // workers 不给 = 默认满编（WORKER_COUNT）
            { name: 'markGoalProven', input: {} },
        ] }
        return { text: 'ok' }
    }
    if (/Execute this TASK intent/.test(system)) return { text: 'worked' }                        // worker：执行意图
    if (/For each new inventory item|inspect it/.test(system)) return { text: 'inspected' }        // verifier：库存项检查
    // reporter：调 generateReport 真写报告，done 闭环才看得见产出
    if (/Merge results by root cause/.test(system)) {
        reporterCalls++
        if (reporterCalls === 1) {
            return { calls: [{ name: 'generateReport', input: { text: 'unified report: goal proven, 0 results' } }] }
        }
        return { text: 'report done' }
    }
    if (/Recheck a confirmed result/.test(system)) return { text: 'rechecked' }                    // rechecker：复核结论
    return /Talk to the operator/.test(system) ? { text: 'operator ack' } : undefined              // mainagent：人在环路
}
