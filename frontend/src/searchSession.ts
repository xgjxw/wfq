import type { BatchResult } from './domain';
import type { SortKey } from './resultFormat';

/**
 * 查价页会话状态（V3.2-1）
 *
 * 问题：切到别的页再回来，关键词、结果、折叠状态全丢，等于要重搜一遍。
 * 做法：模块级缓存 + sessionStorage 双写。sessionStorage 有 5MB 上限，
 * batch 太大时只留关键词与筛选条件，回来时提示「可以按原关键词再搜一次」。
 */

const KEY = 'wfq.search.session';
/** 超过这个体积就不落 sessionStorage（避免 QuotaExceeded 把保存整体搞挂） */
const MAX_BATCH_BYTES = 1_500_000;

export interface SearchSession {
  keyword: string;
  selected: string[];
  batch: BatchResult | null;
  sortKey: SortKey;
  pricedOnly: boolean;
  withImageOnly: boolean;
  lowOnly: boolean;
  topN: number;
  view: 'group' | 'flat' | 'source';
  /** 折叠起来的组 key */
  collapsed: string[];
  savedAt: number;
  /** batch 因太大没存时，这里为 true */
  batchDropped?: boolean;
}

let memory: SearchSession | null = null;

function safeParse(raw: string | null): SearchSession | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as SearchSession;
    if (!s || typeof s.keyword !== 'string') return null;
    return s;
  } catch {
    return null;
  }
}

/** 读会话：先看内存，再看 sessionStorage */
export function loadSearchSession(): SearchSession | null {
  if (memory) return memory;
  try {
    memory = safeParse(sessionStorage.getItem(KEY));
  } catch {
    memory = null;
  }
  return memory;
}

/** 写会话：内存总是写，sessionStorage 尽力而为 */
export function saveSearchSession(session: SearchSession): void {
  memory = session;
  try {
    const payload: SearchSession = { ...session, savedAt: Date.now() };
    const text = JSON.stringify(payload);
    if (text.length <= MAX_BATCH_BYTES) {
      sessionStorage.setItem(KEY, text);
      return;
    }
    // 太大：保留除 batch 以外的部分，并标记
    const slim: SearchSession = { ...payload, batch: null, batchDropped: true };
    sessionStorage.setItem(KEY, JSON.stringify(slim));
  } catch {
    // 配额或隐私模式失败都不影响使用，内存里的还在
  }
}

export function clearSearchSession(): void {
  memory = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* 忽略 */
  }
}
