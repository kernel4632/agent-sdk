/*
  sentinel——哨兵对象 noUse：WeakMap 当键收不了 undefined（spec.use 没给时就是 undefined），用一个模块级对象当键。
  tools.ts 的 buildTools 缓存和 permissions.ts 的 effectiveCache 共用这一份：两处缓存是同一套键策略，
  各定义一份哨兵会悄悄分叉（一边换键策略另一边不跟，两个缓存行为不一致）。

  调用示例（tools.ts / permissions.ts 内部）：
    const useKey = spec.use ?? noUse
    const cached = cache.get(useKey)
*/

export const noUse = {}