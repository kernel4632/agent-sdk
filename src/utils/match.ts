/*
 匹配器：通配符（* ?）和 regex 对文本做匹配；事件源先取 payload 的 subject 字段再匹配。
 when.ts（事件 matcher）、permissions.ts（资源匹配 / fileRegex 转写）、tools.ts（通配符串过滤）、memory.ts（rules 单层通配）共用，数据一个来源。
 调用示例：
   matchWildcard('*.env', 'secrets.env')             // true：* 匹配任意串
   wildcardSource('*.env')                           // '[\s\S]*\.env'：通配符 → regex 源（不锚定），matchWildcard 和 permissions 共用
   matchWildcard('Bash(rm *)', 'Bash(rm -rf /)')    // true：括号里的通配符照样生效
   matches('Bash', { tool: 'Bash' })                 // true：事件载荷的 subject 字段匹配通配符（字段顺序见 subjectOf）
   matches('*', { tool: 'Bash' })                    // true：'*' 匹配一切（有 subject 的载荷）
   matches('*', { unrelated: 1 })                    // false：载荷没有 subject 字段，谁都不中（'*' 也不例外）
   matches(/^Stop$/, 'Stop')                         // true：regex 直接测 subject 字符串
*/

/** 把 regex 元字符转义成字面量。 */
export function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 通配符 → regex 源（不锚定）：* → 任意串，? → 单字符，其余转义成字面量。matchWildcard 和 permissions 的 fileRegex 转写共用这一份。
 *  * / ? 用 [\s\S] 而不是 .：. 不匹配换行，多行资源（带 \n 的 Bash command、多行 reason 的 StopFailure）
 *  会被 matcher:'permissions*' 这类通配符静默漏掉。[\s\S] 跨换行，和 permissions 的 denyUnless 否定 lookahead 同一选择。 */
export function wildcardSource(pattern: string): string {
    return [...pattern].map(ch => ch === '*' ? '[\\s\\S]*' : ch === '?' ? '[\\s\\S]' : escapeRegExp(ch)).join('')
}

// 通配符 regex 编译缓存：tools.ts（每轮每工具 × 每个通配符串）和 memory.ts（rules 目录逐文件）每轮直接调
// matchWildcard，不缓存就是每次现编译。键 = pattern，数量用户可控有界（和 permissions.ts 的 compiledRegexes 同理由）。
const wildcardRegexes = new Map<string, RegExp>()

/** 通配符匹配：wildcardSource 转源后整串锚定（编译结果按 pattern 缓存）。 */
export function matchWildcard(pattern: string, text: string): boolean {
    let regex = wildcardRegexes.get(pattern)
    if (!regex) { regex = new RegExp(`^${wildcardSource(pattern)}$`); wildcardRegexes.set(pattern, regex) }
    return regex.test(text)
}

/** subject 提取：tool → action → name → type → source → reason；payload 是字符串时它自己就是 subject。 */
export function subjectOf(payload: unknown): string | undefined {
    if (typeof payload === 'string') return payload
    if (payload === null || typeof payload !== 'object') return undefined
    const record = payload as Record<string, unknown>
    const subject = record.tool ?? record.action ?? record.name ?? record.type ?? record.source ?? record.reason
    return subject === undefined ? undefined : String(subject)
}

/**
  * 事件 matcher：先取 subject——载荷没有 subject 字段时谁都不中（'*' 也不例外，
  * when.test 的契约：无 subject 的载荷匹配不上任何订阅）；有 subject 时：
  * '*' 匹配一切，regex 直接测，通配符串转 regex 测。
  * PreToolUse/PostToolUse 的载荷带 tool，SessionStart 一类带 type/source；userland 放这些字段就能被匹配。
  */
export function matches(matcher: string | RegExp, payload: unknown): boolean {
    const subject = subjectOf(payload)
    if (subject === undefined) return false                      // payload 没有 subject 字段：谁都不中
    if (matcher === '*') return true                              // '*' 匹配一切（有 subject 的）
    if (matcher instanceof RegExp) return matcher.test(subject)
    return matchWildcard(matcher, subject)
}