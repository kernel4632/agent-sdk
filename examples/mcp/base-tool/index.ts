/*
  base-tool：基础工具注册表——12 个基础工具（bash / date / read / write / edit / mkdir / rm / cp / ls / glob / grep / fetch）。
  server.ts 经 MCP（stdio JSON-RPC）把它们暴露出去；client.ts 起服务、转成 SDK 的 ToolDefinition[] 给 agent .use()。
  调用示例：
    import { baseTools } from './base-tool/index.js'
    for (const tool of baseTools) console.log(tool.name)
*/

import { bash, date } from './shell.js'
import { read, write, edit, mkdir, rm, cp, ls } from './file.js'
import { glob, grep } from './search.js'
import { http } from './net.js'

export type { BaseTool } from './define.js'

// 注册表即数组：加工具 = 在对应分类文件里 defineTool + 这里加一项
export const baseTools = [bash, date, read, write, edit, mkdir, rm, cp, ls, glob, grep, http]
