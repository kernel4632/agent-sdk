/*
 zod → JSON Schema 单一来源：draft-7、io input。store 节点声明（jsonSchemaOf）、agent 工具参数和蓝图 use 序列化（toolSchemaOf）都用这一份。
 转不动的（自定义 schema、没给）返回 undefined，兜底策略由调用方定（工具 parameters 走 toolSchemaOf 的三步策略）。
 调用示例：
   import { jsonSchemaOf } from './utils/json-schema.js'
   const schema = jsonSchemaOf(z.object({ q: z.string() }))   // draft-7 对象 schema
   const plain = jsonSchemaOf(undefined)                       // undefined
*/

import { z } from 'zod'

/** zod schema → draft-7 JSON Schema；没给或转不动返回 undefined。 */
export function jsonSchemaOf(schema: z.ZodType | undefined): unknown {
    if (!schema) return undefined
    try { return z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) }
    catch { return undefined }
}

/** 工具 parameters → JSON Schema，三步策略的单一来源（agent.ts 的 toCoreTool 建工具和 blueprint.ts 的 useEntryDeep 序列化 use 共用）：
 *  ① zod 转得动就转；
 *  ② 转不动但已经是现成的 JSON Schema（有 type / properties）就原样用——spec 从 JSON 回来时 parameters 是普通对象（zod 实例活不过 serialize）；
 *  ③ 都不是就抛：工具 parameters 是必填字段，转不动意味着 IR 的工具声明是坏的，重放喂不了模型，宁可报清楚哪个工具。
 *  和 store 的 schema 策略不同是有原因的：工具的 parameters 必填；store 的 schema 可选，
 *  进 IR 时转不动会抛（flow 内 zod 转不动 = 抛、flow 内手写 passthrough = 抛），只有 flow 外的 passthrough 才丢，
 *  策略见 store.ts 的 irSchemaOf。 */
export function toolSchemaOf(
    name: string,
    parameters: z.ZodType | Record<string, unknown> | undefined,
): Record<string, unknown> {
    const converted = jsonSchemaOf(parameters as z.ZodType | undefined)
    if (converted) return converted as Record<string, unknown>
    const plain = parameters as Record<string, unknown> | undefined
    const looksLikeSchema = plain && typeof plain === 'object' && !Array.isArray(plain)
        && ('type' in plain || 'properties' in plain)
    if (looksLikeSchema) return plain
    throw new Error(`工具 ${name} 的 parameters 转不成 JSON Schema，也不是现成的 JSON Schema：IR 记不了，重放喂不了模型`)
}
