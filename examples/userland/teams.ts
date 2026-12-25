/*
 teams：spawn N 个独立根组成团队，每个 teammate 干完活 emit 事件 + 直接进 idle 队列；
 isolation: 'worktree' 给独立 git worktree 的 session。Claude Code 的 teams / Task 工具形状。
 调用示例：
   const team = startTeam({ size: 3, member: seat => agent(`worker-${seat}`).model(model), task: 'refactor utils' })
   const results = await team.results          // N 个结果
   team.cancel()                               // 收工：取消所有根
*/

import { spawn, store } from 'agent-sdk'
import type { Agent } from 'agent-sdk'

export function startTeam(opts: { size: number; member: (seat: number) => Agent; task: string; isolation?: 'worktree' }) {
    const idle = store.queue('team-idle', { scope: 'task' })             // 谁闲下来了：队列是唯一通道
    let seat = 0
    const handles = spawn(opts.size, async child => {
        const mine = seat++ % opts.size                                  // 先拿号再自增：member 和 idle 记录用同一个号
        const agentId = `teammate-${mine}`
        const member = opts.member(mine)
        const answer = await member.run(opts.task)
        child.emit({ type: 'teammate-done', text: answer.text })         // 干完活报一声（流回父）
        await member.emit('TeammateIdle', { agentId })                   // 生命周期事件照发：宿主 / userland 想订阅随它
        idle.push(agentId)                                               // idle 队列唯一入口：emit 后直接 push，不经 when 桥
        return answer.text
    }, { limit: opts.size, session: { isolation: opts.isolation } })
    return {
        results: Promise.all(handles.map(h => h.promise)),
        idle,
        cancel: () => { for (const h of handles) h.cancel() },
    }
}