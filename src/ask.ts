/*
 ask——人在环路：暂停执行等人回答，zod 校验通过后继续。timeout 到了用 default，不挂死。

 调用示例：
   import { ask } from 'agent-sdk'
   const { choice } = await ask('允许 Bash？', z.object({ choice: z.enum(['once', 'always', 'reject', 'reject-always']) }), {
     options: ['once', 'always', 'reject', 'reject-always'],   // 确认卡片候选项，UI 渲染成按钮（和 schema enum 对齐：枚举外的回答过不了校验）
     default: { choice: 'once' },                     // timeout 到了用这个值，不挂死
     timeout: 60_000,                                 // 毫秒
     comment: true,                                   // 卡片带留言栏；要收到留言就把 comment 字段写进 schema
     // event: 'PermissionRequest',                   // 卡片走哪个生命周期事件；默认 Elicitation
   })

   // 人的回答入口挂 ask.answer：八个主体之外不添第九个顶层导出。
   app.post('/api/answer', (req, res) => {
     ask.answer(req.body.id, req.body.value)   // zod 校验不过直接抛，宿主回 400 带原因
     res.end()
   })

 完整链路（宿主后端接好两个端点）：
   ① ask() 登记 pending 表（id → promise），经 bus 发卡片事件（opts.event，默认 Elicitation；
      permissions 引擎发起的传 PermissionRequest），payload：{ id, prompt, options, comment }。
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
   - 卡片（ask 发的）：{ id, prompt, options, comment }，拍板走上面两条通道。
   Elicitation 只承载卡片形状。

 三种调用方：permissions 引擎（ask 规则触发，event 传 PermissionRequest——卡片和权限请求
 合成一个事件，别在 when('PermissionRequest') 的处理器里再默认发 Elicitation 绕圈）、
 flow body（直接调，收尾确认）、模型的工具（userland 包一个 ask 工具，模型调它问人）。

 跨文件契约：
   - 卡片事件走 when.ts 的 bus；ask 只发事件，SSE 推送和 POST 路由都是宿主的事。
   - 卡片和探针的 agent 过滤不同：探针由 agent.ts 发时带本实例当 source（when('PermissionRequest', { agent })
     的订阅收得到、能拍板）；卡片的 bus.emit 不带实例——带 agent 过滤的订阅只收探针收不到卡片。
     要收卡片就别加 agent 过滤，或宿主按 payload.id 分派。
   - schema 只用到 zod 的 parse 方法（结构类型，本文件不 import zod）。
   - 记录（recordNode）来自 utils/recording.ts（注册表叶子，flow.ts 顶层装实现）：
     一次 ask 调用记一个 ask 节点（prompt / options / default / timeout / comment / event 原样记，
     schema 是闭包不进 JSON；重放按这些字段落地，卡片语义不静默变）。
*/

import { randomUUID } from 'node:crypto'
import { bus } from './when.js'
import { recordNode } from './utils/recording.js'
import { AskTimeoutError } from './utils/errors.js'
import type { AskEvent } from './types.js'

export type AskOpts<T = unknown> = {
    timeout?: number          // 毫秒；timeout 到了用 default（没给则以 AskTimeoutError 拒绝）
    default?: T               // timeout 兜底值
    options?: string[]        // 确认卡片候选项（如 ['once', 'always', 'reject-always']）
    comment?: boolean         // 卡片是否带留言栏；要收到留言就把 comment 字段写进 schema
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

// --- 问一次 ---

/**
  * 问人一次：登记 pending、发卡片事件、等 ask.answer(id, value)。
  * @param prompt 确认卡片上显示的文本
  * @param schema 回答值的 zod schema（有 parse 方法即可）
  * @param opts timeout / default / options / comment / event，见文件头
  * @returns zod 校验通过的回答值；timeout 到了返回 default（没 default 则抛 AskTimeoutError）
  */
function askOnce<T>(prompt: string, schema: { parse: (value: unknown) => T }, opts: AskOpts<T> = {}): Promise<T> {
    const id = randomUUID()                          // 确认卡片编号，POST /api/answer 靠它找回这个问题

    // flow 记录：一个 ask 节点；schema 是闭包进不了 JSON，重放时用 passthrough（原样返回回答值）。
    // comment / event 原样记：重放的卡片语义（带不带留言栏、走哪个生命周期事件）不静默变。
    const node = {
        kind: 'ask' as const, prompt,
        options: opts.options, default: opts.default, timeout: opts.timeout,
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
        // 没人拍板 → 等通道 ② ask.answer。卡片推送失败（订阅方抛错）→ 撤掉这个问题，错误直达调用方。
        bus.emit(opts.event ?? 'Elicitation', { id, prompt, options: opts.options, comment: opts.comment })
            .then(decision => {
                if (decision === undefined) return                     // 没人拍板：等真人的 ask.answer
                pending.delete(id)
                clearTimeout(timer)
                try {
                    resolve(schema.parse(decision))                      // decision 按真人答案的同一套 schema 转：过了就是答案（ask<T> 恒回 T）
                } catch (error) {
                    reject(error)                                        // 过不了 schema：订阅者形状不对，明确报
                }
            })
            .catch(error => { clearTimeout(timer); pending.delete(id); reject(error) })
    })
}

// --- 人的回答到了 ---

/**
  * 宿主 POST /api/answer { id, value } 路由的主体就这一行调用（挂在 ask 上：ask.answer）。
  * id 不存在或 zod 校验失败直接抛，宿主回 400 带原因；ask 继续 pending 等重答。
  */
function answer(id: string, value: unknown): void {
    const entry = pending.get(id)
    if (!entry) throw new Error(`ask：没有 id 为 ${id} 的待答问题（已回答或已超时）`)
    const checked = entry.schema.parse(value)        // zod 校验：人答错了在这里抛
    clearTimeout(entry.timer)
    pending.delete(id)
    entry.resolve(checked)
}

// 公共 API：ask 既是提问入口（可调用），又挂 answer 作答入口——八主体之外不添第九个主体。
export const ask = Object.assign(askOnce, { answer })