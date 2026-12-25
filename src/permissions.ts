/*
 permissions 引擎：规则 → 一次工具调用的判定（allow / deny / ask）。
 属于 agent.permissions()，不是独立导出主体；agent.ts 的 tool-approve 接线（#approve）调这里。

 调用示例：
   import { evaluate, effectivePermissions, visibleTools } from './permissions.js'

   const config = effectivePermissions(spec)              // spec.permissions（或默认 BASE_POLICY）+ .use() 里 fileRegex 翻出的规则
   evaluate(config, 'Bash', ['git push origin'])          // → 'deny' | 'allow' | 'ask'
   visibleTools(config, coreTools)                        // bare 工具名 deny（resource '*'）的工具从 context 移除

 判定规则：
   - 单条 (action, resource)：last-wins 取最后一条匹配规则（opencode / Roo）；
     tiered 按 deny→ask→allow 每 tier 取第一条匹配（Claude Code）。
   - 多资源合并：any deny > any ask > 全 allow 才 allow；有资源无任何匹配（非全 allow）落 defaultMode（MODE_EFFECT）。
   - action：'*' 全收；工具名全等；动作类 'shell' 收一族工具名（大小写不敏感）。
   - resource 三种语法按形状识别：完整 regex（^ $ (? 开头结尾）、gitignore（含 / 或 ** 或 ~ 开头；
     deny/ask 任意深度匹配 basename，allow 只 anchor）、通配符（* ?，和 when 的事件 matcher 共用 utils/match.ts）。
*/

import { homedir } from 'node:os'
import type { Tool as CoreTool } from '@kernel4632/agent-core'
import { escapeRegExp, matchWildcard, wildcardSource } from './utils/match.js'
import { isPlainObject } from './utils/plain-object.js'
import type {
    AgentSpec, PermissionsConfig, PermissionEffect, PermissionMode, PermissionRule, UseInput,
} from './types.js'

// ================= 常量 =================

// 默认 base policy：allow-all + .env ask。last-wins 下靠规则顺序：后面的 ask 压过前面的 allow。不硬编码危险工具列表。
// .env ask 是 base policy 唯一的门：没人拍板时 60s 超时按 default reject 拒掉（安全默认：没人看着 = 不开）。
// 想自动放行：permissions({ askDefault: { decision: 'once' } })，或 userland 订阅 PermissionRequest 拍板（回 deny / always 自己持久化）。
const BASE_POLICY: PermissionsConfig = {
    order: 'last-wins',
    rules: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: '*', resource: '*.env', effect: 'ask' },
    ],
    defaultMode: 'default',
}

// defaultMode（无规则匹配时落到这）→ effect。plan mode 不许改状态：SDK 分不出读写工具，plan = 全 deny，除非规则明确允许。
// auto / dontAsk / bypassPermissions 在 SDK 里同义（都是不问直接放行）：差别是 userland 的语义（Claude Code 的 auto 模式等），SDK 不再细分。
// acceptEdits 不在这张表里：evaluate 里单独判——编辑族放行、其余照问（见 EDIT_TOOLS），不再是和 auto 同义的第四档。
const MODE_EFFECT: Record<Exclude<PermissionMode, 'acceptEdits'>, PermissionEffect> = {
    default: 'ask',                // Claude Code default：没规则的问人
    plan: 'deny',
    auto: 'allow',
    dontAsk: 'allow',              // 从不问 = 放行
    bypassPermissions: 'allow',
}

// 编辑族工具名（大小写不敏感）：acceptEdits 模式只自动放行这些，其余操作照问。
// 支持的别名：Edit / Write / MultiEdit / NotebookEdit / WriteFile / CreateFile（内置 edit 组成员 Edit、Write 都在内）。
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'writefile', 'createfile'])

// 动作类 'shell' 匹配的工具名（ARTEX 的 { action: 'shell', resource: 'bash *' } 靠它）。
const SHELL_TOOLS = new Set(['bash', 'shell', 'command', 'exec', 'execute', 'terminal', 'powershell', 'cmd'])

// ================= 生效配置：spec → 规则表 =================

/** 生效的 permissions 配置：spec.permissions（或 BASE_POLICY）+ .use() 里 fileRegex 翻出的规则。
 *  翻译每次现算、不写回 spec——spec 是纯数据，agent 每轮都现读，写回会重复追加规则。 */
export function effectivePermissions(spec: AgentSpec): PermissionsConfig {
    const base = spec.permissions ?? BASE_POLICY
    const rules = fileRegexRules(spec.use ?? [])
    const merged: PermissionsConfig = rules.length ? { ...base, rules: [...(base.rules ?? []), ...rules] } : base
    // 边界预编译：用户写的 rule.resource 若是 regex 形，坏 pattern 在这里清晰报错，不拖到 evaluate 里裸抛（和 fileRegex 同一道理）。
    for (const rule of merged.rules ?? []) {
        if (isRegexPattern(rule.resource)) {
            try { new RegExp(rule.resource) } catch (error) {
                const problem = (error as Error).message
                throw new Error(`permissions 规则的 regex ${JSON.stringify(rule.resource)} 编译不过：${problem}`)
            }
        }
    }
    return merged
}

// 内置工具组 → 成员名。SDK 不实现工具，组只声明名字；实现由宿主给（.use() 传同名工具对象）。
// 'mcp' 不在表里：MCP 工具由宿主接成对象传入，'mcp' 组名走未知组路径 → 占位工具，不静默空转（agent.ts 建工具时报错指路）。
const GROUP_MEMBERS: Record<string, string[]> = {
    read: ['Read'],
    edit: ['Edit', 'Write'],
    command: ['Bash'],
}

/** 一个组名 / 工具名串 → 成员名列表：已知组展开成成员，映射不到的组名当工具名（types.ts 契约）。 */
export function groupNames(name: string): string[] {
    return GROUP_MEMBERS[name] ?? [name]
}

// ['edit', {fileRegex}] 组选项形的判定 + 成员展开：是组选项形返回成员名数组，否则 undefined。
// agent.ts 的 buildTools（展开工具）和这里的 fileRegexRules（翻规则）共用这一份判定，形状契约只写一次。
export function groupMembers(input: UseInput): string[] | undefined {
    if (!Array.isArray(input) || typeof input[0] !== 'string') return undefined
    if (input.length > 1 && !isPlainObject(input[1])) return undefined
    return groupNames(input[0])
}

// fileRegex → permissions rules（Roo 的 groups → rules 翻译）：找 ['edit', {fileRegex}] 组选项形。
// 每个成员翻成一对规则：deny「不匹配的文件」（否定 regex）、allow「匹配的文件」。
// tiered：deny tier 先命中不匹配文件，匹配文件落到 allow tier；last-wins：allow 写在 deny 后，匹配文件被 allow 覆盖。两种排序同结果。
// deny 用否定 regex 而不是 '**'：'**' 在 tiered 的 deny tier 命中一切，会把全部编辑静默 deny 掉。
function fileRegexRules(inputs: UseInput[]): PermissionRule[] {
    const rules: PermissionRule[] = []
    const walk = (input: UseInput): void => {
        if (!Array.isArray(input)) return
        const options = input[1] as { fileRegex?: string } | undefined
        if (options?.fileRegex) {
            const deny = denyUnless(options.fileRegex)
            // 边界预编译（.use 翻译就在这跑）：坏 regex 在这里清晰报错，不拖到 evaluate 里裸抛。
            // deny pattern 内嵌 fileRegex（regex 形原样嵌入，gitignore / 通配符形转写后嵌入），
            // 一次编译同时点名原 fileRegex 和 deny pattern——坏 regex 只在这里报一次。
            try { new RegExp(deny) } catch (error) {
                const problem = (error as Error).message
                throw new Error(`['edit', { fileRegex: ${JSON.stringify(options.fileRegex)} }] 翻译失败：`
                    + `deny pattern ${JSON.stringify(deny)} 编译不过：${problem}`)
            }
            for (const member of groupMembers(input) ?? []) {
                rules.push({ action: member, resource: deny, effect: 'deny' })
                rules.push({ action: member, resource: options.fileRegex, effect: 'allow' })
            }
        }
        for (const item of input as UseInput[]) walk(item)
    }
    for (const input of inputs) walk(input)
    return rules
}

// fileRegex → 「不匹配」的 deny pattern：resource 不被 fileRegex 匹配时才 deny。
// 逐位置 lookahead 否定 (?:(?!X)[\s\S])* 意为"没有任何位置能匹配 X"，是 RegExp(fileRegex).test(resource)（搜索语义）的精确否定。
// 位置间用 [\s\S] 而不是 .：. 不匹配换行，Bash command 这类带 \n 的资源会被 . 卡住漏判。
function denyUnless(fileRegex: string): string {
    return `^(?:(?!${fileRegexSource(fileRegex)})[\\s\\S])*$`
}

// fileRegex → 能嵌进 lookahead 的 regex 源：regex 形原样；gitignore 形（含 / 或 ** 或 ~ 开头）按 gitignore 转；其余按通配符转（wildcardSource，和 when / agent 的通配符匹配同一份）。
function fileRegexSource(fileRegex: string): string {
    if (isRegexPattern(fileRegex)) return fileRegex
    const gitignoreShape = fileRegex.includes('/') || fileRegex.includes('**') || fileRegex.startsWith('~')
    if (gitignoreShape) return gitignoreSource(fileRegex)
    return wildcardSource(fileRegex)
}

// ================= 判定入口 =================

/** 这次工具调用怎么办：'allow' | 'deny' | 'ask'。
 *  @param action 工具名（'Bash' / 'Read'）；resources 这次调用的资源串，空 = 用 '*' 去撞 resource:'*' 的规则。 */
export function evaluate(config: PermissionsConfig, action: string, resources: string[]): PermissionEffect {
    const targets = resources.length ? resources : ['*']
    const effects = targets.map(resource => matchRule(config, action, resource))
    if (effects.includes('deny')) return 'deny'                                // 多资源合并：any deny 最大
    if (effects.includes('ask')) return 'ask'                                  // 其次 any ask
    if (effects.every(effect => effect === 'allow')) return 'allow'            // 全 allow 才 allow
    const mode = config.defaultMode ?? 'default'
    if (mode === 'acceptEdits') return EDIT_TOOLS.has(action.toLowerCase()) ? 'allow' : 'ask'   // 编辑族放行，其余照问
    return MODE_EFFECT[mode]                                                   // 无匹配：fall through 到 defaultMode
}

// bare tool name deny（resource '*'）自动从 context 移除工具；scoped（Bash(rm *)）留工具拦匹配调用。EndConversation 例外。
export function visibleTools(config: PermissionsConfig, tools: CoreTool[]): CoreTool[] {
    return tools.filter(tool => {
        if (tool.name === 'EndConversation') return true    // 例外：永不移除
        const bareDeny = (config.rules ?? []).some(rule =>
            rule.effect === 'deny' && rule.resource === '*' && actionMatches(rule.action, tool.name))
        return !bareDeny
    })
}

// ================= 匹配 =================

// 单条 (action, resource) 对怎么判：last-wins 取最后一条匹配规则；tiered 按 deny→ask→allow 每 tier 取第一条匹配。
function matchRule(config: PermissionsConfig, action: string, resource: string): PermissionEffect | undefined {
    const matched: PermissionEffect[] = []                  // 按规则顺序记下所有匹配到的 effect
    for (const rule of config.rules ?? []) {
        if (!actionMatches(rule.action, action)) continue
        if (!matchResource(rule.resource, resource, rule.effect)) continue
        matched.push(rule.effect)
    }
    if (!matched.length) return undefined
    if (config.order === 'tiered') {
        // matched 保持规则顺序，includes 找到的就是该 tier 的第一条匹配规则
        for (const tier of ['deny', 'ask', 'allow'] as const) if (matched.includes(tier)) return tier
    }
    return matched[matched.length - 1]                      // last-wins：最后匹配赢（opencode / Roo）
}

// action 匹配：'*' 全收；工具名全等；动作类 'shell' 收一族工具名（大小写不敏感）。
function actionMatches(ruleAction: string, toolName: string): boolean {
    if (ruleAction === '*') return true
    if (ruleAction === toolName) return true
    const rule = ruleAction.toLowerCase()
    return SHELL_TOOLS.has(rule) && SHELL_TOOLS.has(toolName.toLowerCase())
}

// resource 匹配：三种语法按形状识别（见文件头）。'!' 开头是 gitignore 否定：取反。
function matchResource(pattern: string, resource: string, effect: PermissionEffect): boolean {
    if (pattern === '*') return true
    if (pattern.startsWith('!')) return !matchResource(pattern.slice(1), resource, effect)
    if (isRegexPattern(pattern)) return new RegExp(pattern).test(resource)
    const gitignoreShape = pattern.includes('/') || pattern.includes('**') || pattern.startsWith('~')
    if (gitignoreShape) return matchGitignore(pattern, resource, effect)
    if (pattern.includes('*') || pattern.includes('?')) return matchWildcard(pattern, resource)
    return matchGitignore(pattern, resource, effect)
}

// Windows 分隔符：homedir() 和资源路径（C:\Users\...）都是反斜杠；~ 展开后模式里的 / 必须统一成 \，
// 否则模式和资源分隔符不一致、静默永不匹配（如 ~/.ssh/** 和 C:\Users\x\.ssh\id_rsa——
// 不统一时 regex 是 C:\Users\x/.ssh/.*，永远打不中）。没 ~ 的模式不动：资源也写 /，本来就匹配。
const isWin = process.platform === 'win32'

// gitignore 语法 → regex 源（不锚定、不带深度前缀）：matchGitignore 和 fileRegex 的否定 deny 共用这一份转写。
function gitignoreSource(pattern: string): string {
    let text = pattern
    if (text.startsWith('~/') || text.startsWith('~\\')) {
        text = homedir() + text.slice(1)                          // ~/ 或 ~\ 都展开成 home 目录
        if (isWin) text = text.replaceAll('/', '\\')             // Windows：展开后 homedir 给 \、模式写 /，统一成 \
    }
    // * / ? 的「不跨目录」字符类跟文本里实际出现的分隔符走：有反斜杠用反斜杠，否则用 /。
    const notSep = text.includes('\\') ? '[^\\\\]' : '[^/]'
    let source = ''
    for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (ch === '*' && text[i + 1] === '*') { source += '.*'; i++ }   // ** 跨目录
        else if (ch === '*') source += `${notSep}*`                      // * 不跨分隔符
        else if (ch === '?') source += notSep                            // ? 恰好一个字符
        else source += escapeRegExp(ch)
    }
    return source
}

// gitignore 语法 → regex：deny/ask 任意深度——不以 / 开头且无 ** 的模式前面加深度前缀；allow 只 anchor（从资源串开头匹配）。
function matchGitignore(pattern: string, resource: string, effect: PermissionEffect): boolean {
    let source = gitignoreSource(pattern)
    if (effect !== 'allow' && !pattern.startsWith('/') && !pattern.includes('**')) {
        // 深度前缀的分隔符跟模式走：~ 展开的 Windows 模式用 \，其余用 /。
        const sep = pattern.startsWith('~') && isWin ? '.*\\\\' : '.*'
        source = `(?:${sep})?${source}`
    }
    return new RegExp(`^${source}$`).test(resource)
}

function isRegexPattern(pattern: string): boolean {
    return pattern.startsWith('^') || pattern.endsWith('$') || pattern.includes('(?')
}
