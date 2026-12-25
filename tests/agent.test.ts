/*
 agent 主体测试：builder 写 spec、Agent.from 重建、run / swap / stop / emit 的行为。
 假模型用 tests/helpers.ts 的 script()：手搓 LanguageModel，按脚本回放，全程没有网络。
 跑法：npm test。
*/

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { agent, Agent, when } from '../src/index.js'
import type { Answer, PermissionsConfig, RunEvent } from '../src/index.js'
import { resetTestIsolation, script, systemOf, toolNames, modelOf, tempDir, echo, chunksOf, streamOf } from './helpers.js'

// 隔离担保：store 注册表 / bus 订阅 / ask 待答表都是模块级——每个测试前清一遍，测试互不串（句柄都在测试体内建）。
beforeEach(resetTestIsolation)

test('builder：六个方法全写 spec 字段，链式返回自身', () => {
    const a = agent('coder')
    const perms: PermissionsConfig = { order: 'tiered', rules: [{ action: 'Bash', resource: 'git push *', effect: 'deny' }] }
    assert.equal(a.model({ model: 'm' }), a)                       // .model() 写 spec.model 并返回自身（可链式）
    assert.equal(a.system('你是一名编码助手'), a)                    // .system() 写 spec.system
    assert.equal(a.use(echo), a)                                   // .use() 写 spec.use
    assert.equal(a.recall('far'), a)                               // .recall() 写 spec.recall
    assert.equal(a.permissions(perms), a)                          // .permissions() 写 spec.permissions
    assert.equal(a.workingDir('/tmp'), a)                          // .workingDir() 写 spec.workingDir
    a.spec.description = '通用编码'                                       // description 是 spec 字段不是 builder 方法（types.ts 契约）
    assert.equal(a.name, 'coder')                                   // agent() 收的名字进 spec.name
    assert.equal(a.spec.use![0], echo)                        // spec 原样存着 .use() 收到的对象
    assert.deepEqual(a.spec.model, { model: 'm' })                   // spec.model 是 .model() 传的
    assert.equal(a.spec.system, '你是一名编码助手')                    // spec.system 是 .system() 传的
    assert.equal(a.spec.recall, 'far')                               // spec.recall 是 .recall() 传的
    assert.deepEqual(a.spec.permissions, perms)                      // spec.permissions 是 .permissions() 传的
    assert.equal(a.spec.workingDir, '/tmp')                          // spec.workingDir 是 .workingDir() 传的
    assert.equal(a.spec.description, '通用编码')                     // spec 字段直接赋值也生效（description 没有 builder 方法）
})

test('.system() 对象形式：prompt + memory 四段原样进 spec', () => {
    const memory = { project: 'CLAUDE.md', user: '~/.claude/CLAUDE.md', rules: '.claude/rules/*.md', auto: true }
    const a = agent('cc').system({ prompt: 'You are Claude Code.', memory })
    assert.deepEqual(a.spec.system, { prompt: 'You are Claude Code.', memory })
})

test('run 时组装 memory：project 文件拼进 system，rules 通配目录按名排序，缺文件不报错', async () => {
    const dir = tempDir({
        'AGENTS.md': '# 项目规矩\n小心改动',
        '.claude/rules/b.md': '规则 B',
        '.claude/rules/a.md': '规则 A',
    })
    const { model, calls } = script([{ text: 'ok' }])
    const a = agent('m').model(modelOf(model))
        .system({ prompt: 'base', memory: { project: 'AGENTS.md', rules: '.claude/rules/*.md' } })
        .workingDir(dir)
    await a.run('go')
    const system = systemOf(calls[0])!
    assert.match(system, /^base\n\n## 项目记忆\n# 项目规矩\n小心改动/)   // prompt 打底，memory 按段拼在后面
    assert.match(system, /## 规则\n规则 A\n\n规则 B/)                     // 通配目录按文件名排序

    // memory 文件缺失：只剩 prompt，不报错
    const bare = agent('m2').model(modelOf(model))
        .system({ prompt: 'base', memory: { project: 'MISSING.md' } })
        .workingDir(dir)
    await bare.run('go')
    assert.equal(systemOf(calls[1]), 'base')
})

test('run：返回 Answer（reason / text / steps / usage），onEvent 流式透传', async () => {
    const { model } = script([{ text: '你好呀' }])
    const a = agent('t').model(modelOf(model))
    const events: RunEvent[] = []
    const answer = await a.run('go', { onEvent: e => { events.push(e) } })
    assert.equal(answer.reason, 'no-tool')
    assert.equal(answer.text, '你好呀')
    assert.equal(answer.steps, 1)
    assert.equal(answer.usage.inputTokens, 10)
    assert.equal(answer.usage.totalTokens, 15)
    assert.ok(events.some(e => e.type === 'text-delta' && e.text === '你好呀'), 'onEvent 应收到文字流')
})

test('run：工具调用一圈——模型调工具、工具执行、结果回给模型、再回答', async () => {
    const { model, calls } = script([
        { calls: [{ name: 'echo', input: { x: 7 }, id: 'call_1' }] },
        { text: 'done' },
    ])
    const a = agent('t').model(modelOf(model)).use(echo)
    const answer = await a.run('go')
    assert.equal(answer.text, 'done')
    assert.equal(answer.steps, 2)
    assert.deepEqual(toolNames(calls[0]), ['echo'])                    // 第一笔请求带上了工具表
    assert.match(JSON.stringify(calls[1].prompt), /"echoed":\s*7/)     // 第二笔请求带着工具结果
    assert.ok(a.history.some(m => (m as { role?: string }).role === 'tool'), 'history 里应有工具结果消息')
})

test('run：非字符串输入序列化成 JSON 文本给模型', async () => {
    const { model, calls } = script([{ text: 'ok' }])
    const a = agent('t').model(modelOf(model))
    await a.run({ task: 'adas', n: 3 })
    const user = calls[0].prompt.find(m => m.role === 'user')!   // 这笔请求必有 user 消息：find 必中
    // AI SDK 把字符串输入包成内容块数组发出去：取 text 块断言 JSON 原文
    const text = (user.content as { type: string; text?: string }[]).find(part => part.type === 'text')?.text
    assert.equal(text, '{"task":"adas","n":3}')
})

test('.use()：组名展开成成员工具名，真实实现优先于占位', async () => {
    const { model, calls } = script([{ text: 'ok' }])
    const a = agent('t').model(modelOf(model)).use('read', ['edit', { fileRegex: '\\.ts$' }], 'command', echo)
    await a.run('go')
    // read → Read；edit → Edit + Write；command → Bash；echo 是真实工具
    assert.deepEqual(toolNames(calls[0]), ['Bash', 'Edit', 'Read', 'Write', 'echo'])
})

test('recall("none")：run 前把历史折进 compact 标记，每轮无状态（history 不截断）', async () => {
    const { model, calls } = script([{ text: 'one' }, { text: 'two' }])
    const a = agent('t').model(modelOf(model)).recall('none')
    await a.run('first-message')
    await a.run('second-message')
    assert.ok(!JSON.stringify(calls[1].prompt).includes('first-message'), '第二轮不该带着第一轮的历史')
})

test('Agent.from：从 JSON spec 重建实例，带上的历史跟着进请求', async () => {
    const { model, calls } = script([{ text: 'ok' }])
    const a = Agent.from(
        { name: 'resumed', model: modelOf(model), system: 's' },
        { history: [{ id: 'm1', role: 'user', content: 'earlier-context' }], id: 'session-1' },
    )
    assert.equal(a.name, 'resumed')
    assert.equal(a.history.length, 1)
    await a.run('now')
    assert.match(JSON.stringify(calls[0].prompt), /earlier-context/)   // 历史带进了请求
    assert.ok(a.history.length >= 3)                                    // earlier + now + assistant
})

test('swap：换 spec 保留 history，下一轮生效', async () => {
    const { model, calls } = script([{ text: 'one' }, { text: 'two' }])
    const a = agent('t').model(modelOf(model)).system('第一个角色')
    await a.run('go')
    const before = a.history.length
    a.swap({ name: 'architect', model: modelOf(model), system: '第二个角色' })
    assert.equal(a.name, 'architect')
    await a.run('again')
    assert.ok(a.history.length >= before + 2, 'history 没被清空，接着长')
    assert.equal(systemOf(calls[0]), '第一个角色')
    assert.equal(systemOf(calls[1]), '第二个角色')                      // 下一轮用新 spec
})

test('stop()：跑着的 run 被取消，StopFailure 事件触发', async () => {
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let releaseGate!: () => void
    const gate = new Promise<void>(resolve => { releaseGate = resolve })
    // 慢模型：doStream 先卡住，等测试放行再回话——stop() 正好插在中间
    const slow = {
        specificationVersion: 'v4' as const,
        provider: 'test' as const,
        modelId: 'slow',
        async doStream() {
            markStarted()
            await gate
            return { stream: streamOf(chunksOf({ text: 'late' })) }     // chunk 形状复用 helpers（finish / usage 在 chunksOf 里）
        },
        async doGenerate() { return { content: [], warnings: [] } },     // ScriptedModel 要它；这个测试只走 doStream
    }
    const failures: unknown[] = []
    const h = when('StopFailure', { run: e => { failures.push(e) } })
    const a = agent('t').model(modelOf(slow))
    const running = a.run('go')
    await started
    a.stop()
    releaseGate()
    await assert.rejects(running)
    assert.ok(failures.length >= 1, 'StopFailure 应触发')
    h.cancel()
})

test('stop() 在 run 之前是空操作：core 第一次 run 才建，没什么可取消', async () => {
    const { model } = script([{ text: 'ok' }])
    const a = agent('t').model(modelOf(model))
    a.stop()
    const answer = await a.run('go')
    assert.equal(answer.text, 'ok')
})

test('emit：没人订阅返回 undefined；订阅了返回第一个非 undefined 的 decision', async () => {
    const a = agent('emit-a')                             // emit 只走 bus：不需要模型
    const b = agent('emit-b')
    assert.equal(await a.emit('SessionStart', { type: 'startup' }), undefined)

    const seen: unknown[] = []
    const h = when('UserPromptSubmit', {
        agent: b,
        run: payload => { seen.push(payload); return { decision: 'deny', reason: 'org policy' } },
    })
    assert.equal(await a.emit('UserPromptSubmit', { prompt: 'x' }), undefined)   // agent 过滤：只认 b 的 emit
    assert.equal(seen.length, 0)
    assert.deepEqual(await b.emit('UserPromptSubmit', { prompt: 'y' }), { decision: 'deny', reason: 'org policy' })
    assert.deepEqual(seen, [{ prompt: 'y' }])
    h.cancel()
})

test('emit：decision 取第一个非 undefined，后面的订阅照跑', async () => {
    const a = agent('agg')                                // emit 只走 bus：不需要模型
    let secondRan = 0
    const h1 = when('Notification', { run: () => ({ decision: 'allow' }) })
    const h2 = when('Notification', { run: () => { secondRan++; return { decision: 'deny' } } })
    assert.deepEqual(await a.emit('Notification', {}), { decision: 'allow' })
    assert.equal(secondRan, 1)
    h1.cancel()
    h2.cancel()
})

test('run 正常收尾触发 Stop 事件，载荷带着 answer', async () => {
    const { model } = script([{ text: 'finished' }])
    const stops: { answer: Answer }[] = []
    const h = when<{ answer: Answer }>('Stop', { run: e => { stops.push(e) } })
    const a = agent('t').model(modelOf(model))
    await a.run('go')
    assert.equal(stops.length, 1)
    assert.equal(stops[0].answer.text, 'finished')
    h.cancel()
})
