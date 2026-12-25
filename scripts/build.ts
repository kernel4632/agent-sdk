/*
 agent-sdk 构建：tsc 产出 dist/（js + d.ts + map），然后对产物自检——
 导入 dist/index.js，跑一条真 flow（store + agent + 本地假 HTTP 模型服务），产物能用才算成功。
 调用：node scripts/build.ts（npm run build 走它）。
*/

import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// FlowContext 从源码进口（type-only，运行时被剥掉）：全新 clone 没有 dist，'agent-sdk' 指到 dist 解析不到——鸡生蛋在这断
import type { FlowContext } from '../index.ts'
// 验收契约单一登记处（tests/index.test.ts 用同一份）；.ts 说明符是 node 原生跑脚本的约定
import { EXPECTED_EXPORTS } from './expected-exports.ts'
import { sseBody } from './fake-model.ts'

const root = fileURLToPath(new URL('../', import.meta.url))   // 项目根目录，按本文件位置算

// --- 1. tsc 构建：先整个删掉 dist/——tsc 不清 outDir，不删的话源码删掉的文件会在 dist 里留陈旧残留 ---
rmSync(join(root, 'dist'), { recursive: true, force: true })
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const tscConfig = join(root, 'tsconfig.build.json')
const tsc = spawnSync(process.execPath, [tscBin, '-p', tscConfig], { cwd: root, stdio: 'inherit' })
if (tsc.status !== 0) throw new Error('tsc 构建失败')

// --- 2. 产物自检：dist 对着本地假模型服务跑一条真 flow ---
// 假服务：OpenAI chat 协议（SSE 流式），一句话回 'build-ok'；SSE 回复体形状住 scripts/fake-model.ts（三处共用）
const server = createServer((req, res) => {
    req.resume()                                              // 请求体读完（内容不关心），'end' 才触发
    req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sseBody({ text: 'build-ok' }))
    })
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as AddressInfo).port          // listen(0) 成功后 address 必是 AddressInfo（带 port）
try {
    // 公共出口契约：导出集合与 EXPECTED_EXPORTS 精确相等（不只查存在——多了少了都算违规）
    const sdk = await import(pathToFileURL(join(root, 'dist', 'index.js')).href)
    const keys = Object.keys(sdk).sort()
    const expectedSorted = [...EXPECTED_EXPORTS].sort()
    if (JSON.stringify(keys) !== JSON.stringify(expectedSorted)) {
        throw new Error('dist 导出集合与 EXPECTED_EXPORTS 不一致'
            + `\n  实际：${keys.join(', ')}`
            + `\n  期望：${expectedSorted.join(', ')}`)
    }

    // 真 flow：store.json + agent（HTTP 假模型）+ serialize
    const note = sdk.store.json('build-check', { scope: 'task', default: 'none' })
    const worker = sdk.agent('build-worker').model({
        model: 'mock',
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: 'test',
        protocol: 'chat',
    })
    const check = sdk.flow('build-check', async (context: FlowContext) => {
        const answer = await worker.run(context.input)
        note.save(answer.text)
        return answer.text
    })
    const text = await check.run('hello')
    if (text !== 'build-ok') throw new Error(`flow 结果不对：${text}`)
    if (note.load() !== 'build-ok') throw new Error('store op 没生效')
    const ir = JSON.parse(check.serialize())
    if (ir.name !== 'build-check' || ir.nodes.length === 0) throw new Error('serialize IR 不对')
    console.log(`build 自检通过：dist/ 有 ${EXPECTED_EXPORTS.length} 个导出，`
        + `flow 跑通（回答 "${text}"，IR ${ir.nodes.length} 个节点）`)
} finally {
    server.closeAllConnections()
    server.close()
}
