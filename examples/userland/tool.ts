/*
 tool：工具定义的小包装——(名字, 描述, zod parameters, run) 拼成 .use() 直接收的普通对象。
 为什么要包装：UseInput 是联合类型，TS 从对象字面量推不出泛型 P，run 参数会退化成 unknown；
 这里用显式泛型从 parameters 推 run 参数（写工具时照常有类型），出口转成默认形状喂给 .use()。
 调用示例：
   const echo = tool('echo', '回显收到的 x', z.object({ x: z.number() }), ({ x }) => ({ echoed: x }))
   agent('t').use(echo)
*/

import type { z } from 'zod'
import type { ToolDefinition } from '@kernel4632/agent-sdk'

export function tool<P extends z.ZodType>(
    name: string,
    description: string,
    parameters: P,
    run: (args: z.infer<P>) => unknown,
): ToolDefinition {
    return { name, description, parameters, run: run as ToolDefinition['run'] }
}
