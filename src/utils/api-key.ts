/*
  递归剥 apiKey 键：apiKey 不进 IR（明文密钥不该进 git / 喂模型）。
  四个消费者共用这一份：store.ts（json 的 default 进 IR 前剥）、ask.ts（default 进 IR 前剥）、
  blueprint.ts serializeSpec（spec 进 IR 前剥）、flow.ts recordRun（run input 进 IR 前剥）。

  调用示例：
    stripApiKey({ model: 'm', apiKey: 'sk-x', nested: { apiKey: 'sk-y' } })
    // → { model: 'm', nested: {} }
*/

import { isPlainObject } from './plain-object.js'   // 普通对象判断：只下钻普通对象（和 permissions / agent 共用）

/** 递归剥掉所有 apiKey 键（复制着剥，不动原值）；数组逐项递归，非普通对象（原始值等）原样。 */
export function stripApiKey(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stripApiKey)               // 数组：逐项递归
    if (!isPlainObject(value)) return value                               // 非普通对象（原始值等）：原样
    const stripped: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
        if (key !== 'apiKey') stripped[key] = stripApiKey(item)           // apiKey 键丢掉，其余字段递归
    }
    return stripped
}
