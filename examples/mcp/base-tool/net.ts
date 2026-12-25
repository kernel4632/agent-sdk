/*
  net：fetch 工具——HTTP 请求，30 秒超时，响应体截断 50KB。
  导出名 http 避开全局 fetch（工具名仍叫 fetch）。
*/

import { z } from 'zod'
import { defineTool } from './define.js'

const MAX_BODY = 50_000

export const http = defineTool('fetch', 'HTTP 请求（GET/POST/PUT/DELETE），返回状态码 + 响应体（截断 50KB）',
    z.object({
        url: z.string(),
        method: z.enum(['GET', 'POST', 'PUT', 'DELETE']).optional(),
        body: z.string().optional(),
    }),
    async ({ url, method, body }) => {
        const res = await fetch(url, {
            method: method ?? 'GET',
            body,
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            signal: AbortSignal.timeout(30_000),
        })
        const text = await res.text()
        return { status: res.status, body: text.slice(0, MAX_BODY), truncated: text.length > MAX_BODY }
    })
