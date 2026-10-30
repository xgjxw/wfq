/**
 * 跨页预填查询词
 *
 * 今日页的「热门商品」和「热点词」点一下 → 跳到查价页并把查询词填好。
 * 为什么不起个全局状态库：只有这一处跨页传值，一个小模块比 Provider 轻。
 * 也刻意**不自动发起搜索** —— 一次搜索要花配额，填好词让人自己按（见 docs/38）。
 */
'use strict';

let pending: string | null = null;

export function setPendingQuery(query: string): void {
  pending = String(query || '').trim() || null;
}

/** 取走并清空（一次只消费一次，避免来回切页面反复覆盖用户输入） */
export function takePendingQuery(): string | null {
  const q = pending;
  pending = null;
  return q;
}
