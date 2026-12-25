/*
 事件流：队列 + 异步迭代器，Handle.events 就是它（spawn / when 都用它）。
 多消费者：每个在等待的迭代器各占一个唤醒槽（notifiers 数组），push / close 把等待者逐个叫醒；
 队列里的事件谁先 shift 到谁算（各消费者各拿各的），不会重复。
 调用示例：
   const stream = eventStream<string>()
   stream.push('a')                                  // 推入一条；叫醒所有在等待的迭代器
   stream.close()                                     // 关闭：把队列排空后再结束迭代；关闭后的 push 丢弃
   for await (const item of stream.iterable) console.log(item)   // 'a'，然后结束
*/

/** 建一条事件流：push 推入事件（叫醒所有等待者）、close 关闭（排空队列后结束迭代）、
 *  iterable 给 for await 消费（可多处同时消费：每个等待者一个唤醒槽，push / close 逐个叫醒；
 *  排队的事件谁先 shift 到谁算）。 */
export function eventStream<T>() {
    const queue: T[] = []                                   // 已推入、还没被消费的事件
    const notifiers: Array<() => void> = []                 // 等待中迭代器的唤醒槽：一人一个，push / close 逐个叫醒
    let closed = false                                      // 流是否已关闭（关闭后把队列排空再结束）

    const wake = () => {
        for (const notify of notifiers.splice(0)) notify()  // 取空全部槽再逐个叫醒；被叫醒的自己回头重查队列
    }
    const push = (item: T) => {
        if (closed) return                                      // 关闭后的 push 丢弃：迭代器排空后就结束了，再排队无人消费会无界涨
        queue.push(item)
        wake()                                                  // 叫醒所有在等待的迭代器
    }
    const close = () => {
        closed = true
        wake()                                                  // 叫醒在等的迭代器，让它们看到 closed 退出
    }

    const iterable: AsyncIterable<T> = {
        async *[Symbol.asyncIterator]() {
            while (!closed || queue.length > 0) {              // 关了且排空了才结束
                if (queue.length === 0) await new Promise<void>(resolve => notifiers.push(resolve))   // 队列空：登记自己的唤醒槽挂起等 push/close
                if (queue.length > 0) yield queue.shift()!      // 有事件：shift 一条交给消费者（if 担保非空：! 就是那条边界）
            }
        },
    }
    return { push, close, iterable }
}
