/*
 scanner：bash 子命令分析器——按 && || ; | 拆条、逐条给 permissions 引擎查；
 剥 wrapper（sudo / env / timeout / nohup 等）、拆 VAR=value 前缀、读只读命令集直通、
 重定向目标单独拿出来查、命令替换（$() / 反引号）标记出来。opencode / Claude Code 都用这个形状。
 调用示例：
   scan('sudo git push origin main && ls -la > out.txt')
   // [{ command: 'git push origin main', readonly: false, redirects: [] },
   //  { command: 'ls -la', readonly: true, redirects: ['out.txt'] }]
   scan('echo $(whoami)')   // [{ command: 'echo $(whoami)', readonly: true, redirects: [], substitution: true }]
*/

export type Subcommand = { command: string; readonly: boolean; redirects: string[]; substitution: boolean }

// 读只读命令集：这些直接放行不用问人（deny / ask 规则照样拦得住）。
const READ_ONLY = new Set(['ls', 'cat', 'echo', 'pwd', 'which', 'head', 'tail', 'wc', 'grep', 'find', 'du', 'df', 'whoami', 'date', 'uname'])
// git 的只读子命令。
const GIT_READ_ONLY = new Set(['status', 'log', 'diff', 'show', 'branch'])
// wrapper：剥掉再查内层命令。
const WRAPPERS = new Set(['sudo', 'env', 'timeout', 'nice', 'nohup', 'xargs', 'bash', 'sh', 'zsh', 'command'])

export function scan(command: string, maxLength = 4096): Subcommand[] {
    if (command.length > maxLength) throw new Error(`command too long: ${command.length} > ${maxLength}`)
    const substitution = /\$\(|`/.test(command)                       // 命令替换：内层命令看不到，标记出来让引擎知道
    return command.split(/&&|\|\||;|\|/).map(part => part.trim()).filter(Boolean).map(part => {
        const redirects = [...part.matchAll(/\d?>>?\s*([^\s;&|]+)/g)].map(match => match[1])   // 重定向目标单独查
        const commandOnly = part.replace(/\d?>>?\s*[^\s;&|]+/g, '').trim()
        const stripped = stripWrappers(commandOnly)
        return { command: stripped, readonly: isReadOnly(stripped), redirects, substitution }
    })
}

// 剥 wrapper 和 VAR=value 前缀，露出真正要查的命令。
function stripWrappers(part: string): string {
    const words = part.split(/\s+/)
    while (words.length && WRAPPERS.has(words[0])) words.shift()
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift()
    return words.join(' ')
}

// 读只读判定：整条在集合里，或 git + 读只读子命令。
function isReadOnly(part: string): boolean {
    const words = part.split(/\s+/)
    if (READ_ONLY.has(words[0] ?? '')) return true
    return words[0] === 'git' && GIT_READ_ONLY.has(words[1] ?? '')
}
