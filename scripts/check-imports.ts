/*
 导入关系检查：扫 src/ 全部 .ts 和 examples/，验证 AGENTS.md 的硬规则。
 运行：node scripts/check-imports.ts（通过时退出码 0 并打印导入表；违规逐条列出并以 1 退出）。
 规则：
 1. utils/ 是叶子：值导入只能出 node 内置、utils 内部、白名单裸包 zod
    （utils/json-schema.ts 的 zod → JSON Schema 转换是 utils 里唯一的裸包依赖）。
 2. types.ts 是根：自己不能有值导入（LIFECYCLE_EVENTS 这类运行时常量住在这里，别的主体值导入它是安全的，
    只要 types.ts 自己不反向值导入谁——它的运行时图必须是空的）。
 3. 值导入环全是错：记录通道走 utils/recording.ts 叶子，src 现状零值环——再出现环就是错。
 4. examples/ 的 SDK 导入只认 '@kernel4632/agent-sdk'（调用方不深链 src 内部），相对导入只能在 examples 内部，
    裸包只认 agent-sdk / zod。
  5. 主体文件的类型导入只认 types.ts（类型入口唯一）：types.ts 自己是转出口枢纽、utils 是叶子，两者不受此限。
  6. OP_DEFS 的每个 op 在 store.ts 有 trackOp 记录点（源码出现 op: '<键>' 字样）：加 op 要动四处，
     第④处（store.ts 工厂方法调 trackOp）没有编译哨兵，这里补上——漏补时 IR 静默不记这个 op，重放和记录端悄悄分叉。
*/

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'src')
const examples = join(root, 'examples')

// 文件属于 src 下哪一层：第一级目录名（utils）或文件名（agent / types ...）
// （! ：relative 结果至少一段，split 后 [0] 必存在）
const layer = (file: string) => relative(src, file).split(/[\\/]/)[0]!.replace(/\.ts$/, '')

// 递归列出目录下的全部 .ts
const list = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? list(path) : path.endsWith('.ts') ? [path] : []
}) : []

// 抽出一个文件的导入：静态导入 / 再出口（import ... from / export ... from / 裸导入 import './x.js'，单双引号都认）
// 加动态 import('./x.js')——和静态导入同规则进图，跨层 / 环 / examples 深链都查得到。
// 每条边 = [说明符原样, 解析后的目标绝对路径（.ts，仅相对导入有）, 是否仅类型]。
// 多行 import { ... } 也认（[^'"] 含换行）。相对说明符写 .js（NodeNext 约定），实际文件是 .ts：统一换成 .ts 再比，
// layer / 环检测才认得同一份键——export from 漏看会让 index.ts 这类再出口文件在图里凭空消失。
const IMPORT_RE = /^(?:import|export)\s+(type\s+)?(?:[^'"]*from\s+)?['"]([^'"]+)['"]/gm
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g          // 动态 import()：无类型修饰词，typeOnly 恒 false（运行时就是值导入）
const scan = (file: string) => {
    const text = readFileSync(file, 'utf8')
    const resolveTarget = (spec: string) => spec.startsWith('.') ? resolve(dirname(file), spec).replace(/\.js$/, '.ts') : undefined
    return [
        ...[...text.matchAll(IMPORT_RE)].map(match => ({ spec: match[2], to: resolveTarget(match[2]), typeOnly: Boolean(match[1]) })),
        ...[...text.matchAll(DYNAMIC_IMPORT_RE)].map(match => ({ spec: match[1], to: resolveTarget(match[1]), typeOnly: false })),
    ]
}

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
    // 规则 5：主体文件的类型导入只认 types.ts（types.ts 自己从主体转出口、utils 是叶子，都不受此限）
    if (typeOnly && to !== undefined && layer(from) !== 'types' && layer(from) !== 'utils' && to !== join(src, 'types.ts')) {
        problems.push(`主体文件的类型导入只认 types.ts：${relative(src, from)} → ${spec}`)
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

// 规则 4：examples 只从 '@kernel4632/agent-sdk' 进 SDK，相对导入不出 examples，裸包只认 agent-sdk / zod
if (existsSync(examples)) for (const file of list(examples)) {
    for (const { to, spec } of scan(file)) {
        if (to !== undefined) {
            if (to.startsWith(src)) problems.push(`examples 深链 src：${relative(root, file)} → ${to}`)
            else if (!to.startsWith(examples)) problems.push(`examples 相对导入出了 examples：${relative(root, file)} → ${to}`)
        } else if (!spec.startsWith('node:')) {
            const allowed = spec === '@kernel4632/agent-sdk' || spec === 'zod'
            if (!allowed) {
                problems.push(`examples 的裸导入只认 agent-sdk / zod：${relative(root, file)} → ${spec}`)
            }
        }
    }
}

// 规则 6：OP_DEFS 每个 op 在 store.ts 都有 trackOp 记录点（源码出现 op: '<键>' 字样）。
// 从 blueprint.ts 源码解析 OP_DEFS 的键（本脚本裸 node 跑，import blueprint 的 .js 说明符链要 ts-resolve
// 加载器，所以读源码不 import），逐键断言 store.ts 源码含对应字样——加 op 第④步漏补 trackOp 时这里直接红。
const opDefsBlock = readFileSync(join(src, 'blueprint.ts'), 'utf8').match(/const OP_DEFS = \{([\s\S]*?)\} as const/)
if (!opDefsBlock) {
    problems.push('blueprint.ts 找不到 OP_DEFS 定义块：规则 6 依赖它解析 op 全集')
} else {
    const storeSource = readFileSync(join(src, 'store.ts'), 'utf8')
    // 键和 { store: 之间允许任意空格 / 换行：{store:、多行对象（prettier 重排）都认，不再依赖对齐格式
    for (const [, op] of opDefsBlock[1].matchAll(/^\s+(\w+):\s*\{\s*store\s*:/gm)) {
        if (!storeSource.includes(`op: '${op}'`)) {
            problems.push(`op ${op} 在 store.ts 缺 trackOp 记录点（没有 op: '${op}'）：加 op 第④步漏了`)
        }
    }
}

// 打印导入表（值导入），方便对照；裸包 / node 内置按说明符原样显示
for (const [from, edges] of graph) {
    const values = edges.filter(edge => !edge.typeOnly).map(edge => edge.to !== undefined ? relative(src, edge.to) : edge.spec)
    console.log(`${relative(src, from).padEnd(28)} ${values.join(', ') || '—'}`)
}
if (problems.length) { console.error('\n' + problems.join('\n')); process.exit(1) }
console.log(`\n通过：src ${files.length} 个文件 + examples，没有 utils 越层、types.ts 值导入、值导入环、主体类型导入越权、examples 深链、op 漏 trackOp。`)
