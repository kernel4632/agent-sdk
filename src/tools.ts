/*
  tools——.use() 条目 → agent-core Tool 的转换：工具对象 / 组名 / 通配符串展开成 core 工具。
  唯一消费者是 agent.ts（#sync 每轮开工前现展开 spec.use，再交给 visibleTools 按 permissions 过滤）。

  调用示例（内部，agent.ts 调）：
    buildTools(spec)   // spec.use → CoreTool[]：真实实现优先、组展开出的名字没实现给占位、通配符按定义名过滤
*/

import type { Tool as CoreTool } from '@kernel4632/agent-core'
import { groupMembers, groupNames } from './permissions.js'    // 组展开：已知组名 → 成员名（permissions.ts 单一来源）
import { matchWildcard } from './utils/match.js'               // 通配符串过滤（和 when 的事件 matcher 同一份实现）
import { toolSchemaOf } from './utils/json-schema.js'          // 工具 parameters 三步策略单一来源
import { noUse } from './utils/sentinel.js'                    // spec.use 没给时的哨兵键（和 permissions 共用一份）
import type { AgentSpec, ToolDefinition, UseInput } from './types.js'

// buildTools 缓存：#sync 每轮 run 都调，工具多时每轮白付一遍 zod→JSON Schema 转换（toCoreTool→toolSchemaOf）。
// 键 = spec.use 数组引用：agent.ts 的 .use() 整组换新追加，引用变即失效（和 permissions 的 effectiveCache 同一招）。
// spec.use 没给时用 noUse 哨兵当键（utils/sentinel.ts，两处缓存共用一份，键策略不分叉）。
const toolsCache = new WeakMap<object, CoreTool[]>()

/** spec.use 条目展开成 core 工具：工具对象转 core Tool，组名展开成成员名，通配符串按定义名过滤。
 *  结果按 spec.use 引用缓存：use 引用没变就不重转 zod→JSON Schema。
 *  @param spec agent spec，读 use 字段
 *  @returns agent-core Tool 数组：真实实现优先、组展开出的名字没实现给占位，按名字去重（先给的赢） */
export function buildTools(spec: AgentSpec): CoreTool[] {
    const useKey = spec.use ?? noUse                        // 引用没变：上次的工具表照用
    const cached = toolsCache.get(useKey)
    if (cached) return cached
    const tools = collectTools(spec.use ?? [])
    toolsCache.set(useKey, tools)
    return tools
}

// 展开本体：遍历 use 条目收成 core 工具表（buildTools 缓存未命中时跑）。
function collectTools(inputs: UseInput[]): CoreTool[] {
    const definitions = new Map<string, ToolDefinition>()   // 名字 → 工具对象（.use() 传的真实实现）
    const names: string[] = []                              // 组 / 裸名字展开出的工具名
    const wildcards: string[] = []                          // 含 * ? 的串：按定义名过滤

    const walk = (input: UseInput): void => {
        if (typeof input === 'string') {                     // 组名 / 工具名 / 通配符串
            if (input.includes('*') || input.includes('?')) wildcards.push(input)
            else names.push(...groupNames(input))            // 已知组展开成成员名；其它当工具名（permissions.ts 单一来源）
            return
        }
        if (Array.isArray(input)) {
            const members = groupMembers(input)               // ['edit', {fileRegex}] 组选项形：展开成员名
            if (members) { names.push(...members); return }
            // Array.isArray 收不窄 GroupSpec（它也是数组），cast 到 UseInput[] 逐元素走
            for (const item of input as UseInput[]) {
                walk(item)                                       // 工具数组 / 嵌套组数组
            }
            return
        }
        definitions.set(input.name, input)                   // 工具对象
    }

    for (const input of inputs) {
        walk(input)
    }

    const tools: CoreTool[] = []
    const seen = new Set<string>()
    const add = (def: ToolDefinition): void => {
        if (seen.has(def.name)) return                       // 重名跳过：先给的赢
        seen.add(def.name)
        tools.push(toCoreTool(def))
    }
    for (const def of definitions.values()) {
        add(def)                                             // 真实实现优先
    }
    for (const name of names) {
        if (!definitions.has(name)) add(placeholderTool(name))   // 只有名字没实现：占位，调用时报错说清怎么补
    }
    // 通配符串：只匹配 .use() 传入的真实工具对象名（definitions），组展开出的名字不参与；匹配到哪个定义名就加哪个
    for (const pattern of wildcards) {
        for (const [name, def] of definitions) {
            if (matchWildcard(pattern, name)) add(def)
        }
    }
    return tools
}

// zod parameters → agent-core Tool（JSONSchema7 draft-7）。run / timeout 原样带过去。
function toCoreTool(def: ToolDefinition): CoreTool {
    return {
        name: def.name,
        // core 的 verify 要求 description 非空字符串，空串的工具会被静默跳过；没给就给个兜底说明
        description: def.description?.trim() || `${def.name}（没给描述）`,
        // toolSchemaOf 出 draft-7 JSON Schema 的普通对象形；core 的 Tool.parameters 是它自己的 JSONSchema7 类型名，形状相同类型名不同
        parameters: toolSchemaOf(def.name, def.parameters) as CoreTool['parameters'],
        run: (args, context) => def.run(args, context),
        timeout: def.timeout,                               // core 的 Tool.timeout 是可选键：没给就是 undefined，等于没给
    }
}

// 组展开出的名字没有对应工具对象：占位一个。模型看得见、调得着，报错直接说怎么补实现。
// parameters 给的是现成 JSON Schema（不是 zod）：toolSchemaOf 的第②步会原样用它。
function placeholderTool(name: string): ToolDefinition {
    return {
        name,
        description: `内置工具 ${name}（组只声明名字，实现由宿主提供）`,
        parameters: { type: 'object', properties: {} },               // 现成 JSON Schema：ToolDefinition.parameters 直接收
        run: () => { throw new Error(`工具 ${name} 没有实现：.use() 一个同名工具对象，或用 Agent.Tool.load 读工具文件`) },
    }
}
