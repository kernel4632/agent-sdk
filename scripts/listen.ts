/*
  本地假服务共用 listen：把 server.listen(0, '127.0.0.1') 包成 promise，回分到的端口号。
  scripts/build.ts（产物自检）、scripts/run-examples.ts（examples 全量真跑）、tests/helpers.ts（mockServer）共用这一份。

  为什么要包：listen 失败（Windows EACCES——保留端口段正好分到随机口；EADDRINUSE）只发 'error' 事件，
  resolve 回调永远不跑——不挂 error 处理的 promise 永不落定，进程静默挂死。

  调用示例：
    const server = createServer(handler)
    const port = await listen(server)        // listen(0) 成功落定；失败以原因 reject
*/

import type { AddressInfo, Server } from 'node:net'

/** 在 127.0.0.1 的随机端口 listen；成功回分到的端口号，失败（EACCES / EADDRINUSE）reject 带原因。 */
export async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve, reject) => {
        server.once('error', error => reject(new Error(`listen 失败：${error.message}`)))   // 失败带原因落定，不静默挂死
        server.listen(0, '127.0.0.1', resolve)
    })
    return (server.address() as AddressInfo).port        // listen(0) 成功后 address 必是 AddressInfo（带 port）
}
