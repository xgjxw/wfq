/** 纯 Node 自检：node guards.test.cjs */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { GUARD, KNOWN, STOP_MAP, SOFT_MAP, classifyFailure } = require('./guards.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

ok('每一种拦截都有归类（不会漏）', () => {
  for (const g of Object.values(GUARD)) {
    const inStop = Boolean(STOP_MAP[g]);
    const inSoft = Boolean(SOFT_MAP[g]);
    const isPassed = g === GUARD.PASSED;
    assert.ok(inStop || inSoft || isPassed, `guard ${g} 没有登记归类`);
    assert.ok(!(inStop && inSoft), `guard ${g} 同时出现在停止表和软失败表`);
  }
});

ok('验证 / 登录 / 空白页 / 配额 必须停', () => {
  for (const g of [GUARD.VERIFY, GUARD.VERIFY_SCRIPT, GUARD.LOGIN, GUARD.BLANK, GUARD.QUOTA, GUARD.THROTTLED, GUARD.COOLDOWN]) {
    const r = classifyFailure({ guard: g, message: 'x' });
    assert.strictEqual(r.stop, true, `${g} 应该停`);
    assert.ok(r.text && r.action, `${g} 要给文案和动作`);
  }
});

ok('关键词不符 / 首页重定向 / 解析失败 / 窗口问题 不停', () => {
  for (const g of [GUARD.KEYWORD, GUARD.HOME, GUARD.PARSE, GUARD.WINDOW, GUARD.WINDOW_CLOSED, GUARD.EXCEPTION]) {
    assert.strictEqual(classifyFailure({ guard: g, message: 'x' }).stop, false, `${g} 不该停`);
  }
});

ok('读的是 message 字段（引擎写的就是 message）', () => {
  const r = classifyFailure({ guard: GUARD.EXCEPTION, message: '提取过程出错：boom' });
  assert.ok(r.detail.includes('boom'));
  // 老的 error 字段也要兼容
  assert.ok(classifyFailure({ guard: GUARD.EXCEPTION, error: 'from error field' }).detail.includes('error field'));
});

ok('没有 guard 时按文案兜底', () => {
  assert.strictEqual(classifyFailure({ message: '触发人机验证' }).stop, true);
  assert.strictEqual(classifyFailure({ message: '搜索需要登录' }).stop, true);
  assert.strictEqual(classifyFailure({ message: '页面几乎空白' }).stop, true);
  assert.strictEqual(classifyFailure({ message: '429 too many requests' }).stop, true);
  assert.strictEqual(classifyFailure({ message: '奇怪的问题' }).stop, false);
});

ok('引擎源码里出现的每个 guard 字面量都必须登记过（防再错位）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'crawler_engine.cjs'), 'utf8');
  const found = new Set();
  // fail(msg, 'guard') 与 { guard: 'xxx' } 两种写法
  for (const m of src.matchAll(/fail\(\s*`?[\s\S]{0,400}?,\s*'([a-z-]+)'/g)) found.add(m[1]);
  for (const m of src.matchAll(/guard:\s*'([a-z-]+)'/g)) found.add(m[1]);
  const unknown = [...found].filter((g) => !KNOWN.has(g));
  assert.deepStrictEqual(unknown, [], `引擎返回了未登记的 guard：${unknown.join(', ')}`);
});

console.log(`\n拦截归类用例通过（${pass} 项）`);
