/*
  普通对象判断：value 是对象字面量或 Object.create(null) 造的对象（原型是 Object.prototype 或 null）。
  Date / Map / Set / class 实例都不算——它们有自己的原型，数据藏在私有字段里，Object.entries 挖不出来
  （stripApiKey(new Date()) 若把它们当普通对象，Date 会被静默剥成 {}）。
  permissions.ts 判组选项形（['edit', {fileRegex}] 的第二个元素）、agent.ts 挖工具输入里的资源串
  （stringsOf 下钻嵌套结构）、api-key.ts（stripApiKey 只下钻普通对象）共用，单一来源。
  调用示例：
    isPlainObject({ a: 1 })              // true
    isPlainObject(Object.create(null))   // true：无原型对象也算
    isPlainObject([])                    // false：数组不算
    isPlainObject('text')                // false：非对象不算
    isPlainObject(new Date())            // false：Date 实例不算
*/

/** 普通对象判断：原型是 Object.prototype 或 null（对象字面量 / Object.create(null)）；Date / Map / class 实例是 false。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)                  // 取原型：Date / Map / class 实例在这分出真身
    return proto === Object.prototype || proto === null
}
