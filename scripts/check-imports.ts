/*
 导入关系检查：扫 src/ 全部 .ts 和 examples/，验证 AGENTS.md 的硬规则。
 运行：node scripts/check-imports.ts（通过时退出码 0 并打印导入表；违规逐条列出并以 1 退出）。
 规则：
 1. utils/ 是叶子：值导入只能出 node 内置、utils 内部、白名单裸包 zod
    （utils/json-schema.ts 的 zod → JSON Schema 转换是 utils 里唯一的裸包依赖）。
 2. types.ts 是根：自己不能有值导入（LIFECYCLE_EVENTS 这类运行时常量住在这里，别的主体值导入它是安全的，
    只要 types.ts 自己不反向值导入谁——它的运行时图必须是空的）。
 3. 值导入环全是错：记录通道走 utils/recording.ts 叶子，src 现状零值环——再出现环就是错。
 4. examples/ 的 SDK 导入只认 'agent-sdk'（调用方不深链 src 内部），相对导入只能在 examples 内部，
    裸包只认 agent-sdk / zod。
*/

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'src')
const examples = join(root, 'examples')

// 文件属于 src 下哪一层：第一级目录名（utils）或文件名（agent / types ...）
const layer = (file: string) => relative(src, file).split(/[\\/]/)[0]!.replace(/\.ts$/, '')

// 递归列出目录下的全部 .ts
const list = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? list(path) : path.endsWith('.ts') ? [path] : []
}) : []

// 抽出一个文件的静态导入 / 再出口（import ... from / export ... from / 裸导入 import './x.js'，单双引号都认）：
// [说明符原样, 解析后的目标绝对路径（.ts，仅相对导入有）, 是否仅类型]。
// 多行 import { ... } 也认（[^'"] 含换行）。相对说明符写 .js（NodeNext 约定），实际文件是 .ts：统一换成 .ts 再比，
// layer / 环检测才认得同一份键——export from 漏看会让 index.ts 这类再出口文件在图里凭空消失。
const IMPORT_RE = /^(?:import|export)\s+(type\s+)?(?:[^'"]*from\s+)?['"]([^'"]+)['"]/gm
const scan = (file: string) => [...readFileSync(file, 'utf8').matchAll(IMPORT_RE)]
    .map(match => ({
        spec: match[2],
        to: match[2].startsWith('.') ? resolve(dirname(file), match[2]).replace(/\.js$/, '.ts') : undefined,
        typeOnly: Boolean(match[1]),
    }))

const files = list(src)
const graph = new Map(files.map(file => [file, scan(file)]))
const problems: string[] = []

// utils 里唯一允许的裸包：zod（json-schema.ts 的 zod → JSON Schema 转换）
const UTILS_BARE_OK = new Set(['zod'])

// 规则 1 + 2：utils 叶子；types.ts 是根（自己不能有值导入，否则别的主体值导入它就成运行时环）
for (const [from, edges] of graph) for (const { to, spec, typeOnly } of edges) {
    if (layer(from) === 'utils' && !typeOnly) {
        const insideUtils = to !== undefined && to.startsWith(join(src, 'utils'))
        const allowedBare = to === undefined && (spec.startsWith('node:') || UTILS_BARE_OK.has(spec))
        if (!insideUtils && !allowedBare) {
            problems.push(`utils/ 是叶子，值导入只能出 node 内置 / utils 内部 / zod：${relative(src, from)} → ${spec}`)
        }
    }
    if (layer(from) === 'types' && !typeOnly) {
        problems.push(`types.ts 是根，不能有值导入：${relative(src, from)} → ${spec}`)
    }
}

// 规则 3：值导入环全是错——记录通道走 utils/recording.ts 叶子，src 现状零值环。
// 环只可能由 src 内部文件构成，裸包（to undefined）不进图。
const state = new Map<string, 'visiting' | 'done'>()
const cycles: string[][] = []
const visit = (file: string, path: string[]) => {
    if (state.get(file) === 'done') return
    if (state.get(file) === 'visiting') {
        cycles.push([...path.slice(path.indexOf(file)), file])
        return
    }
    state.set(file, 'visiting')
    for (const { to, typeOnly } of graph.get(file) ?? []) if (!typeOnly && to !== undefined) visit(to, [...path, file])
    state.set(file, 'done')
}
for (const file of files) visit(file, [])
const seenCycles = new Set<string>()
for (const cycle of cycles) {
    const key = cycle.map(node => relative(src, node)).join(' → ')
    if (seenCycles.has(key)) continue
    seenCycles.add(key)
    problems.push(`值导入环：${key}`)
}

// 规则 4：examples 只从 'agent-sdk' 进 SDK，相对导入不出 examples，裸包只认 agent-sdk / zod
if (existsSync(examples)) for (const file of list(examples)) {
    for (const { to, spec } of scan(file)) {
        if (to !== undefined) {
            if (to.startsWith(src)) problems.push(`examples 深链 src：${relative(root, file)} → ${to}`)
            else if (!to.startsWith(examples)) problems.push(`examples 相对导入出了 examples：${relative(root, file)} → ${to}`)
        } else if (!spec.startsWith('node:')) {
            const allowed = spec === 'agent-sdk' || spec === 'zod'
            if (!allowed) {
                problems.push(`examples 的裸导入只认 agent-sdk / zod：${relative(root, file)} → ${spec}`)
            }
        }
    }
}

// 打印导入表（值导入），方便对照；裸包 / node 内置按说明符原样显示
for (const [from, edges] of graph) {
    const values = edges.filter(edge => !edge.typeOnly).map(edge => edge.to !== undefined ? relative(src, edge.to) : edge.spec)
    console.log(`${relative(src, from).padEnd(28)} ${values.join(', ') || '—'}`)
}
if (problems.length) { console.error('\n' + problems.join('\n')); process.exit(1) }
console.log(`\n通过：src ${files.length} 个文件 + examples，没有 utils 越层、types.ts 值导入、值导入环、examples 深链。`)
