/**
 * 跨页传递「找货源」的锚点
 *
 * 为什么不是只传一个查询词：从今日页点「找货源」时，用户要的是
 * 「给**这一件**零售商品找货源」，而不是「用这个词随便搜一下」。
 * 只传词的话锚点就丢了，查价页会退化成一次普通多平台搜索 ——
 * 用户看到一堆混合结果，既不知道在给哪件找货，也没有差价（2026-10-30 实测踩到）。
 *
 * 所以这里传的是 { query, anchor }，查价页据此进入「配对视图」。
 */
'use strict';

export interface SourceAnchor {
  platform: string;
  itemId: string;
  title: string;
  /** 零售侧的价比价（有到手价就用到手价，见 docs/09 口径：单独列，不混进标价） */
  price: number | null;
  mall?: string;
  image?: string;
  url?: string;
}

export interface PendingSource {
  query: string;
  anchor: SourceAnchor;
}

let pendingTerm: string | null = null;
let pendingSource: PendingSource | null = null;

export function setPendingQuery(query: string): void {
  pendingTerm = String(query || '').trim() || null;
}

/** 取走并清空（一次只消费一次，避免来回切页面反复覆盖用户输入） */
export function takePendingQuery(): string | null {
  const q = pendingTerm;
  pendingTerm = null;
  return q;
}

/** 带锚点的「找货源」：查价页会进配对视图，并自动搜一次 1688 */
export function setPendingSource(next: PendingSource): void {
  if (!next || !next.query) return;
  pendingSource = next;
}

export function takePendingSource(): PendingSource | null {
  const s = pendingSource;
  pendingSource = null;
  return s;
}
