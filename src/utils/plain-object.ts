/*
  普通对象判断：value 是非 null、非数组的对象。permissions.ts 判组选项形（['edit', {fileRegex}] 的第二个元素）
  和 agent.ts 挖工具输入里的资源串（stringsOf 下钻嵌套结构）共用，单一来源。
  调用示例：
    isPlainObject({ a: 1 })     // true
    isPlainObject([])           // false：数组不算
    isPlainObject('text')       // false：非对象不算
*/

/** 普通对象判断：非 null、typeof 'object'、非数组。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}