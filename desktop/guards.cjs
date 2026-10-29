/**
 * 拦截类型（guard）的唯一真相（V3.1-1）
 *
 * 背景：引擎返回的是 `verification` / `needs-login` / `blank-page` …，
 * 而关注刷新那边曾经只认 `verify` / `blocked` / `login`，
 * **两边字符串从来没对上过**，于是"遇拦截就停"这条防线从上线起就没生效过。
 *
 * 现在把枚举和归类都收在这里，并有一条测试扫描 crawler_engine 里出现的所有 guard 字面量，
 * 谁再新增一个没人登记的 guard，测试立刻失败。
 */
'use strict';

const GUARD = {
  PASSED: 'passed',
  WINDOW: 'window',
  WINDOW_CLOSED: 'window-closed',
  LOGIN: 'needs-login',
  VERIFY: 'verification',
  VERIFY_SCRIPT: 'verification-in-script',
  KEYWORD: 'keyword-mismatch',
  HOME: 'redirected-home',
  PARSE: 'parse',
  EMPTY: 'empty',
  BLANK: 'blank-page',
  THROTTLED: 'throttled',
  QUOTA: 'quota',
  COOLDOWN: 'cooldown',
  EXCEPTION: 'exception',
};

/**
 * 必须「立刻停」的拦截：同平台的后续请求一律不再发。
 *
 * 为什么这几类要停：
 *   - 验证 / 登录：继续刷等于持续挑逗风控，可能把账号推到更严的处置
 *   - 空白页：1688 的静默限流形态，继续刷会升级成验证码
 *   - 配额 / 限流 / 冷却：平台已经在明确拒绝，继续没有意义
 */
const STOP_MAP = {
  [GUARD.VERIFY]: { reason: 'verify', text: '需要验证，刷新已暂停', action: '去验证' },
  [GUARD.VERIFY_SCRIPT]: { reason: 'verify', text: '需要验证，刷新已暂停', action: '去验证' },
  [GUARD.LOGIN]: { reason: 'login', text: '登录已失效，刷新已暂停', action: '去登录' },
  [GUARD.BLANK]: { reason: 'blank', text: '返回空白页（疑似静默限流），刷新已暂停', action: '打开视窗刷新一次' },
  [GUARD.QUOTA]: { reason: 'quota', text: '配额已用完，刷新已暂停', action: '查看配额' },
  [GUARD.THROTTLED]: { reason: 'quota', text: '被限流，刷新已暂停', action: '查看配额' },
  [GUARD.COOLDOWN]: { reason: 'cooldown', text: '平台冷却中，刷新已暂停', action: '稍后再试' },
};

/** 只影响这一次、但不必停整个平台的失败 */
const SOFT_MAP = {
  [GUARD.KEYWORD]: { reason: 'keyword', text: '打开的页面不含关键词' },
  [GUARD.HOME]: { reason: 'redirected', text: '被重定向到首页' },
  [GUARD.PARSE]: { reason: 'parse', text: '页面结构变了，提取结果无法解析' },
  [GUARD.EMPTY]: { reason: 'empty', text: '这个平台没提取到商品（可能是关键词太窄或页面结构变了）' },
  [GUARD.WINDOW]: { reason: 'window', text: '无法准备内置视窗' },
  [GUARD.WINDOW_CLOSED]: { reason: 'window', text: '内置视窗被关闭了' },
  [GUARD.EXCEPTION]: { reason: 'exception', text: '提取过程出错' },
};

const KNOWN = new Set(Object.values(GUARD));

/**
 * 归类一次失败结果。
 *
 * @param {{guard?:string, message?:string, error?:string}} result 引擎返回的失败结果
 *        **注意**：引擎写的是 `message`，不是 `error` —— 以前读错字段，永远拿不到原因
 * @returns {{stop:boolean, reason:string, text:string, action:string|null, guard:string|null, detail:string}}
 */
function classifyFailure(result) {
  const r = result || {};
  const guard = typeof r.guard === 'string' ? r.guard : null;
  const detail = String(r.message || r.error || '');

  if (guard && STOP_MAP[guard]) return { stop: true, ...STOP_MAP[guard], guard, detail };
  if (guard && SOFT_MAP[guard]) return { stop: false, ...SOFT_MAP[guard], action: null, guard, detail };

  // 引擎没给 guard（老版本或异常路径）时退回文本判断
  if (/验证|滑块|captcha|verify/i.test(detail)) return { stop: true, ...STOP_MAP[GUARD.VERIFY], guard, detail };
  if (/登录|login/i.test(detail)) return { stop: true, ...STOP_MAP[GUARD.LOGIN], guard, detail };
  if (/空白|限流|blank/i.test(detail)) return { stop: true, ...STOP_MAP[GUARD.BLANK], guard, detail };
  if (/配额|限频|quota|429|too many/i.test(detail)) return { stop: true, ...STOP_MAP[GUARD.QUOTA], guard, detail };

  return { stop: false, reason: 'error', text: detail || '本次拉取失败', action: null, guard, detail };
}

module.exports = { GUARD, STOP_MAP, SOFT_MAP, KNOWN, classifyFailure };
