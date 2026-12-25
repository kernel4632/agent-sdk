/*
  跨主体共用错误：NonRetryable（别重试）/ Cancelled（被取消）/ AskTimeoutError（ask 超时没人答）。
  repeat 看到 NonRetryable 就停手不再试；spawn 的 cancel() 让 promise 以 Cancelled 收场；
  ask 超时且没给 default 时以 AskTimeoutError 拒绝。
  六个都从包入口导出（agent-sdk）：三个错误类 + isNonRetryable / isCancelled / isAskTimeout。
  三个判断函数一套形状，全走 instanceof。
  调用示例：
    throw new NonRetryable('rm blocked by org policy')        // permissions deny，重试也没用
    if (isCancelled(e)) return                                 // 任务被人取消，安静退出
*/

// --- 不可重试 ---

/** 重试无意义的错误：permissions deny、输入非法这类，再跑一遍还是这个结果。repeat 见到它就停止重试并原样抛出。 */
export class NonRetryable extends Error {
    constructor(message: string) {
        super(message)
        this.name = NonRetryable.name   // 子类实例要显式改回名字，否则 Error 栈里显示 'Error'
    }
}

// --- 被取消 ---

/** spawn 的 handle.cancel() 之后，子任务以这个错误收场。拿到它说明"不是失败，是有人叫停了"。 */
export class Cancelled extends Error {
    constructor(message = 'cancelled') {
        super(message)
        this.name = Cancelled.name
    }
}

// --- ask 超时 ---

/** ask 超时且没给 default：ask 的 promise 以它拒绝，flow 侧接住它决定兜底还是上抛。
 *  id 是超时的那次 ask（randomUUID），宿主拿它找回对应的卡片。 */
export class AskTimeoutError extends Error {
    readonly id: string
    constructor(id: string) {
        super(`ask ${id} timed out without default`)
        this.name = AskTimeoutError.name
        this.id = id
    }
}

// --- 判断 ---

/** 是不是不可重试错误。catch 里分不清时用它，别用 instanceof 满文件飞。 */
export function isNonRetryable(e: unknown): e is NonRetryable {
    return e instanceof NonRetryable
}

/** 是不是取消错误。repeat / flow body 里安静退出的判断依据。 */
export function isCancelled(e: unknown): e is Cancelled {
    return e instanceof Cancelled
}

/** 是不是 ask 超时。 */
export function isAskTimeout(e: unknown): e is AskTimeoutError {
    return e instanceof AskTimeoutError
}
