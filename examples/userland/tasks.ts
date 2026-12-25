/*
 tasks：TaskCreate / TaskGet / TaskList / TaskUpdate 四个普通工具 + TaskCreated / TaskCompleted 两个生命周期事件。
 Claude Code 的 tasks 形状：结构在 store.graph（typed 节点），事件经 notify 钩子由调用方走 agent.emit。
 调用示例：
   const tasks = taskTools((event, payload) => { void main.emit(event, payload) })
   agent('main').use(tasks.create, tasks.get, tasks.list, tasks.update)
   // 模型调 TaskCreate({ title: 'fix bug' }) → graph 里多一个 task 节点 + TaskCreated 事件
*/

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { store } from '@kernel4632/agent-sdk'
import { tool } from './tool.js'

export type TaskNotify = (event: 'TaskCreated' | 'TaskCompleted', payload: unknown) => void

export function taskTools(notify?: TaskNotify) {
    const board = store.graph('cc-tasks', {
        scope: 'task',
        nodes: {
            task: z.object({ id: z.string(), title: z.string(), status: z.enum(['open', 'done']), owner: z.string().optional() }),
        },
    })
    const create = tool('TaskCreate', '创建一个任务',
        z.object({ title: z.string(), owner: z.string().optional() }),
        ({ title, owner }) => {
            // id 用 randomUUID 的原因：若用自增编号（task-1、task-2），同进程调两次 taskTools() 编号都从 1 起，
            // board 是同名同 scope 的共享图，task-1 会静默覆盖对方的节点。
            const task = board.addNode('task', { id: `task-${randomUUID()}`, title, status: 'open', owner })
            notify?.('TaskCreated', task)
            return task
        })
    const get = tool('TaskGet', '读一个任务', z.object({ id: z.string() }),
        ({ id }) => board.readNode('task', id) ?? { error: `no task ${id}` })
    const list = tool('TaskList', '列出所有任务', z.object({}), () => board.query({ node: 'task' }))
    const update = tool('TaskUpdate', '更新任务状态',
        z.object({ id: z.string(), status: z.enum(['open', 'done']) }),
        ({ id, status }) => {
            const task = board.updateNode('task', id, { status })
            if (status === 'done') notify?.('TaskCompleted', task)
            return task
        })
    return { create, get, list, update, board }
}
