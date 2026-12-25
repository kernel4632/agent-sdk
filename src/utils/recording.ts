/*
 蓝图记录注册表：flow.ts 启动时把记录实现装进来，组合子（store / when / spawn / repeat / ask）从这里拿
 recordNode / forkRecording / recordAgent / isRecording / withoutRecording。不在记录中（flow body 外）时 recordNode 给 undefined，自动空操作。

 为什么组合子不直接从 flow.ts 导入：flow.ts 导入 blueprint / store / agent，store 又要用记录——
 直接互导会成 flow ↔ store 环，入口加载顺序一变（比如先拉 store.js）绑定就可能没初始化，ReferenceError。
 本文件是叶子：只持有一个"当前装着的实现"，flow.ts 装、组合子读，谁也不导入对方，任意入口顺序都安全。

 调用示例（组合子一侧）：
   import { recordNode } from './utils/recording.js'
   const id = recordNode({ kind: 'op', store: storeNodeId, op: 'save', value })   // flow 外给 undefined
*/

import type { Agent, NodeInput } from '../types.js'

/** 记录实现的形状：flow.ts 按它装一个 ALS 记录会话（一次 run 一份，收集节点和边）。 */
export interface Recorder {
    /** 登记一个节点，返回节点 id；没装实现或不在记录中返回 undefined。 */
    recordNode(node: NodeInput): string | undefined
    /** 把 task 挂到 parentId 节点下跑（spawn 子根 / repeat 每轮）；没装实现直接跑 task。 */
    forkRecording(parentId: string, task: () => unknown): unknown
    /** 把一个 agent 实例登记成 agent 节点（多次登记共用同一节点）；不在记录中返回 undefined。 */
    recordAgent(instance: Agent): string | undefined
    /** Agent.run 的本体记录：agent 节点 + run 节点 + ref 边。不在记录中空操作；hasInput = 调用方是否显式传了参。 */
    recordRun(instance: Agent, input: unknown, hasInput: boolean): void
    /** 当前是否处在记录会话（flow body）里：when 的 RegExp matcher 按它决定抛不抛（进不了 IR 的形状）。 */
    isRecording(): boolean
    /** 在记录会话之外跑 task：里面的 recordNode / recordAgent / recordRun 全空操作。
     *  blueprint 重放嵌在外层 flow body 里时用：重放节点不双记进外层 IR。 */
    withoutRecording<T>(task: () => T): T
}

let installed: Recorder | undefined   // 当前装着的实现；flow.ts 顶层装一次

/** flow.ts 启动时调用一次，装记录实现。 */
export function installRecorder(recorder: Recorder): void {
    installed = recorder
}

/** 登记一个节点；flow 外（没装实现或不在记录会话中）给 undefined。 */
export function recordNode(node: NodeInput): string | undefined {
    return installed?.recordNode(node)
}

/** 把 task 挂到 parentId 节点下跑；flow 外直接跑 task。 */
export function forkRecording(parentId: string, task: () => unknown): unknown {
    return installed ? installed.forkRecording(parentId, task) : task()
}

/** 把一个 agent 实例登记成 agent 节点（多次登记共用）；flow 外空操作。when 的 agent 引用靠它：
 *  instance 从没跑过时 run 包装不会记 agent 节点，重放的 when 订阅就按名字找不到实例。 */
export function recordAgent(instance: Agent): string | undefined {
    return installed?.recordAgent(instance)
}

/** Agent.run 的本体记录（agent.ts 的 run 里直接调）；flow 外空操作。 */
export function recordRun(instance: Agent, input: unknown, hasInput: boolean): void {
    installed?.recordRun(instance, input, hasInput)
}

/** 是否处在记录会话（flow body）里：flow 外给 false。 */
export function isRecording(): boolean {
    return installed?.isRecording() ?? false
}

/** 在记录会话之外跑 task（blueprint 重放嵌在外层 flow 里时用）；flow 外直接跑。 */
export function withoutRecording<T>(task: () => T): T {
    return installed ? installed.withoutRecording(task) : task()
}
