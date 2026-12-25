/*
 checkpoint：edit 前 git commit（checkpoint 记录存 store.json），restore = git checkout 回那个 commit。
 Roo 的 checkpoint 形状。依赖 workdir 是 git 仓库；不在仓库里 git 直接报错，调用方自己决定跳不跳。
 调用示例：
   const cp = checkpoint('/repo')
   const mark = cp.save('before refactor')     // git add -A + commit，返回 { id, commit, message }
   ... edit 搞砸了 ...
   cp.restore(mark)                            // git checkout <commit> -- .
   cp.log()                                    // 所有 checkpoint 记录
*/

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { JsonStoreWithDefault } from '@kernel4632/agent-sdk'

export type Checkpoint = { id: string; commit: string; message: string }

export function checkpoint(workdir: string, marks?: JsonStoreWithDefault<Record<string, Checkpoint>>) {
    const git = (...args: string[]) => execFileSync('git', ['-C', workdir, ...args], { encoding: 'utf8' }).trim()
    // marks 不传 = 空表（可选本身就是空表的表达）：?? {} 只在 marks 缺席时生效，不是死防御。
    // 不传 marks 时 save 照常 commit 并返回 mark，但记录无处落、log() 恒为空——要留痕就传 store.json。
    const read = () => marks?.load() ?? {}
    return {
        // edit 前留退路：全量 commit（允许空提交，首次也有锚点）。
        // id 用 randomUUID：Date.now 同一毫秒连存两个 checkpoint 会撞 id，store 里互相覆盖。
        save(message: string): Checkpoint {
            git('add', '-A')
            git('commit', '-m', message, '--allow-empty', '--quiet')
            const mark = { id: `cp-${randomUUID()}`, commit: git('rev-parse', 'HEAD'), message }
            marks?.save({ ...read(), [mark.id]: mark })
            return mark
        },
        // 恢复：checkout 回那个 commit 的全部文件
        restore(mark: Checkpoint): void {
            git('checkout', mark.commit, '--', '.')
        },
        log(): Checkpoint[] {
            return Object.values(read())
        },
    }
}
