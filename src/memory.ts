/*
  memory——agent system 的 memory 四段拼装：project / user / rules / auto。
  唯一消费者是 agent.ts 的 buildConfig：spec.system 是对象形（{ prompt, memory }）时，
  按给没给读记忆文件拼在 prompt 后面；字符串形 system 不经过这里（agent.ts 直接透传）。

  调用示例（内部，agent.ts 调）：
    assembleSystem(spec)   // 对象形 system → 拼好的 system 文本；记忆文件缺失不报错（记忆是可选的）
    clearCaches()          // 清内容缓存（测试隔离入口，helpers.resetTestIsolation 每个测试前调）
*/

import { readFileSync, readdirSync, statSync } from 'node:fs' // 读记忆文件（四段的每一段）；stat 拿 mtimeMs 做内容缓存
import { homedir } from 'node:os'                            // ~ 展开成家目录（用户记忆路径）
import { join, resolve } from 'node:path'                    // 记忆文件路径拼接和 workingDir anchor 解析
import { matchWildcard } from './utils/match.js'             // rules 单层通配匹配（和 when 的事件 matcher 同一份实现）
import type { AgentSpec } from './types.js'                  // spec 形状（system / workingDir 字段）

/** system 组装：prompt 打底，memory 四段（project / user / rules / auto）按给没给读文件拼在后面。
 *  @param spec agent spec，读 system / workingDir 字段
 *  @returns 拼好的 system 文本；没给 system 是 undefined；记忆文件缺失不报错（记忆是可选的） */
export function assembleSystem(spec: AgentSpec): string | undefined {
    const system = spec.system
    if (system === undefined) return undefined    // 没给 system：不带 system 段
    if (typeof system === 'string') return system // 字符串形式直接透传（没有 memory 四段可拼）
    const parts = [system.prompt]
    const memory = system.memory
    if (memory) {
        const anchor = spec.workingDir ?? process.cwd()     // 相对路径 anchor 在 workingDir
        if (memory.project) parts.push(section('项目记忆', readFile(memory.project, anchor)))
        // user 记忆惯例是 ~ 家目录路径（expandHome 展开成绝对路径），不需要 workingDir anchor；不带 ~ 的路径按 cwd 相对读
        if (memory.user) parts.push(section('用户记忆', readFile(expandHome(memory.user))))
        if (memory.rules) parts.push(section('规则', readRules(memory.rules, anchor)))
        // memory.auto：auto memory 没有路径，SDK 不读，spec 透传给 userland
    }
    return parts.filter(Boolean).join('\n\n')
}

// 记忆分段拼装：有内容 → "## 标题\n内容" 一段；空内容 → 空串（assembleSystem 的 filter(Boolean) 滤掉，不留空段）。
function section(label: string, content: string): string {
    return content ? `## ${label}\n${content}` : ''
}

// 记忆文件内容缓存：键 = 解析后的文件路径，值带 mtimeMs（见 readFile）。
// 为什么缓存：每条消息 run 都 assembleSystem（agent.ts 的 #ensure / #sync 每轮调 buildConfig），
// 不缓存就是每条消息同步重读 CLAUDE.md / 用户记忆 / 整个规则目录，阻塞事件 loop。
// LRU 上限（和 store 的 QUERY_VECTOR_LIMIT 同待遇）：长进程多 tenant 读不同记忆文件时，
// 没上限这两个 Map 无界增长；满了踢队头（最久没用），代价只是下次访问该文件多一次同步重读。
const FILE_CACHE_LIMIT = 256
const fileCache = new Map<string, { mtimeMs: number; content: string }>()
// rules 目录列表缓存（通配 rules 的目录部分）：键 = 目录绝对路径，值带目录 mtimeMs——
// 目录内容增删会动 mtime，没变就用上次列表；文件内容不在这，各自走 fileCache（见 listDir）。
// 同样受 FILE_CACHE_LIMIT 的 LRU 上限。
const dirCache = new Map<string, { mtimeMs: number; names: string[] }>()

// 测试隔离入口：清掉上面两个内容缓存。为什么需要：
// 测试里同一路径跨用例复用且 mtime 恰好没变（同一秒内重写完全可能）时，旧内容会漏进下一个测试。
// helpers.ts 的 resetTestIsolation 每个测试前调它——隔离由代码担保，不靠 tempDir 随机路径碰运气。
// 生产长进程的无界增长由上面的 LRU 上限（FILE_CACHE_LIMIT）管，clearCaches 只管测试隔离。
export function clearCaches(): void { fileCache.clear(); dirCache.clear() }

// 读一个记忆文件；不存在返回空串（记忆是可选的，别因为缺个 CLAUDE.md 就不开工）。
// 只静默 ENOENT：文件不存在（含 CLAUDE.md 拼成 CLADUE.md 这类文件名拼错——拼错和缺文件在文件系统上不可区分，
// 一样静默空串，system 少一段没人知道）；没权限、是目录这类非 ENOENT 才 console.warn 点名。
// 内容按 path+mtimeMs 缓存：命中前 stat 一次，mtime 没变就用缓存内容，不重读。
function readFile(path: string, anchor?: string): string {
    const full = anchor ? resolve(anchor, path) : path           // 解析后的路径 = 缓存键
    try {
        const { mtimeMs } = statSync(full)                       // stat 一次：mtime 没变就用缓存
        const cached = fileCache.get(full)
        if (cached && cached.mtimeMs === mtimeMs) {
            fileCache.delete(full)                               // 命中：挪到队尾（LRU），热门文件满时不被踢
            fileCache.set(full, cached)
            return cached.content
        }
        const content = readFileSync(full, 'utf8')
        fileCache.delete(full)                                   // 旧条目（mtime 变了）或新键：先摘旧位
        // LRU 踢队头（最久没用）：size ≥ LIMIT 担保非空，! 就是那条边界
        if (fileCache.size >= FILE_CACHE_LIMIT) fileCache.delete(fileCache.keys().next().value!)
        fileCache.set(full, { mtimeMs, content })                // 记 mtime + 内容：下条消息 stat 命中就免读
        return content
    } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return ''     // 文件不存在：记忆可选，空串
        console.warn(`memory：读取 ${path} 失败`, error)                   // 其他失败：点名，不静默
        return ''
    }
}

// 路径开头的 ~ 展开成家目录（~/.claude/CLAUDE.md → <家目录>/.claude/CLAUDE.md）；~/ 和 ~\ 两形都认（Windows 习惯写 ~\）。
// 不带 ~ 的路径原样返回。
function expandHome(path: string): string {
    return path === '~' || path.startsWith('~/') || path.startsWith('~\\') ? join(homedir(), path.slice(1)) : path
}

// 列目录文件名，结果按目录 mtime 缓存：rules 通配每条消息都 readdirSync 列目录，
// 目录内容没增删（mtime 没变）就用上次列表。stat / readdir 的错抛给 readRules 的 catch 统一点名。
function listDir(dir: string): string[] {
    const { mtimeMs } = statSync(dir)                           // stat 一次：mtime 没变就用缓存列表
    const cached = dirCache.get(dir)
    if (cached && cached.mtimeMs === mtimeMs) {
        dirCache.delete(dir)                                    // 命中：挪到队尾（LRU），热门目录满时不被踢
        dirCache.set(dir, cached)
        return cached.names
    }
    const names = readdirSync(dir)
    dirCache.delete(dir)                                        // 旧条目（mtime 变了）或新键：先摘旧位
    if (dirCache.size >= FILE_CACHE_LIMIT) dirCache.delete(dirCache.keys().next().value!)   // 踢队头（最久没用）
    dirCache.set(dir, { mtimeMs, names })                       // 记 mtime + 列表：下条消息 stat 命中就免列
    return names
}

// rules 是单层通配（'.claude/rules/*.md'）：目录部分字面、文件名部分通配；没通配符当单文件读。
// ~ 展开两条分支都要做：~/rules/x.md 不展开会被 resolve 当相对路径拼在 anchor 后，内容静默空。
function readRules(pattern: string, anchor: string): string {
    // 先统一分隔符：Windows 习惯写 .claude\rules\*.md。留着反斜杠时通配分支按 '/' 切目录，
    // slash 找不到 '/' 会把整个 pattern 当文件名、dir 落到 '.'，matchWildcard 永不中，静默返回空串。
    pattern = pattern.replaceAll('\\', '/')
    const slash = pattern.lastIndexOf('/')
    const file = slash < 0 ? pattern : pattern.slice(slash + 1)
    const dir = slash < 0 ? '' : pattern.slice(0, slash)
    const hasWild = (part: string) => part.includes('*') || part.includes('?')
    // 单文件：文件名和目录部分都没通配符。先展开 ~ 再读（展开后是绝对路径，readFile 的 resolve 原样认）
    if (!hasWild(file) && !hasWild(dir)) return readFile(expandHome(pattern), anchor)
    // 单层通配只认文件名部分（'.claude/rules/*.md'）：目录部分也带通配（'.claude/*/rules.md'）时
    // listDir 会拿带字面 * 的路径去 stat，必然 ENOENT 静默落空——和「没配 rules」分不开，点名。
    if (hasWild(dir)) {
        console.warn(`memory：rules ${pattern} 的目录部分带通配符，单层通配只认文件名部分，规则读空`)
        return ''
    }
    // 通配：目录部分同样展开 ~，listDir / join 都用它
    const listRoot = expandHome(dir || '.')
    try {
        return listDir(resolve(anchor, listRoot))                    // 列目录文件名（mtime 缓存）
            .filter(name => matchWildcard(file, name))             // 只留文件名匹配通配的
            .sort()                                                // 按文件名排序，段落顺序稳定
            .map(name => readFile(join(listRoot, name), anchor))    // 逐个读文件（内容 mtime 缓存；缺文件给空串）
            .filter(Boolean)                                       // 空文件丢掉
            .join('\n\n')                                          // 拼成一段
    } catch (error) {
        // 和单文件 readFile 同待遇：只静默 ENOENT（目录不存在 = 记忆可选，空串不停工）；
        // 其他错误（没权限、路径中间是文件）console.warn 点名——通配分支全静默吞错的话，
        // rules 读不了和没配 rules 分不开，system 少一段没人知道。
        if ((error as { code?: string }).code === 'ENOENT') return ''
        console.warn(`memory：读取规则目录 ${pattern} 失败`, error)
        return ''
    }
}
