/*
  integer-at-least——整数边界校验：值必须是不小于 min 的整数（默认 ≥ 1），否则抛清晰错误。
  多处共用（spawn 的 n / limit、repeat 的 times、log search 的 topK / sample 的 n、examples 的入参检查）：
  这几个参数同形状（跑几根 / 并发上限 / 重试上限 / 取几条 / 迭代轮数），校验和报错模板只留这一份。
  从包根导出（src/index.ts），调用方和 examples 都 import { integerAtLeast } from '@kernel4632/agent-sdk'。

  调用示例：
    integerAtLeast(opts.times, 'repeat: times')             // 默认 min 1：2.5 / NaN / 0 / -1 / Infinity 都抛：
                                                            // Error('repeat: times 必须是 ≥ 1 的整数（收到 2.5）')
    integerAtLeast(opts.topK, `log x: search 的 topK`, 0)   // min 0：允许 0（topK 0 / sample(0) 诚实返回空）
*/

/** 边界校验：value 必须是不小于 min 的整数（默认 1），否则抛 `${label} 必须是 ≥ ${min} 的整数（收到 ${value}）`。
 *  label 带主体前缀（'spawn: n' / 'log x: search 的 topK'），报错直接点名错的参数。 */
export function integerAtLeast(value: number, label: string, min = 1): void {
    // 各形状为什么要拦：小数（2.5）实际跑整 2 轮但 IR 记 2.5，对不上；Infinity 进 IR 变 null；
    // NaN / 负数调用方拿不到任何信号。要几个给几个整数。
    if (!Number.isInteger(value) || value < min) throw new Error(`${label} 必须是 ≥ ${min} 的整数（收到 ${value}）`)
}
