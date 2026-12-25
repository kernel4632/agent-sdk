/*
  让 Node 直接跑本项目的 .ts：只剩 resolve 钩子。
  要求 Node >= 22.15（registerHooks 从这版起才有）；npm test 还要求 >= 22.18（type stripping 默认开启，
  node --test 才认 *.test.ts——22.15–22.17 会发现零个测试文件、静默全过）。
  这是开发侧加载器，吃 dist 的消费方不受影响（Node >= 20）。
  src / tests 按 NodeNext 习惯写 ./x.js 导入（实际文件是 x.ts），Node 不会自动改写，
  这里把指向不存在 .js 的导入改指同名 .ts。其余 TS 语法（as / satisfies / import type /
  显式 constructor 赋值的字段）本来就是 Node 自带剥离器（strip-only）认的，不用改写源码。
  用法（和 package.json 的 test 脚本 / AGENTS.md 一致）：
    npm test                                          // = node --test --import ./scripts/ts-resolve.mjs，node 自动发现 *.test.ts
    node --import ./scripts/ts-resolve.mjs scripts/run-examples.ts
*/

import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

registerHooks({
    resolve(specifier, context, next) {
        if (context.parentURL?.endsWith('.ts') && specifier.endsWith('.js')) {
            const candidate = new URL(specifier, context.parentURL)
            const typescript = candidate.href.slice(0, -3) + '.ts'
            if (existsSync(fileURLToPath(typescript))) return { url: typescript, shortCircuit: true }
        }
        return next(specifier, context)
    },
})
