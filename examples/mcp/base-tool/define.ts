/*
  define：base-tool 工具定义助手——(名字, 描述, zod parameters, 类型化 run) 产出 BaseTool。
  server.ts 在 tools/list 时把 zod 转 JSON Schema 上线，tools/call 时用 zod 校验（模型给的参数是外部输入，边界查一次）。
  调用示例：
    const ping = defineTool('ping', '回声', z.object({ text: z.string() }), ({ text }) => ({ echoed: text }))
*/

import type { z } from 'zod'

export interface BaseTool {
    name: string
    description: string
    parameters: z.ZodType
    run(args: unknown): unknown
}

export function defineTool<P extends z.ZodType>(
    name: string,
    description: string,
    parameters: P,
    run: (args: z.infer<P>) => unknown,
): BaseTool {
    return { name, description, parameters, run: run as (args: unknown) => unknown }
}
