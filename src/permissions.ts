/*
 permissions 引擎：规则 → 一次工具调用的判定（allow / deny / ask）。
 属于 agent.permissions()，不是独立导出主体；agent.ts 的 tool-approve 接线（#approve）调这里。

 调用示例（内部，agent.ts / tools.ts 调）：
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
     deny/ask 任意深度匹配 basename（深度前缀带分隔符），allow 只 anchor）、通配符（* ?，和 when 的事件 matcher 共用 utils/match.ts）。
*/

import { homedir } from 'node:os'                                               // ~ 展开（gitignore 形资源路径）
import type { Tool as CoreTool } from '@kernel4632/agent-core'
import { escapeRegExp, matchWildcard, wildcardSource } from './utils/match.js' // 通配符 → regex 源（和 when / agent 共用；通配形匹配走 matchWildcard，它自带编译缓存）
import { isPlainObject } from './utils/plain-object.js'                         // 普通对象判断（['edit', {fileRegex}] 组选项形判定）
import { noUse } from './utils/sentinel.js'                                     // spec.use 没给时的哨兵键（和 tools.ts 共用一份）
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

// regex 编译缓存：evaluate 每次 tool-approve 都跑，matchRule 循环全部规则 × 全部资源——不缓存的话
// 每次匹配都重新编译。regex 形（含 fileRegex 翻出的 deny 否定式，长 pattern 最值得缓存）键 = pattern；
// gitignore 形（.env 裸词这类）键 = pattern|effect（深度前缀按 effect 加，见 matchGitignore）；
// 通配形（*.env 这类）走 utils/match.ts 的 matchWildcard——它自带按 pattern 的编译缓存，同一招。
// 编译失败不进表，下次重编重抛；报错信息由调用方定（effectivePermissions / fileRegexRules 的边界校验包一层）。
// 不设上限（不像 store.ts 的 query 向量缓存要 LRU）：键 = 用户规则里的 pattern，数量用户可控有界。
const compiledRegexes = new Map<string, RegExp>()

function compiledRegex(key: string, source: string): RegExp {
    let regex = compiledRegexes.get(key)
    if (!regex) { regex = new RegExp(source); compiledRegexes.set(key, regex) }
    return regex
}

// ================= 生效配置：spec → 规则表 =================

// effectivePermissions 缓存：#sync 每轮建 config+tools、#approve 每次工具调用都要它——规则多时
// 每次白付一遍 fileRegexRules 翻译 + 规则表合并（regex 编译另由 compiledRegexes 缓存）。
// 外层键 = base 配置引用（spec.permissions 或 BASE_POLICY），.permissions() 换配置对象自然失效；
// 内层键 = spec.use 数组引用（agent.ts 的 .use() 整组换新追加，引用变即失效）。
// 内层用 WeakMap：.use() 每次新建数组，强引用 Map 会把每个历史数组都扣着，内存随 .use() 调用次数线性涨；
// spec.use 没给时用 noUse 哨兵当键（utils/sentinel.ts，和 tools.ts 的 buildTools 缓存共用一份，键策略不分叉）。
// 直接原地改 spec.use 会绕过缓存，builder 改工具走 .use()。permissions 配置对象原地改
//（push rules、改 order）同样绕过缓存——改配置走 .permissions() 传新对象。
const effectiveCache = new WeakMap<PermissionsConfig, WeakMap<object, PermissionsConfig>>()

/** 生效的 permissions 配置：spec.permissions（或 BASE_POLICY）+ .use() 里 fileRegex 翻出的规则。
 *  翻译每次现算、不写回 spec——spec 是纯数据，agent 每轮都现读，写回会重复追加规则。
 *  合并结果按（base 配置, spec.use）双引用缓存（见 effectiveCache），regex 预编译校验也只每缓存未命中跑一遍。 */
export function effectivePermissions(spec: AgentSpec): PermissionsConfig {
    const base = spec.permissions ?? BASE_POLICY
    let byUse = effectiveCache.get(base)
    if (!byUse) { byUse = new WeakMap(); effectiveCache.set(base, byUse) } // 这个 base 配置第一次见：建内层表
    const useKey = spec.use ?? noUse                                       // undefined 收不了，哨兵当键
    const cached = byUse.get(useKey)
    if (cached !== undefined) return cached                                 // 两个引用都没变：合并结果照用
    const rules = fileRegexRules(spec.use ?? [])
    const merged: PermissionsConfig = rules.length ? { ...base, rules: [...(base.rules ?? []), ...rules] } : base
    // 边界预编译：用户写的 rule.resource 若是 regex 形，坏 pattern 在这里清晰报错，不拖到 evaluate 里裸抛（和 fileRegex 同一道理）。
    for (const rule of merged.rules ?? []) {
        if (isRegexPattern(rule.resource)) {
            try { compiledRegex(rule.resource, rule.resource) } catch (error) {
                const problem = (error as Error).message
                throw new Error(`permissions 规则的 regex ${JSON.stringify(rule.resource)} 编译不过：${problem}`)
            }
        }
    }
    byUse.set(useKey, merged)                                               // 缓存合并结果：base 或 use 引用变了自然失效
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

/** ['edit', {fileRegex}] 组选项形的判定 + 成员展开。
 *  agent.ts 的 buildTools（展开工具）和这里的 fileRegexRules（翻规则）共用这一份判定，形状契约只写一次。
 *  @param input .use() 的一个条目（工具对象 / 组名串 / 数组）
 *  @returns 组选项形 → 成员名数组；其余形状 → undefined */
export function groupMembers(input: UseInput): string[] | undefined {
    if (!Array.isArray(input) || typeof input[0] !== 'string') return undefined
    if (input.length > 1 && !isPlainObject(input[1])) return undefined
    return groupNames(input[0])
}

// fileRegex → permissions rules（Roo 的 groups → rules 翻译）：找 ['edit', {fileRegex}] 组选项形。
// 每个成员翻成一对规则：deny「不匹配的文件」（否定 regex）、allow「匹配的文件」（锚定源，和 deny 的 lookahead 同一份）。
// tiered：deny tier 先命中不匹配文件，匹配文件落到 allow tier；last-wins：allow 写在 deny 后，匹配文件被 allow 覆盖。两种排序同结果。
// deny 用否定 regex 而不是 '**'：'**' 在 tiered 的 deny tier 命中一切，会把全部编辑静默 deny 掉。
function fileRegexRules(inputs: UseInput[]): PermissionRule[] {
    const rules: PermissionRule[] = []
    const walk = (input: UseInput): void => {
        if (!Array.isArray(input)) return             // 工具对象 / 组名串：没有 fileRegex 选项可翻
        const options = input[1] as { fileRegex?: string } | undefined
        if (options?.fileRegex) {
            const anchored = anchoredFileRegexSource(options.fileRegex)   // allow / deny 共用这一份源，两半判据一致
            const deny = denyUnless(anchored)
            // 边界预编译（.use 翻译就在这跑）：坏 regex 在这里清晰报错，不拖到 evaluate 里裸抛。
            // deny pattern 内嵌 anchored（regex 形原样嵌入，gitignore / 通配符形转写加锚后嵌入），
            // 一次编译同时点名原 fileRegex 和 deny pattern——坏 regex 只在这里报一次。
            try { compiledRegex(deny, deny) } catch (error) {
                const problem = (error as Error).message
                throw new Error(`['edit', { fileRegex: ${JSON.stringify(options.fileRegex)} }] 翻译失败：`
                    + `deny pattern ${JSON.stringify(deny)} 编译不过：${problem}`)
            }
            for (const member of groupMembers(input) ?? []) {
                rules.push({ action: member, resource: deny, effect: 'deny' })
                rules.push({ action: member, resource: anchored, effect: 'allow' })
            }
        }
        for (const item of input as UseInput[]) walk(item)   // 嵌套数组（Roo groups 可套数组）：逐项继续挖
    }
    for (const input of inputs) walk(input)
    return rules
}

// 锚定源 → 「不匹配」的 deny pattern：整串不匹配时才 deny。
// 逐位置 lookahead 否定 (?:(?!X)[\s\S])* 意为"没有任何位置能匹配 X"，是 RegExp(X).test(resource)（搜索语义）的精确否定。
// X 是锚定形（^...$）时：(^base$) 只在位置 0 且 base 匹配整串才成功 → deny 命中 ⟺ allow 不命中，精确互补；
// regex 形 X 不带 ^（搜索语义）：deny 命中 ⟺ 整串任何位置都不匹配，同样和 allow 的搜索 test 互补。
// 位置间用 [\s\S] 而不是 .：. 不匹配换行，Bash command 这类带 \n 的资源会被 . 卡住漏判。
function denyUnless(anchored: string): string {
    return `^(?:(?!${anchored})[\\s\\S])*$`
}

// gitignore 形状判定（单一来源，anchoredFileRegexSource 和 matchResource 共用）：含 / 或 ** 或 ~ 开头。
function isGitignoreShape(pattern: string): boolean {
    return pattern.includes('/') || pattern.includes('**') || pattern.startsWith('~')
}

// fileRegex → 锚定 regex 源（^...$）：allow 规则的 resource 和 deny 的否定 lookahead 的单一来源，deny/allow 精确互补。
// regex 形（\.ts$ / ^...$ / (?...）原样——RegExp.test 本来就是搜索语义，再包 ^...$ 会把 '\.ts$' 这种尾部锚定的搜索杀掉；
// gitignore 形按 gitignore 转写，任意深度匹配语义 → 加深度前缀（条件和 matchGitignore 一致：不以 / 开头、不含 **）；
// 其余（通配 * ? / 裸词）按 wildcardSource 转写后全串锚定，和 matchWildcard 同判据。
function anchoredFileRegexSource(fileRegex: string): string {
    if (isRegexPattern(fileRegex)) return fileRegex
    if (isGitignoreShape(fileRegex)) {
        const depth = fileRegex.startsWith('/') || fileRegex.includes('**') ? '' : '(?:.*[/\\\\])?'
        return `^${depth}${gitignoreSource(fileRegex)}$`
    }
    return `^${wildcardSource(fileRegex)}$`
}

// ================= 判定入口 =================

/** 这次工具调用怎么办：'allow' | 'deny' | 'ask'。
 *  @param action 工具名（'Bash' / 'Read'）；resources 这次调用的资源串，空 = 用 '*' 去撞 resource:'*' 的规则。 */
export function evaluate(config: PermissionsConfig, action: string, resources: string[]): PermissionEffect {
    const targets = resources.length ? resources : ['*']   // 没给资源就用 '*' 去撞 resource:'*' 的规则
    const effects = targets.map(resource => matchRule(config, action, resource))   // 每个资源各过一遍规则表
    if (effects.includes('deny')) return 'deny'                                // 多资源合并：any deny 最大
    if (effects.includes('ask')) return 'ask'                                  // 其次 any ask
    if (effects.every(effect => effect === 'allow')) return 'allow'            // 全 allow 才 allow
    const mode = config.defaultMode ?? 'default'
    if (mode === 'acceptEdits') return EDIT_TOOLS.has(action.toLowerCase()) ? 'allow' : 'ask'   // 编辑族放行，其余照问
    return MODE_EFFECT[mode]                                                   // 无匹配：fall through 到 defaultMode
}

/** bare tool name deny（resource '*'）自动从 context 移除工具；scoped（Bash(rm *)）留工具拦匹配调用。
 *  @param config 生效的 permissions 配置
 *  @param tools agent-core 的完整工具列表
 *  @returns 过滤掉 bare deny 后的工具列表（EndConversation 例外，永不移除） */
export function visibleTools(config: PermissionsConfig, tools: CoreTool[]): CoreTool[] {
    return tools.filter(tool => {
        // EndConversation 是 core 的收场工具：bare deny 把它摘掉，模型就没法结束对话，所以永不移除
        if (tool.name === 'EndConversation') return true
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
        // tiered：按 deny→ask→allow 顺序，哪个 tier 有匹配就返回哪个 tier；tier 内具体哪条规则命中不影响结果（同 tier 同 effect）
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
    if (pattern === '*') return true                                                       // '*' 任意资源直接收
    if (pattern.startsWith('!')) return !matchResource(pattern.slice(1), resource, effect)  // gitignore 否定：剩余部分的匹配结果取反
    if (isRegexPattern(pattern)) return compiledRegex(pattern, pattern).test(resource)       // 完整 regex 形（^ $ (? 开头结尾）：直接 test（编译已缓存）
    if (isGitignoreShape(pattern)) return matchGitignore(pattern, resource, effect)           // gitignore 形（含 / 或 ** 或 ~ 开头）
    if (pattern.includes('*') || pattern.includes('?')) return matchWildcard(pattern, resource)  // 通配符形（* ?）：整串锚定，编译缓存 matchWildcard 自带
    // 裸词按 gitignore basename 匹配：.env 命中任意深度 a/.env，深度前缀在 matchGitignore 加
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
// 编译缓存键 = pattern|effect：深度前缀按 effect 加，同一 pattern 不同 effect 的源不同。
function matchGitignore(pattern: string, resource: string, effect: PermissionEffect): boolean {
    let source = gitignoreSource(pattern)
    if (effect !== 'allow' && !pattern.startsWith('/') && !pattern.includes('**')) {
        // 深度前缀带分隔符（任意路径 + / 或 \）：担保「任意深度匹配 basename」语义——
        // .env 命中 a/.env、a\b\.env，但不命中 prod.env；不带分隔符的 (.*) 会让 prod.env 后缀命中，deny/ask 过度匹配。
        // ~ 展开的 Windows 模式同形：资源分隔符是 \，字符类两个都认，不用分平台。
        source = `(?:.*[/\\\\])?${source}`
    }
    return compiledRegex(`${pattern}|${effect}`, `^${source}$`).test(resource)
}

// 按完整 regex 识别：^ 开头、$ 结尾、或含 (?（前瞻组）
function isRegexPattern(pattern: string): boolean {
    return pattern.startsWith('^') || pattern.endsWith('$') || pattern.includes('(?')
}
