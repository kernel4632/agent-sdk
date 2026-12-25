/*
 公共出口验收契约：src/index.ts 运行时导出集合，唯一登记处。
 tests/index.test.ts（src + 根入口集合断言）和 scripts/build.ts（dist 自检精确集合）都 import 这份，
 不再两头手抄——加导出只改这里 + src/index.ts，验收自动跟上。
 调用示例：
   import { EXPECTED_EXPORTS } from './expected-exports.ts'
   assert.deepEqual(Object.keys(sdk).sort(), EXPECTED_EXPORTS)
*/

/** 运行时导出集合，排序（断言两边都 .sort() 后比，字典序：大写在前）。 */
export const EXPECTED_EXPORTS = [
    'ASK_DECISIONS', 'ASK_EVENTS', 'Agent', 'AskTimeoutError', 'Cancelled', 'DEFAULT_SCOPE', 'IR_VERSION', 'LIFECYCLE_EVENTS',
    'MODEL_PROTOCOLS', 'NonRetryable', 'PERMISSION_EFFECTS', 'PERMISSION_MODES', 'PERMISSION_ORDERS', 'RECALL_MODES', 'SCOPES',
    'agent', 'ask', 'blueprint', 'flow', 'isAskTimeout', 'isCancelled', 'isNonRetryable',
    'qualify', 'repeat', 'spawn', 'store', 'useBackend', 'when',
]
