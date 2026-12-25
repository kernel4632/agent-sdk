/*
 scanner：bash 子命令分析器——按 && || ; | 拆条、逐条给 permissions 引擎查；
 剥 wrapper（sudo / env / timeout / nohup 等）、拆 VAR=value 前缀、读只读命令集直通、
 重定向目标单独拿出来查、命令替换（$() / 反引号）标记出来、$VAR 用 process.env 展开后再查、
 UNC / 盘符反斜杠路径归一化成 /（gitignore 风格的 matcher 按 / 匹配）。opencode / Claude Code 都用这个形状。
 调用示例：
   scan('sudo git push origin main && ls -la > out.txt')
   // [{ command: 'git push origin main', readonly: false, redirects: [] },
   //  { command: 'ls -la', readonly: true, redirects: ['out.txt'] }]
   scan('echo $(whoami)')   // [{ command: 'echo $(whoami)', readonly: true, redirects: [], substitution: true }]
   scan('cat \\\\srv\\share\\secrets.txt')   // command 归一化成 'cat //srv/share/secrets.txt'，*.secrets* 规则命中得了
*/

export type Subcommand = { command: string; readonly: boolean; redirects: string[]; substitution: boolean }

// 读只读命令集：这些直接放行不用问人（deny / ask 规则照样拦得住）。
const READ_ONLY = new Set(['ls', 'cat', 'echo', 'pwd', 'which', 'head', 'tail', 'wc',
    'grep', 'find', 'du', 'df', 'whoami', 'date', 'uname'])
// git 的只读子命令。
const GIT_READ_ONLY = new Set(['status', 'log', 'diff', 'show', 'branch'])
// wrapper：剥掉再查内层命令。
const WRAPPERS = new Set(['sudo', 'env', 'timeout', 'nice', 'nohup', 'xargs', 'bash', 'sh', 'zsh', 'command'])

// maxLength = 4096：拆分正则的防拖垮上限，超长命令调用方自己截断再查。
export function scan(command: string, maxLength = 4096): Subcommand[] {
    if (command.length > maxLength) throw new Error(`command too long: ${command.length} > ${maxLength}`)
    const substitution = /\$\(|`/.test(command)                       // 命令替换：内层命令看不到，标记出来让引擎知道（在原文上判，展开不动它）
    const expanded = expandVars(command)                             // $VAR / ${VAR} 用 process.env 展开：规则才能匹配 $HOME/.ssh 这类路径
    // 先拆条整理：按 && || ; | 拆条 → 去首尾空格 → 丢空段，得到待分析的 parts。
    // 引号内的 | 也会被拆（grep 'a|b' 劈成两条命令）：已知取舍，示例级分析器接受。
    const parts = expanded.split(/&&|\|\||;|\|/).map(part => part.trim()).filter(Boolean)
    // 逐条分析：重定向单独查、剥 wrapper、露出真正要查的命令
    return parts.map(part => {
        const redirects = [...part.matchAll(/\d?>>?\s*([^\s;&|]+)/g)].map(match => unUnc(match[1]))   // 重定向目标单独查（UNC 归一化）
        const commandOnly = part.replace(/\d?>>?\s*[^\s;&|]+/g, '').trim() // 去掉重定向部分，只剩命令本身
        const stripped = unUnc(stripWrappers(commandOnly))            // 剥 sudo/env 这类 wrapper + UNC 归一化，露出真正要查的命令
        return { command: stripped, readonly: isReadOnly(stripped), redirects, substitution }
    })
}

// $VAR / ${VAR} 用 process.env 展开；没定义的变量原样保留（引擎看到 $FOO 原文，不知道值就不假装知道）。
function expandVars(command: string): string {
    return command.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced, plain) => {
        return process.env[braced ?? plain] ?? whole
    })
}

// UNC / 盘符反斜杠路径归一化成 /：\\srv\share\x → //srv/share/x、C:\Users → C:/Users——
// gitignore 风格的 matcher 按 / 匹配，不归一化规则就撞不上。bash 的反斜杠转义字符也会被换掉，示例级分析器接受这个取舍。
function unUnc(command: string): string {
    return command.split(/\s+/).map(word => word.includes('\\') ? word.replaceAll('\\', '/') : word).join(' ')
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
