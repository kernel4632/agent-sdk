/*
 ask——人在环路：暂停执行等人回答，zod 校验通过后继续。timeout 到了用 default，不挂死。

 调用示例：
   import { ask } from '@kernel4632/agent-sdk'
   import { z } from 'zod'                            // schema 用 zod 写（ask 本体只用 parse 方法，见下方跨文件契约）
   const { choice } = await ask('允许 Bash？', z.object({ choice: z.enum(['once', 'always', 'reject', 'reject-always']) }), {
     options: ['once', 'always', 'reject', 'reject-always'],   // 确认卡片候选项，UI 渲染成按钮（和 schema enum 对齐：枚举外的回答过不了校验）
     default: { choice: 'once' },                     // timeout 到了用这个值，不挂死
     timeout: 60_000,                                 // 毫秒
     comment: true,                                   // 卡片带留言栏；要收到留言就把 comment 字段写进 schema
     // event: 'PermissionRequest',                   // 卡片走哪个生命周期事件；默认 Elicitation
   })
   // 示例里的枚举是 userland 自定义的（四值，任意形状）；permissions 引擎发起的卡片用 SDK 的 ASK_DECISIONS（once / always / reject，types.ts）。

   // 人的回答入口挂 ask.answer：八个主体之外不添第九个顶层导出。
   // app 是宿主 express 的 app 实例（const app = express()）：POST /api/answer 是人回答进来的端点。
   app.post('/api/answer', (req, res) => {
     ask.answer(req.body.id, req.body.value)   // zod 校验不过直接抛，宿主回 400 带原因
     res.end()
   })

 完整链路（宿主后端接好两个端点）：
   ① ask() 登记 pending 表（id → promise），经 bus 发卡片事件（opts.event，默认 Elicitation；
      permissions 引擎发起的传 PermissionRequest），payload：{ id, prompt, tool?, options, comment }。
      tool 是卡片针对的工具名（opts.tool，permissions 引擎传）：matcher 订阅按它过滤卡片（subject = tool）。
   ② 宿主 SSE 订阅这两个事件（when('Elicitation' / 'PermissionRequest', { run: card => sse.push(card) })
      ），把确认卡片（id + prompt + options）推给前端。
   ③ 人回答 → 宿主 POST /api/answer { id, value } 路由调 ask.answer(id, value)。
   ④ answer 用 ask 时登记的 schema 做 zod 校验：value 不对直接抛（宿主回 400，
      ask 继续 pending 等重答）；对了 resolve ask 的 promise → 执行继续。

 拍板通道（两条，谁先算谁，都过同一套 schema）：
   ① bus decision：卡片事件的订阅者（userland 持久化记录 / 自动批准）当场返回非 undefined
      decision → 按 ask 的 schema 转成答案直接 resolve，不等真人；
      过不了 schema → ask 以该错误 reject（订阅者返回的形状不对，明确报）。
   ② ask.answer(id, value)：真人回答，走 zod 校验。没人拍板时唯一的通道。
   ask<T> 的返回恒是 T：通道 ① 的 decision 要带 schema 的字段——schema 是 { choice }，
   decision 就该回 { choice: 'always' }，不是 { decision: 'always' }。

 PermissionRequest 同一事件承载两种形状，按 payload 有没有 id 字段判别：
   - 探针（引擎侧主动问裁决，agent.ts 的 permissions 引擎发）：{ tool, resources }，
     decision = when('PermissionRequest') 订阅者的返回值；
   - 卡片（ask 发的）：{ id, prompt, tool?, options, comment }，拍板走上面两条通道。
   Elicitation 只承载卡片形状。

 三种调用方：permissions 引擎（ask 规则触发，event 传 PermissionRequest——卡片和权限请求
 合成一个事件，别在 when('PermissionRequest') 的处理器里再默认发 Elicitation 绕圈）、
 flow body（直接调，收尾确认）、模型的工具（userland 包一个 ask 工具，模型调它问人）。

 跨文件契约：
   - 卡片事件走 when.ts 的 bus；ask 只发事件，SSE 推送和 POST 路由都是宿主的事。
   - 卡片和探针的 agent 过滤不同：探针由 agent.ts 发时带本实例当 source（when('PermissionRequest', { agent })
     的订阅收得到、能拍板）；卡片的 bus.emit 不带实例——带 agent 过滤的订阅只收探针收不到卡片。
     要收卡片就别加 agent 过滤，或宿主按 payload.id 分派。
   - matcher 过滤按 subject（utils/match.ts 的 subjectOf，第一字段是 tool）：卡片给了 opts.tool 就带 tool，
     matcher 订阅（如 when('PermissionRequest', { matcher: 'Bash' })）探针和卡片都收得到；
     没给 tool 的卡片没有 subject，matcher 订阅收不到（无 subject 载荷谁都不中，when.ts 契约），
     只能不带 matcher 订阅、宿主按 payload.id 分派。
   - schema 只用到 zod 的 parse 方法（结构类型，本文件不 import zod）。
   - 记录（recordNode）来自 utils/recording.ts（注册表叶子，flow.ts 顶层装实现）：
     一次 ask 调用记一个 ask 节点（prompt / tool / options / default / timeout / comment / event 原样记，
     schema 是闭包不进 JSON；default 进 IR 前 stripApiKey 剥掉 apiKey；重放按这些字段落地，卡片语义不静默变）。
*/

import { randomUUID } from 'node:crypto'             // 问题编号：ask.answer 按 id 找回这个问题
import { bus } from './when.js'                      // 卡片事件分发（Elicitation / PermissionRequest）
import { stripApiKey } from './utils/api-key.js'     // default 进 IR 前递归剥 apiKey（和 store json default / serializeSpec 共用一份）
import { recordNode } from './utils/recording.js'    // 蓝图记录：一次 ask 调用记一个 ask 节点
import { AskTimeoutError } from './utils/errors.js'  // 没给 default 又超时：以它拒绝，不挂死
import type { AskEvent } from './types.js'

export type AskOpts<T = unknown> = {
    timeout?: number          // 毫秒（0 = 立即超时落 default）；timeout 到了用 default（没给则以 AskTimeoutError 拒绝）
    default?: T               // timeout 兜底值
    options?: string[]        // 确认卡片候选项（如 ['once', 'always', 'reject-always']）
    comment?: boolean         // 卡片是否带留言栏；要收到留言就把 comment 字段写进 schema
    tool?: string             // 卡片针对的工具名：进卡片载荷的 tool 字段，matcher 订阅按它过滤卡片（subject = tool，见文件头契约）
    // 卡片走哪个生命周期事件（类型 AskEvent，全集见 types.ts）；默认 Elicitation（flow / 模型工具直接调），permissions 引擎传 PermissionRequest
    event?: AskEvent
}

// 待答表：id → 等待中的回答。ask 登记，answer 或 timeout 移除。
// 表是异质的（每个 ask 带自己的 schema / 回答形状）：resolve / schema 诚实抹成 unknown，
// 类型安全由 askOnce 的闭包承担——set 时 value as T 就是那唯一的边界 cast。
type Pending = {
    resolve: (value: unknown) => void               // 把 zod 校验过的值交回 ask 的调用方
    schema: { parse: (value: unknown) => unknown }  // ask 时登记的 zod schema（只用 parse）
    timer: ReturnType<typeof setTimeout> | undefined
}
const pending = new Map<string, Pending>()

/** 测试隔离钩子（不进包公共出口）：清空待答表。
 *  发出去的 ask 没被回答又没给 timeout（且没 default）时条目会永久留在表里；
 *  helpers.resetTestIsolation 每个测试前调它，别让脏 pending 漏进同文件后续测试。 */
export function clearPending(): void { pending.clear() }

// --- 问一次 ---

/**
  * 问人一次：登记 pending、发卡片事件、等 ask.answer(id, value)。
  * @param prompt 确认卡片上显示的文本
  * @param schema 回答值的 zod schema（有 parse 方法即可）
  * @param opts timeout / default / options / comment / event，见文件头
  * @returns zod 校验通过的回答值；timeout 到了返回 default（没 default 则抛 AskTimeoutError）
  */
async function askOnce<T>(prompt: string, schema: { parse: (value: unknown) => T }, opts: AskOpts<T> = {}): Promise<T> {
    // timeout 范围：负数 / NaN 进 setTimeout 约等于立即超时，静默误导。入口点名。
    // 0 是放行的合法值，语义明确：setTimeout(fn, 0) 下个事件循环就触发，timeout: 0 = 卡片刚发出立刻超时落 default。
    // askOnce 是 async：这个同步 throw 自动变 rejected promise，ask(...).catch() 接得住
    // （和函数其余错误路径的 reject 一致；同步 throw 的话 .catch 接不住）。
    if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout < 0)) {
        throw new Error(`ask: timeout 要有限非负的毫秒数，收到 ${opts.timeout}`)
    }
    const id = randomUUID()                          // 确认卡片编号，POST /api/answer 靠它找回这个问题

    // flow 记录：一个 ask 节点；schema 是闭包进不了 JSON，重放时用 passthrough（原样返回回答值）。
    // comment / event / tool 原样记：重放的卡片语义（带不带留言栏、走哪个生命周期事件、matcher 按什么过滤）不静默变。
    // default 同 store json default 的契约：进 IR 前 stripApiKey 剥掉（default 常放模型配置，明文密钥不进 git）。
    const node = {
        kind: 'ask' as const, prompt,
        tool: opts.tool,
        options: opts.options, default: stripApiKey(opts.default), timeout: opts.timeout,
        comment: opts.comment, event: opts.event,
    }
    recordNode(node)

    return new Promise<T>((resolve, reject) => {
        const timer = opts.timeout === undefined ? undefined : setTimeout(() => {   // timeout 兜底：到点先撤表再拍板
            pending.delete(id)                                                       // 从待答表撤掉：answer 再来就报「已超时」
            if (opts.default !== undefined) resolve(opts.default)   // timeout 用 default，不挂死
            else reject(new AskTimeoutError(id))                 // 没给 default：以 AskTimeoutError 拒绝
        }, opts.timeout)
        pending.set(id, { resolve: value => resolve(value as T), schema, timer })   // 登记待答表：answer / timeout 都按 id 找回

        // 发卡片事件（默认 Elicitation，permissions 来源传 PermissionRequest）：宿主 SSE 订阅它推给前端。
        // 拍板通道 ①：订阅者当场返回 decision（持久化记录）→ ask 直接 resolve，不等真人；
        // 没人拍板 → 等通道 ② ask.answer。卡片推送失败（订阅方抛错）→ throwOnError 让 bus.emit
        // 把第一个错误直接抛进下面的 .catch，撤掉这个问题，错误直达调用方（错误语义单一来源：when.ts 的 bus.emit opts）。
        // source 不带实例：卡片 / 探针按 payload.id 判别（见文件头）。
        // 载荷带 tool（给了 opts.tool 才有）：matcher 订阅按 subject = tool 过滤卡片，探针和卡片同一套匹配。
        bus.emit(opts.event ?? 'Elicitation',
            { id, prompt, tool: opts.tool, options: opts.options, comment: opts.comment },
            undefined, { throwOnError: true })
            .then(decision => {
                if (decision === undefined) return                     // 没人拍板：等真人的 ask.answer
                pending.delete(id)
                clearTimeout(timer)
                try {
                    // decision 按真人答案的同一套 schema 转：过了就是答案（ask<T> 恒回 T）
                    resolve(schema.parse(decision))
                } catch (error) {
                    reject(error)                                        // 过不了 schema：订阅者形状不对，明确报
                }
            })
            // 推送失败 / decision 过不了 schema：撤掉问题，错误直达调用方
            .catch(error => { clearTimeout(timer); pending.delete(id); reject(error) })
    })
}

// --- 人的回答到了 ---

/**
  * 宿主 POST /api/answer { id, value } 路由的主体就这一行调用（挂在 ask 上：ask.answer）。
  * id 不存在或 zod 校验失败直接抛，宿主回 400 带原因；ask 继续 pending 等重答。
  */
function answer(id: string, value: unknown): void {
    const entry = pending.get(id)                                        // 待答表按 id 找回这个问题
    if (!entry) throw new Error(`ask：没有 id 为 ${id} 的待答问题（已回答或已超时）`)
    const checked = entry.schema.parse(value)        // zod 校验：人答错了在这里抛——条目留在表里，等重答。
                                                     // 答错不续时：timeout 从首次发卡片起算，重答窗口就是剩余时间；
                                                     // 超时一到照落 default / AskTimeoutError，随后拿正确答案来会得到「已超时」。
    clearTimeout(entry.timer)                        // 答对了：撤掉超时定时器，不会再有 timeout 兜底
    pending.delete(id)                               // 撤出待答表：同 id 再答就报「已回答」
    entry.resolve(checked)                           // 校验过的答案交回 ask 的调用方，执行继续
}

// 公共 API：ask 既是提问入口（可调用），又挂 answer 作答入口——八主体之外不添第九个主体。
export const ask = Object.assign(askOnce, { answer })