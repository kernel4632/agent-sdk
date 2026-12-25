/*
  把所有 examples 对本地假服务真跑一遍：每个 flow 真执行，模型请求真发出去（127.0.0.1，OpenAI chat 协议 SSE）。
  加一个示例 = 往 examples/ 放一个文件，这里不用改。示例文件的约定（run-examples 自动发现）：
    ① 导出一个带 .run 的 flow（有 .run 的导出就是它，不用登记名字）；
    ② export const demoInput = (context) => 跑它用的 input；context = { workdir: 临时 git 仓库, baseURL: 假服务 }；
    ③ export const reply = (system, context) => 假模型分派脚本（ReplyStep 形 { text? / calls? }），
      不匹配返回 undefined——服务按发现顺序逐示例试，第一个非 undefined 的回复生效；都没匹配兜底 'ok' 并警告。
  没有 flow 导出的文件（model.ts 这类共用配置）跳过。
  跑法：node --import ./scripts/ts-resolve.mjs scripts/run-examples.ts
  先 build（examples 导入 'agent-sdk' 解析到 dist），再逐个跑示例，最后汇一张结果表。
*/

import { spawnSync, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// 假模型服务共用夹具：SSE 回复体生成（build.ts / tests/helpers.ts 用同一份）
import { sseBody } from './fake-model.ts'
import type { ReplyStep } from './fake-model.ts'

const root = fileURLToPath(new URL('../', import.meta.url))

// --- 1. 先 build：examples 导入 'agent-sdk'，包出口指 dist ---
const build = spawnSync(process.execPath, [join(root, 'scripts', 'build.ts')], { cwd: root, stdio: 'inherit' })
if (build.status !== 0) process.exit(build.status ?? 1)

// --- 2. roo 的 checkpoint 要 git 仓库：建一个临时仓库当 workdir ---
const workdir = mkdtempSync(join(tmpdir(), 'agent-sdk-examples-'))
execFileSync('git', ['init', '--quiet', workdir])
execFileSync('git', ['-C', workdir, 'config', 'user.email', 'examples@agent-sdk.test'])
execFileSync('git', ['-C', workdir, 'config', 'user.name', 'examples'])

// --- 3. 假模型服务：分派知识住在各示例文件的 reply 导出里（约定见文件头），服务逐示例试 ---
// OpenAI chat 协议请求体的最小形状：只读 messages 里 system 的 content（分派回复靠它）
type ChatRequest = { messages?: { role?: string; content?: unknown }[] }

// 示例交给 run-examples 的两件（约定见文件头）；flow 导出按"有 .run 的就是它"找
type ExampleContext = { workdir: string; baseURL: string }
type ExampleHarness = {
    demoInput: (context: ExampleContext) => unknown
    reply: (system: string, context: ExampleContext) => ReplyStep | undefined
}

const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
        const request = JSON.parse(body || '{}') as ChatRequest
        const system = (request.messages ?? []).find(m => m.role === 'system')?.content
        const text = typeof system === 'string' ? system : ''               // system 可能缺：按空串分派，兜底规则接住
        // 分派：逐示例试 reply，第一个非 undefined 生效。请求都在跑示例时发出，examples 此刻已收集完
        let step: ReplyStep | undefined
        for (const example of examples) {
            step = example.harness.reply(text, context)
            if (step) break
        }
        if (!step) {
            // 兜底静默回 'ok' 会藏住提示词漂移——examples 改了措辞、reply 没跟上，这里没人知道
            console.warn(`[run-examples] 没匹配到分派规则的 system：${text.slice(0, 60)}`)
            step = { text: 'ok' }
        }
        // SSE 三段（内容块、收尾块带 usage、[DONE]）：形状住 scripts/fake-model.ts（build / helpers 共用同一份）
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sseBody(step))
    })
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`   // listen(0) 成功后 address 必是 AddressInfo（带 port）
const context: ExampleContext = { workdir, baseURL }

// --- 4. env 指向假服务（examples 模块加载时读）---
process.env.SDK_MODEL = 'mock'
process.env.SDK_BASE_URL = baseURL
process.env.SDK_API_KEY = 'test'
process.env.SDK_ASK_TIMEOUT = '100'          // 演示不等真人：ask 超时落 default

// --- 5. 自动发现示例：examples/ 顶层每个 .ts，导出带 .run 的就是示例 ---
type Example = { file: string; flow: { run(input: unknown): Promise<unknown> }; harness: ExampleHarness }
const examples: Example[] = []
for (const name of readdirSync(join(root, 'examples')).filter(name => name.endsWith('.ts')).sort()) {
    const mod = await import(`../examples/${name.replace(/\.ts$/, '')}.js`) as Record<string, unknown>
    const flow = Object.values(mod).find(value =>
        typeof value === 'object' && value !== null && typeof (value as { run?: unknown }).run === 'function') as Example['flow'] | undefined
    if (!flow) continue                                                              // 没有 flow 导出 = 共用配置（model.ts），不是示例
    examples.push({ file: name, flow, harness: mod as unknown as ExampleHarness })
}

// --- 6. 逐个示例真跑 ---
let failed = 0
try {
    for (const { file, flow, harness } of examples) {
        try {
            const started = Date.now()
            const result = await flow.run(harness.demoInput(context))
            const brief = JSON.stringify(result).slice(0, 110)
            console.log(`✔ ${file.padEnd(16)} ${String(Date.now() - started).padStart(5)}ms  ${brief}`)
        } catch (error) {
            failed++
            console.error(`✘ ${file}: ${error instanceof Error ? error.stack : error}`)
        }
    }
} finally {
    rmSync(workdir, { recursive: true, force: true })    // 临时 git 仓库用完就删：示例跑完不再需要，不留系统临时目录
}

server.closeAllConnections()
server.close()
console.log(failed ? `\n${failed} / ${examples.length} 个示例失败` : `\n全部 ${examples.length} 个示例跑通`)
process.exit(failed ? 1 : 0)
