/*
 route：模型驱动委派的路由工具（opencode subagent / Claude Task / Roo new_task 都是这个形状）。
 普通对象：.use() 进 agent 或直接给 spawn；run 是模型选哪个 subagent，spawn 出独立根，
 child session 配置 + onEvent 流回父。
 调用示例：
   const route = routeTool({ coder: () => coderInstance, shell: () => shellInstance })
   agent('main').use(route)
   // 模型调 route({ agent: 'shell', task: 'run tests' }) → spawn(() => shell.run(task))，事件流回父
*/

import { z } from 'zod'
import { spawn } from '@kernel4632/agent-sdk'
import type { Agent } from '@kernel4632/agent-sdk'
import { tool } from './tool.js'

export function routeTool(subagents: Record<string, () => Agent>, opts: { onEvent?: (event: unknown) => void } = {}) {
    const names = Object.keys(subagents)
    // 空对象入口点名：z.enum([]) 在 zod v4 直接抛「至少一个值」，报错说的是 zod 枚举不是「你没给 subagents」。
    if (names.length === 0) throw new Error('routeTool：至少给一个 subagent')
    return tool('route', `委派任务给 subagent，可选：${names.join(', ')}`,
        z.object({ agent: z.enum(names as [string, ...string[]]), task: z.string() }),
        async ({ agent: name, task }) => {
            const child = subagents[name]()                          // z.enum 保证 name ∈ subagents 的键，不用防 undefined
            const handle = spawn(() => child.run(task), {
                session: { history: [], agentType: name },     // child session：fresh history，不传继承父
                onEvent: opts.onEvent,                          // 子 agent 的事件流回父
            })
            const answer = await handle.promise
            return { agent: name, text: answer.text }
        })
}
