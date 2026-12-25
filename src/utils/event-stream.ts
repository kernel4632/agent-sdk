/*
 事件流：队列 + 异步迭代器，Handle.events 就是它（spawn / when 都用它）。
 单消费者：一个 iterable 只能被一处 for await，第二处消费到的是空流。
 调用示例：
   const stream = eventStream<string>()
   stream.push('a')                                  // 推入一条；有人在等就立刻叫醒
   stream.close()                                     // 关闭：把队列排空后再结束迭代
   for await (const item of stream.iterable) console.log(item)   // 'a'，然后结束
*/

export function eventStream<T>() {
    const queue: T[] = []                                   // 已推入、还没被消费的事件
    let notify: (() => void) | undefined                   // 有新事件时叫醒在等待的迭代器
    let closed = false                                     // 流是否已关闭（关闭后把队列排空再结束）

    const push = (item: T) => {
        queue.push(item)
        notify?.()                                           // 迭代器在等就叫醒它
        notify = undefined
    }
    const close = () => {
        closed = true
        notify?.()                                           // 叫醒在等的迭代器，让它看到 closed 退出
    }

    const iterable: AsyncIterable<T> = {
        async *[Symbol.asyncIterator]() {
            while (!closed || queue.length > 0) {              // closed 后先把队列排空再结束
                if (queue.length === 0) await new Promise<void>(resolve => { notify = resolve })
                if (queue.length > 0) yield queue.shift()!
            }
        },
    }
    return { push, close, iterable }
}