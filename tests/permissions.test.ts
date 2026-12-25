/*
 permissions 引擎 + tool-approve 接线的真实冒烟：evaluate 三态、bare/scoped deny、
 PermissionRequest（agent 过滤 + once/always/reject verdict）、ask 卡片（timeout/default）、
 NonRetryable 与 repeat 的契约、description spec 字段、recall compact 标记、mcp 空组。
 假模型用 tests/helpers.ts 的 script()：全程没有网络。跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { Agent as CoreAgent } from '@kernel4632/agent-core'
import { agent, Agent, when, ask, repeat, isNonRetryable, AskTimeoutError, isAskTimeout } from '../src/index.js'
import type { PermissionsConfig, UseInput, PermissionDecision } from '../src/index.js'
import { resetTestIsolation, script, modelOf, toolNames, bash, tempDir, waitFor } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

// ask 规则：全 allow 打底，Bash 的 git status 要问人（last-wins：后面的 ask 压过前面的 allow）。
const askGitStatus: PermissionsConfig = {
    order: 'last-wins',
    rules: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'Bash', resource: 'git status', effect: 'ask' },
    ],
}

test('evaluate：last-wins 取最后匹配；tiered deny→ask→allow；无匹配落 defaultMode', () => {
    const lastWins = agent('last-wins').permissions({
        order: 'last-wins',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'Bash', resource: 'git push *', effect: 'deny' },
            { action: 'Bash', resource: 'git push --force *', effect: 'ask' },
        ],
    })
    assert.equal(lastWins.evaluate('Bash', ['git push origin']), 'deny')            // 只命中 deny
    assert.equal(lastWins.evaluate('Bash', ['git push --force origin']), 'ask')     // deny+ask 都命中，最后一条 ask 赢
    assert.equal(lastWins.evaluate('Read', ['a.ts']), 'allow')

    const tiered = agent('tiered').permissions({
        order: 'tiered',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'Read', resource: '*.env', effect: 'ask' },
        ],
    })
    assert.equal(tiered.evaluate('Read', ['.env']), 'ask')          // ask tier 排在 allow tier 前
    assert.equal(tiered.evaluate('Read', ['a.ts']), 'allow')
    // 无匹配落 defaultMode：plan = 全 deny；default = 问人
    assert.equal(agent('plan-mode').permissions({ defaultMode: 'plan' }).evaluate('Read', ['a.ts']), 'deny')
    assert.equal(agent('default-mode').permissions({ rules: [] }).evaluate('Read', ['a.ts']), 'ask')
})

test('bare 工具名 deny 从 context 移除工具；scoped deny 留工具拦匹配调用', async () => {
    const bare = script([{ text: 'ok' }])
    const a = agent('bare').model(modelOf(bare.model)).use(bash)
        .permissions({ rules: [{ action: 'Bash', resource: '*', effect: 'deny' }] })
    await a.run('go')
    assert.ok(!toolNames(bare.calls[0]).includes('Bash'), 'bare deny：Bash 从工具表移除')

    const scoped = script([{ text: 'ok' }])
    const b = agent('scoped').model(modelOf(scoped.model)).use(bash)
        .permissions({ rules: [{ action: 'Bash', resource: 'rm *', effect: 'deny' }] })
    await b.run('go')
    assert.ok(toolNames(scoped.calls[0]).includes('Bash'), 'scoped deny：工具保留，拦匹配调用')
})

test('PermissionRequest：emit 带 instance，agent 过滤只收本 agent；always 放行且不再问人', async () => {
    // pa：verdict always 的订阅（按 instance 过滤）。h2 无过滤兜底（verdict once），让 pb 的探针不落到问人卡片上。
    const scriptA = script([
        { calls: [{ name: 'Bash', input: { command: 'git status' }, id: 'a1' }] }, { text: 'done-a' },
        { calls: [{ name: 'Bash', input: { command: 'git status' }, id: 'a2' }] }, { text: 'done-a2' },
    ])
    const pa = agent('pa').model(modelOf(scriptA.model)).use(bash).permissions(askGitStatus)
    const probes: { tool: string; resources: string[] }[] = []
    const h = when('PermissionRequest', {
        agent: pa,
        run: p => { probes.push(p as { tool: string; resources: string[] }); return { decision: 'always' } },
    })
    const h2 = when('PermissionRequest', { run: p => ((p as { id?: string }).id ? undefined : { decision: 'once' }) })

    // 第一轮调 Bash(git status) → ask → 探针 → always 放行；第二轮同工具同资源 → 记录命中，探针不再发
    assert.equal((await pa.run('go')).text, 'done-a')
    assert.deepEqual(probes, [{ tool: 'Bash', resources: ['git status'] }])       // 探针载荷带 tool + resources，source 是 pa
    assert.equal((await pa.run('go')).text, 'done-a2')
    assert.equal(probes.length, 1, 'always 已记录：第二轮同工具同资源不再发 PermissionRequest、不再问人')

    // pb 的 PermissionRequest：agent 过滤不命中 → pa 的订阅收不到（h2 兜底 once 放行，不出卡片）
    const scriptB = script([{ calls: [{ name: 'Bash', input: { command: 'git status' }, id: 'b1' }] }, { text: 'done-b' }])
    const pb = agent('pb').model(modelOf(scriptB.model)).use(bash).permissions(askGitStatus)
    assert.equal((await pb.run('go')).text, 'done-b')
    assert.equal(probes.length, 1, "pb 的 PermissionRequest 没进 pa 的订阅（agent 过滤生效）")
    h.cancel()
    h2.cancel()
})

test('verdict reject = deny：run 抛 NonRetryable，PermissionDenied 触发；repeat 跳过重试、fallback 不接', async () => {
    const denied: unknown[] = []
    const h1 = when('PermissionRequest', { run: () => ({ decision: 'reject', reason: '人说不行' }) })
    const h2 = when('PermissionDenied', { run: e => { denied.push(e) } })
    const { model } = script([
        { calls: [{ name: 'Bash', input: { command: 'rm -rf /srv' }, id: 'r1' }] }, { text: 'sorry' },
        { calls: [{ name: 'Bash', input: { command: 'rm -rf /srv' }, id: 'r2' }] }, { text: 'sorry again' },
    ])
    const a = agent('rj').model(modelOf(model)).use(bash).permissions({ rules: [{ action: '*', resource: '*', effect: 'ask' }] })

    // 拒绝结果写进 history、模型在 run 内重写收尾；run() 结束时因 deny 抛 NonRetryable
    await assert.rejects(a.run('go'), isNonRetryable)
    assert.deepEqual(denied, [{ tool: 'Bash' }], 'PermissionDenied 带工具名触发')

    // repeat：NonRetryable 跳过剩余重试原样抛给 flow，fallback 不接
    let fallbacks = 0
    await assert.rejects(
        repeat(() => a.run('again'), { times: 3, fallback: () => { fallbacks++; return 'saved' } }),
        isNonRetryable,
    )
    assert.equal(fallbacks, 0, 'fallback 不接 NonRetryable')
    h1.cancel()
    h2.cancel()
})

test('规则 deny（没人拍板）：工具调用被拒，run 结束抛 NonRetryable', async () => {
    const { model } = script([
        { calls: [{ name: 'Bash', input: { command: 'git push origin' }, id: 'd1' }] }, { text: 'sorry' },
    ])
    const a = agent('denied').model(modelOf(model)).use(bash).permissions({
        order: 'last-wins',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'Bash', resource: 'git push *', effect: 'deny' },
        ],
    })
    await assert.rejects(a.run('go'), isNonRetryable)
})

test('permissions ask：没人拍板 → 卡片走 PermissionRequest 事件，ask.answer 答 once 放行', async () => {
    const cards: { id: string; prompt: string; options?: string[] }[] = []
    const h = when('PermissionRequest', {
        run: p => {
            const card = p as { id?: string }
            if (card.id) cards.push(card as typeof cards[number])
            return undefined
        },
    })
    const { model } = script([
        { calls: [{ name: 'Bash', input: { command: 'ls' }, id: 'k1' }] }, { text: 'ok' },
    ])
    const a = agent('asked').model(modelOf(model)).use(bash)
        .permissions({ rules: [{ action: '*', resource: '*', effect: 'ask' }] })
    const running = a.run('go')
    await waitFor(() => cards.length === 1, 5000, 'ask 卡片应在几秒内经 PermissionRequest 事件推出')
    assert.equal(cards[0].prompt, '允许 Bash 运行？')
    assert.deepEqual(cards[0].options, ['once', 'always', 'reject'])
    ask.answer(cards[0].id, { decision: 'once' })                  // 人的回答从 ask.answer 进来
    assert.equal((await running).text, 'ok')
    h.cancel()
})

test('ask：timeout 到了用 default 不挂死；没 default 抛 AskTimeoutError', async () => {
    const answer = await ask('继续？', z.object({ choice: z.enum(['once', 'reject']) }),
        { timeout: 30, default: { choice: 'once' } })
    assert.equal(answer.choice, 'once')
    await assert.rejects(ask('继续？', z.object({ ok: z.boolean() }), { timeout: 20 }), AskTimeoutError)
})

test('description 是 spec 字段不是 builder 方法；Agent.from 重建带上它', () => {
    const a = agent('sub')
    assert.equal((a as unknown as Record<string, unknown>).description, undefined, '.description() 方法不存在')
    a.spec.description = '通用编码 agent：实现、调试、重构。'
    assert.equal(a.spec.description, '通用编码 agent：实现、调试、重构。')
    const restored = Agent.from({ name: 'sub', description: '通用编码 agent' })
    assert.equal(restored.spec.description, '通用编码 agent')
})

test('recall("near")：旧历史折进 compact 标记，history 不截断，只发最近窗口', async () => {
    const { model, calls } = script([{ text: 'one' }])
    const a = agent('recall-near').model(modelOf(model)).recall('near')
    for (let i = 0; i < 30; i++) {
        a.history.push({ id: `old-${i}`, role: i % 2 ? 'assistant' : 'user', content: `old-${i}` })
    }
    await a.run('new-message')
    const prompt = JSON.stringify(calls[0].prompt)
    assert.ok(!prompt.includes('"old-0"'), '窗口外的旧消息不发')
    assert.ok(prompt.includes('"old-10"'), '窗口内消息发（切点 = 窗口内第一条 user）')
    assert.ok(prompt.includes('new-message'), '新输入照发')
    assert.ok(a.history.some(m => (m as { role: string }).role === 'compact'), 'history 完整保留：只追加 compact 标记，没删消息')
})

test('fileRegex 翻译 tiered 友好：匹配文件放行、不匹配拒绝，两种排序同结果', () => {
    for (const order of ['tiered', 'last-wins'] as const) {
        const a = agent('file-regex').permissions({ order, rules: [] }).use(['edit', { fileRegex: '\\.ts$' }])
        assert.equal(a.evaluate('Edit', ['src/a.ts']), 'allow', `${order}：.ts 文件放行`)
        assert.equal(a.evaluate('Write', ['src/b.ts']), 'allow', `${order}：Write 成员同样`)
        assert.equal(a.evaluate('Edit', ['src/b.txt']), 'deny', `${order}：非 .ts 拒绝`)
    }
    // 通配符形 fileRegex 同样成立：*.test.ts 放行、其余拒绝
    const w = agent('file-wildcard').permissions({ order: 'tiered', rules: [] }).use(['edit', { fileRegex: '*.test.ts' }])
    assert.equal(w.evaluate('Edit', ['a.test.ts']), 'allow')
    assert.equal(w.evaluate('Edit', ['a.spec.ts']), 'deny')
})

test('fileRegex deny/allow 精确互补：通配形全串判据、gitignore 形任意深度判据（两形曾落 defaultMode）', () => {
    // 通配形 '*.test.ts'、资源 'a.test.ts.bak'：尾部多 .bak 不算全串匹配 → deny。
    // 修前 allow 半全串锚定不中、deny 半搜索命中不 deny，落 defaultMode（ask）；现在两半共用锚定源。
    for (const order of ['tiered', 'last-wins'] as const) {
        const a = agent(`file-wildcard-${order}`).permissions({ order, rules: [] }).use(['edit', { fileRegex: '*.test.ts' }])
        assert.equal(a.evaluate('Edit', ['a.test.ts']), 'allow')
        assert.equal(a.evaluate('Edit', ['a.test.ts.bak']), 'deny')
    }
    // gitignore 形 'secrets/*'、资源 'deep/secrets/key.pem'：真实 gitignore 语义任意深度匹配 → allow。
    // 修前 allow 半只 anchor 不带深度前缀不中，落 defaultMode（ask）；现在锚定源带深度前缀。
    for (const order of ['tiered', 'last-wins'] as const) {
        const b = agent(`file-gitignore-${order}`).permissions({ order, rules: [] }).use(['edit', { fileRegex: 'secrets/*' }])
        assert.equal(b.evaluate('Edit', ['secrets/key.pem']), 'allow')
        assert.equal(b.evaluate('Edit', ['deep/secrets/key.pem']), 'allow')
        assert.equal(b.evaluate('Edit', ['keys/other.pem']), 'deny')
    }
})

test('defaultMode acceptEdits：编辑族放行、其余照问（不再和 auto 同义）', () => {
    const a = agent('accept-edits').permissions({ defaultMode: 'acceptEdits' })
    assert.equal(a.evaluate('Edit', ['a.ts']), 'allow')
    assert.equal(a.evaluate('Write', ['a.ts']), 'allow')
    assert.equal(a.evaluate('Bash', ['ls']), 'ask')
    assert.equal(a.evaluate('Read', ['a.ts']), 'ask')
})

test('recall("near")：窗口头是 tool 结果时回退到它所属的 assistant，调用和结果成对', async () => {
    const { model, calls } = script([{ text: 'one' }])
    const a = agent('recall-near').model(modelOf(model)).recall('near')
    const history = a.history
    for (let i = 0; i < 5; i++) history.push({ id: `old-${i}`, role: 'assistant', content: `old-${i}` })
    // 共 26 条：窗口（20 条）头正好落在 idx6 的 tool 消息上，切点要回退到 idx5 的 assistant
    history.push({
        id: 'caller', role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'Bash', input: { command: 'ls' } }],
    })
    history.push({
        id: 'result', role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'Bash', output: { type: 'text', value: 'ok' } }],
    })
    for (let i = 7; i < 26; i++) history.push({ id: `tail-${i}`, role: 'assistant', content: `tail-${i}` })
    await a.run('new-message')
    const prompt = JSON.stringify(calls[0].prompt)
    assert.ok(!prompt.includes('"old-0"'), '窗口外前 5 条不发')
    assert.ok(prompt.includes('c1'), 'tool-call 和结果都在窗口内（回退到 idx5，成对不劈）')
    assert.ok(prompt.includes('"tail-7"'), '窗口尾部照发')
})

test('recall("none")：每轮无状态，但 history 不清空——旧消息还在，只追加 compact 标记', async () => {
    const { model, calls } = script([{ text: 'one' }, { text: 'two' }])
    const a = agent('recall-none').model(modelOf(model)).recall('none')
    await a.run('first-message')
    await a.run('second-message')
    assert.ok(!JSON.stringify(calls[1].prompt).includes('first-message'), '第二轮不带第一轮的历史')
    assert.ok(a.history.some(m => (m as { role: string }).role === 'compact'), 'history 完整保留：追加了 compact 标记')
    assert.ok(a.history.length >= 4, '第一轮 user / assistant 还在 history 里')
})

test('permissions ask 超时兜底可配置——默认 reject（安全默认），askDefault 可改 once', async () => {
    // 默认：没人拍板、没人答卡片，超时按 reject——无人值守 = .env 这类 ask 一律不开
    const { model } = script([{ calls: [{ name: 'Bash', input: { command: 'cat .env' }, id: 'e1' }] }, { text: 'sorry' }])
    const a = agent('ask-timeout').model(modelOf(model)).use(bash)
        .permissions({ rules: [{ action: '*', resource: '*', effect: 'ask' }], askTimeout: 30 })
    await assert.rejects(a.run('go'), isNonRetryable)

    // askDefault: once——超时放行这一次
    const second = script([{ calls: [{ name: 'Bash', input: { command: 'cat .env' }, id: 'e2' }] }, { text: 'ok' }])
    const b = agent('ask-timeout-once').model(modelOf(second.model)).use(bash)
        .permissions({
            rules: [{ action: '*', resource: '*', effect: 'ask' }],
            askTimeout: 30,
            askDefault: { decision: 'once' },
        })
    assert.equal((await b.run('go')).text, 'ok')
})

test('denyUnless 匹配带换行的资源（[\\s\\S]，不只 .）', () => {
    const a = agent('newline').permissions({ order: 'tiered', rules: [] }).use(['edit', { fileRegex: '\\.ts$' }])
    assert.equal(a.evaluate('Edit', ['multi\nline.ts']), 'allow')   // 结尾 .ts：放行
    assert.equal(a.evaluate('Edit', ['a.js\nb.txt']), 'deny')       // 中间有换行：旧 . 会卡住漏判成 ask，[\s\S] 走到底 → deny
})

test('坏 fileRegex 在 effectivePermissions 边界清晰报错，不拖到 evaluate 裸抛', () => {
    const a = agent('bad-file-regex').use(['edit', { fileRegex: '(?foo' }])
    assert.throws(() => a.evaluate('Edit', ['a.ts']), /fileRegex/)
})

test('用户规则里的坏 regex 也在 effectivePermissions 边界清晰报错（JSON.stringify 包边界）', () => {
    const a = agent('bad-rule').permissions({ rules: [{ action: 'Bash', resource: "(?foo'", effect: 'deny' }] })
    assert.throws(() => a.evaluate('Bash', ['ls']), /permissions 规则.*"\(\?foo'"/)
})

test('recall("none")：自己的 marker 追加前先替换，三轮不堆 compact', async () => {
    const { model } = script([{ text: 'one' }, { text: 'two' }, { text: 'three' }])
    const a = agent('recall-none').model(modelOf(model)).recall('none')
    await a.run('m1')
    await a.run('m2')
    await a.run('m3')
    const markers = a.history.filter(m => (m as { role: string }).role === 'compact')
    assert.equal(markers.length, 1, '旧 marker 被替换，不累积')
})

test('.use("mcp")：不再静默空转——出可见占位工具，调用时报错指路', async () => {
    const { model, calls } = script([{ calls: [{ name: 'mcp', input: {}, id: 'm1' }] }, { text: 'ok' }])
    const a = agent('mcp').model(modelOf(model)).use('mcp')
    await a.run('go')
    assert.ok(toolNames(calls[0]).includes('mcp'), 'mcp 组展开成名为 mcp 的占位工具，工具表里可见')
    assert.match(JSON.stringify(calls[1].prompt), /没有实现/, '调用时报错指路：.use() 一个同名工具对象')
})

test('Agent.Tool.load：SDK Agent 挂着 agent-core 的读取器，文件读成工具对象喂 .use() 全链路跑通', async () => {
    // 透传证明：SDK Agent.Tool 就是 agent-core 的 Tool（同一个引用，不是另造轮子）
    assert.equal(Agent.Tool, CoreAgent.Tool, 'Agent.Tool 是 agent-core 读取器的原样透传')

    // 工具文件：export default 一个工具对象（core 契约），子进程里执行
    const dir = tempDir({
        'echo-tool.js': "export default { name: 'echoTool', description: '回显', "
            + "parameters: { type: 'object', properties: { x: { type: 'number' } } }, "
            + "async run(args) { return { echoed: args.x } } }\n",
    })
    const tools = await Agent.Tool.load([dir])
    assert.equal(tools.length, 1)
    assert.equal(tools[0].name, 'echoTool', '元数据从文件现读')

    // 端到端：读成的工具喂 .use()，模型调它、子进程执行、结果回给模型
    const { model, calls } = script([
        { calls: [{ name: 'echoTool', input: { x: 2 }, id: 't1' }] }, { text: 'ok' },
    ])
    // Agent.Tool.load 读成 agent-core Tool（parameters 是 core 的 JSONSchema7 类型名、run 拿 core 的 ToolContext）；
    // UseInput 要 SDK 的 ToolDefinition（parameters 是 zod 或现成 JSON Schema 对象）。形状相同类型名不同，cast 收口这一处
    const a = agent('loaded-tool').model(modelOf(model)).use(tools[0] as unknown as UseInput)
    assert.equal((await a.run('go')).text, 'ok')
    assert.match(JSON.stringify(calls[1].prompt), /"echoed":\s*2/, '第二笔请求带着子进程执行的结果')
})

// ================= 匹配器语法细节（permissions.ts 的三种 resource 语法 + action 类 + 合并规则） =================

test('资源匹配：通配符 * 任意串、? 恰好一个字符', () => {
    const a = agent('wildcard').permissions({
        order: 'last-wins',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'Bash', resource: 'git push *', effect: 'deny' },
            { action: 'Bash', resource: 'git?? status', effect: 'deny' },
        ],
    })
    assert.equal(a.evaluate('Bash', ['git push origin main']), 'deny')
    assert.equal(a.evaluate('Bash', ['gitxx status']), 'deny')      // ?? 恰好两个字符
    assert.equal(a.evaluate('Bash', ['git status']), 'allow')       // 字符数不够，? 不匹配
})

test('资源匹配：gitignore——deny/ask 任意深度匹配 basename，allow 只从头 anchor，** 跨目录', () => {
    const a = agent('gitignore').permissions({
        order: 'tiered',
        rules: [
            { action: 'Read', resource: '/workspace/**', effect: 'allow' },
            { action: 'Read', resource: 'secrets/*', effect: 'deny' },
        ],
    })
    assert.equal(a.evaluate('Read', ['/workspace/app.ts']), 'allow')
    assert.equal(a.evaluate('Read', ['workspace/app.ts']), 'ask')        // allow 是 anchor 的：不匹配 → 落 defaultMode（default = 问人）
    assert.equal(a.evaluate('Read', ['secrets/key.pem']), 'deny')
    assert.equal(a.evaluate('Read', ['deep/secrets/key.pem']), 'deny')   // deny 任意深度
})

test('gitignore 裸词深度前缀带分隔符：.env 命中任意深度的 a/.env，不命中 prod.env', () => {
    const a = agent('gitignore-depth').permissions({
        order: 'tiered',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'Read', resource: '.env', effect: 'deny' },
        ],
    })
    assert.equal(a.evaluate('Read', ['.env']), 'deny')        // 根目录 .env：basename 匹配
    assert.equal(a.evaluate('Read', ['a/.env']), 'deny')      // 深一层：前缀 a/
    assert.equal(a.evaluate('Read', ['a/b/.env']), 'deny')    // 深多层
    assert.equal(a.evaluate('Read', ['prod.env']), 'allow')   // 裸词匹配 basename 而非后缀：prod.env 不是 .env 本身
})

test('gitignore ~ home 展开：模式与资源路径分隔符统一（Windows 反斜杠），~/.ssh/** 命中', () => {
    // Windows 静默失效的探针：homedir() 给反斜杠，模式里写 /，展开后混分隔符会永不匹配。
    // 资源用 homedir() 拼，两平台都成立：win32 = C:\Users\x\.ssh\id_rsa，POSIX = /home/x/.ssh/id_rsa。
    const a = agent('ssh').permissions({
        order: 'tiered',
        rules: [{ action: 'Read', resource: '~/.ssh/**', effect: 'deny' }],
    })
    assert.equal(a.evaluate('Read', [join(homedir(), '.ssh', 'id_rsa')]), 'deny')
})

test("资源匹配：'!' 开头是 gitignore 否定（内层模式不匹配时才匹配）", () => {
    const a = agent('negation').permissions({
        order: 'last-wins',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'Read', resource: '!*.env', effect: 'deny' },
        ],
    })
    assert.equal(a.evaluate('Read', ['.env']), 'allow')        // 匹配 *.env → 否定不成立 → 落 allow
    assert.equal(a.evaluate('Read', ['notes.txt']), 'deny')    // 不匹配 *.env → 否定成立 → deny
    assert.equal(a.evaluate('Write', ['notes.txt']), 'allow')  // action 不匹配，规则碰不到
})

test('资源匹配：完整 regex（^ 开头被认作 regex），negative lookahead 生效', () => {
    const a = agent('regex').permissions({
        order: 'last-wins',
        rules: [
            { action: 'Edit', resource: '*', effect: 'deny' },
            { action: 'Edit', resource: '^(?!.*\\.test\\.)[\\w-]+\\.ts$', effect: 'allow' },
        ],
    })
    assert.equal(a.evaluate('Edit', ['app.ts']), 'allow')       // 匹配 regex → 后写的 allow 赢
    assert.equal(a.evaluate('Edit', ['app.test.ts']), 'deny')   // negative lookahead 挖掉测试文件
    assert.equal(a.evaluate('Edit', ['a/b.ts']), 'deny')        // regex 里没有 /，不匹配
})

test("动作类 'shell' 收一族工具名，大小写不敏感", () => {
    const a = agent('shell').permissions({
        order: 'last-wins',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: 'shell', resource: 'rm *', effect: 'deny' },      // deny 写在 allow 后：last-wins 下后者赢
        ],
    })
    assert.equal(a.evaluate('bash', ['rm -rf /']), 'deny')
    assert.equal(a.evaluate('Bash', ['rm -rf /']), 'deny')
    assert.equal(a.evaluate('powershell', ['rm x']), 'deny')
    assert.equal(a.evaluate('Read', ['rm x']), 'allow')                 // 非 shell 族不受 shell 规则管
})

test('多资源合并：any deny > any ask > 全 allow 才 allow', () => {
    const a = agent('multi-resource').permissions({
        order: 'last-wins',
        rules: [
            { action: '*', resource: '*', effect: 'allow' },
            { action: '*', resource: '*.env', effect: 'ask' },
            { action: 'Read', resource: 'secret*', effect: 'deny' },
        ],
    })
    assert.equal(a.evaluate('Read', ['ok.txt']), 'allow')
    assert.equal(a.evaluate('Read', ['.env']), 'ask')
    assert.equal(a.evaluate('Read', ['secret.key']), 'deny')
    assert.equal(a.evaluate('Read', ['ok.txt', '.env']), 'ask')        // ask 压过 allow
    assert.equal(a.evaluate('Read', ['.env', 'secret.key']), 'deny')   // deny 压过 ask
})

test('.use(["edit", { fileRegex }]) 翻译成规则对：deny 全部 + allow 匹配（last-wins 下 allow 赢）', () => {
    const a = agent('file-regex').use(['edit', { fileRegex: '\\.ts$' }])
    assert.equal(a.evaluate('Edit', ['app.ts']), 'allow')
    assert.equal(a.evaluate('Edit', ['app.js']), 'deny')
    assert.equal(a.evaluate('Write', ['app.ts']), 'allow')             // edit 组成员 Edit + Write 都翻译
    assert.equal(a.evaluate('Write', ['app.js']), 'deny')
    assert.equal(a.evaluate('Read', ['app.js']), 'allow')              // 组外走 base policy 的 allow-all
})

test('PermissionDecision：decision 枚举含 once / always / reject（permissions ask 的三种 verdict）', () => {
    const verdicts: PermissionDecision[] = [{ decision: 'always' }, { decision: 'reject', reason: '人说不行' }, { decision: 'once' }]
    assert.deepEqual(verdicts.map(v => v.decision), ['always', 'reject', 'once'])
    // 引擎侧的接法：always 记进实例（同工具同资源不再问）、once 放行不记、reject 按 deny 处理——上面的 verdict 测试跑的就是这三条路
})

test('tiered + fileRegex：否定 deny 先拦不匹配文件，匹配文件落 allow tier，两种排序同结果', () => {
    // fileRegex 翻译产出规则对：deny「不匹配」（否定 regex）+ allow「匹配」。
    // tiered：deny tier 先命中不匹配文件，匹配文件落 allow tier；last-wins：allow 写在 deny 后，匹配文件赢。
    const lastWins = agent('file-regex-last-wins').permissions({ order: 'last-wins' }).use(['edit', { fileRegex: '\\.ts$' }])
    assert.equal(lastWins.evaluate('Edit', ['app.ts']), 'allow')
    assert.equal(lastWins.evaluate('Edit', ['app.js']), 'deny')
    const tiered = agent('file-regex-tiered').permissions({ order: 'tiered' }).use(['edit', { fileRegex: '\\.ts$' }])
    assert.equal(tiered.evaluate('Edit', ['app.ts']), 'allow')     // 匹配文件：deny tier 的否定不命中，allow tier 接住
    assert.equal(tiered.evaluate('Edit', ['app.js']), 'deny')      // 不匹配：deny tier 的否定先命中
})

test('recall("near") 纯 assistant 历史：窗口里没有 user，切在窗口头（asst-10），折 compact 标记', async () => {
    const { model, calls } = script([{ text: 'ok' }])
    const a = agent('recall-near').model(modelOf(model)).recall('near')
    // 塞 30 条纯 assistant 历史（超出 NEAR_MESSAGES=20 的窗口）：没有 user 切点 → 切在窗口头，不再静默全量
    for (let i = 0; i < 30; i++) a.history.push({ id: `asst-${i}`, role: 'assistant', content: `asst-${i}` })
    await a.run('new-message')
    const prompt = JSON.stringify(calls[0].prompt)
    assert.ok(!prompt.includes('asst-0"'), '窗口外前 10 条不发')
    assert.ok(prompt.includes('asst-10'), '窗口头 asst-10 发')
    assert.ok(prompt.includes('asst-29'))
    assert.ok(prompt.includes('new-message'))
    assert.ok(a.history.some(m => (m as { role: string }).role === 'compact'), '折了 compact 标记')
})
