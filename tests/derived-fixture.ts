/*
  ts-resolve 加载器的测试夹具：派生类字段的三种真实形状（显式 constructor + super 后赋值，
  Node 剥离器原样认）。不是 *.test.ts，node --test 不会单独跑它。

  调用示例：
    import { Plain, Derived, DerivedNoSemi } from './derived-fixture.js'
    new Plain(3).n            // 基类字段 → 3
    new Derived('a1').both()  // 派生类 + super(...) 带分号 → 'a1:Derived'
*/

/** 基类：普通字段，函数体没有 super。 */
export class Plain {
    readonly n: number
    constructor(n: number) { this.n = n }
}

/** 派生类：super(...) 带分号，字段赋值在 super 之后（this 在 super 前不可用）。 */
export class Derived extends Error {
    readonly id: string
    constructor(id: string, tag = 'd') {
        super(tag);
        this.name = 'Derived';
        this.id = id;
    }
    both(): string {
        return `${this.id}:${this.name}`
    }
}

/** 派生类：super(...) 不带分号，后面直接字段赋值。 */
export class DerivedNoSemi extends Error {
    readonly code: number
    constructor(code: number) {
        super(String(code))
        this.code = code
    }
    show(): string {
        return `${this.code}/${this.message}`
    }
}
