/*
  公共出口验收契约：从 src/index.ts 源码解析运行时导出名。
  单一来源是 src/index.ts 本身——加导出只动 src/index.ts（值）和 types.ts（类型），这份自动跟上，不用第三处登记。
  tests/index.test.ts（src 集合断言）和 scripts/build.ts（dist 自检精确集合）都 import 这份。
  调用示例：
    import { EXPECTED_EXPORTS } from './expected-exports.ts'
    assert.deepEqual(Object.keys(sdk).sort(), [...EXPECTED_EXPORTS].sort())
*/

import { readFileSync } from 'node:fs'                                   // 读 src/index.ts 源码
import { fileURLToPath } from 'node:url'                                 // import.meta.url → 文件路径（按本文件位置算，不靠 cwd）

// 从 index.ts 源码抠 export { ... } 里的名字：按逗号拆，取 as 前的原名（`x as y` 的导出名是模块外的 y——
// index.ts 当前没用 as，规则留着防将来用）。export type 是纯类型出口（运行时零导出），正则只认 export { 不认它。
function parseExports(source: string): string[] {
    const names: string[] = []
    for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
        for (const part of match[1].split(',')) {
            const name = part.trim().split(/\s+as\s+/)[0]
            if (name) names.push(name)                                    // 空串是尾逗号 / 换行拆出来的，跳过
        }
    }
    return names
}

/** 运行时导出集合（断言两边都 .sort() 后比，tests/index.test.ts 和 scripts/build.ts 都这么做；
 *  这里按 index.ts 的出现顺序给，不手排）。 */
export const EXPECTED_EXPORTS = parseExports(
    readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8'),
)
