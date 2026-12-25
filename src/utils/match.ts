/*
 匹配器：通配符（* ?）和 regex 对文本做匹配；事件源先取 payload 的 subject 字段再匹配。
 when.ts（生命周期事件 matcher）、agent.ts（工具名 / 通配符资源匹配）和 permissions.ts（fileRegex 通配符转写）共用，数据一个来源。
 调用示例：
   matchWildcard('*.env', 'secrets.env')             // true：* 匹配任意串
   wildcardSource('*.env')                           // '.*\.env'：通配符 → regex 源（不锚定），matchWildcard 和 permissions 共用
   matchWildcard('Bash(rm *)', 'Bash(rm -rf /')     // true：括号里的通配符照样生效
   matches('Bash', { tool: 'Bash' })                 // true：事件载荷的 subject 字段匹配通配符（字段顺序见 subjectOf）
   matches('*', { tool: 'Bash' })                    // true：'*' 匹配一切（有 subject 的载荷）
   matches('*', { unrelated: 1 })                    // false：载荷没有 subject 字段，谁都不中（'*' 也不例外）
   matches(/^Stop$/, 'Stop')                         // true：regex 直接测 subject 字符串
*/

/** 把 regex 元字符转义成字面量。 */
export function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 通配符 → regex 源（不锚定）：* → 任意串，? → 单字符，其余转义成字面量。matchWildcard 和 permissions 的 fileRegex 转写共用这一份。 */
export function wildcardSource(pattern: string): string {
    return [...pattern].map(ch => ch === '*' ? '.*' : ch === '?' ? '.' : escapeRegExp(ch)).join('')
}

/** 通配符匹配：wildcardSource 转源后整串锚定。 */
export function matchWildcard(pattern: string, text: string): boolean {
    return new RegExp(`^${wildcardSource(pattern)}$`).test(text)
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