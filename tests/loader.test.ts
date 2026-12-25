/*
  scripts/ts-resolve.mjs 加载器的测试：resolve 钩子把 ./x.js 导入改指同名 .ts
  （本文件的导入都经过它），Node 剥离后夹具的派生类真能实例化、字段真赋上值
  （赋值在 super() 之后：this 在 super 前不可用）。
  跑法：npm test（加载器由 --import 挂上）。
*/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Plain, Derived, DerivedNoSemi } from './derived-fixture.js'

test('基类字段：constructor 赋值生效（导入经 resolve 钩子改指 .ts）', () => {
    assert.equal(new Plain(3).n, 3)
})

test('派生类 + super 带分号：super 之后赋值，this 可用', () => {
    const d = new Derived('a1')
    assert.equal(d.id, 'a1')                          // constructor 里的 this.id = id 执行成功
    assert.equal(d.both(), 'a1:Derived')               // 字段赋值和 this.name = 'Derived' 都在
    assert.equal(d.message, 'd')                       // super(tag) 的默认参数也传对了
    assert.ok(d instanceof Error)                      // 继承链没断
})

test('派生类 + super 不带分号：字段和 message 并存', () => {
    const e = new DerivedNoSemi(404)
    assert.equal(e.code, 404)
    assert.equal(e.show(), '404/404')
})
