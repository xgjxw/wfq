import { useMemo, useState, type CSSProperties } from 'react';
import { Check, ChevronDown, ChevronRight, ImageOff, Link2, Star, ThumbsDown, X } from 'lucide-react';
import type { CompareCandidate, CompareCandidates } from './domain';
import { platforms as platformMeta, platformKind } from './domain';

/**
 * 人工同款核对台（比价的必经步骤）
 *
 * 规则由人来定，不由平台角色推定：
 *  - **货源**：右键（或点 ⭐）把任意一条候选标成货源。可以是 1688，也可以是
 *    淘宝/京东，甚至是另一个 1688 offer —— 1688 内部同样会撞同款。
 *  - **对比项**：除货源自身外，其余全部候选默认都是对比项候选，
 *    点 ✓ 把它挂到当前货源名下。
 *
 * 不做识图：图是给人看的，判断由人下。确认结果持久化，下次同 SKU 自动命中。
 */

export interface MatchPair {
  sourcePlatform: string;
  sourceItemId: string;
  targetPlatform: string;
  targetItemId: string;
  status: 'confirmed' | 'rejected';
  title?: string;
  targetTitle?: string;
}

const THUMB = 68;

/** 缩略图：双击打开商品链接（在客户端内置视窗里开，走同一份登录态） */
function Thumb({ src, alt, onOpen }: { src?: string | null; alt: string; onOpen?: () => void }) {
  const [failed, setFailed] = useState(false);
  const box: CSSProperties = { width: THUMB, height: THUMB, borderRadius: 9, flexShrink: 0 };
  const openProps = onOpen
    ? {
        onDoubleClick: (e: React.MouseEvent) => { e.stopPropagation(); onOpen(); },
        title: '双击打开商品链接',
        style: { cursor: 'pointer' as const },
      }
    : {};
  if (!src || failed) {
    return (
      <div {...openProps} style={{ ...box, ...(openProps.style || {}), background: '#f4f4f7', display: 'grid', placeItems: 'center' }}>
        <ImageOff size={18} color="#c0c1cd" />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      {...openProps}
      style={{ ...box, ...(openProps.style || {}), objectFit: 'cover', background: '#fff', border: '1px solid #eee' }}
    />
  );
}

const CLAMP_ONE: CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 1,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

const keyOf = (c: { platform: string; itemId: string }) => `${c.platform}:${c.itemId}`;

/** 两个 dHash 的相似度（0~1）：逐位汉明距离 */
function hashSimilarity(h1: string, h2: string): number {
  if (!h1 || !h2 || h1.length !== h2.length) return 0;
  let diff = 0;
  for (let i = 0; i < h1.length; i++) {
    let x = parseInt(h1[i], 16) ^ parseInt(h2[i], 16);
    while (x) { diff += x & 1; x >>= 1; }
  }
  return 1 - diff / (h1.length * 4);
}

function priceOf(c: CompareCandidate) {
  const lo = c.priceLow ?? c.price ?? null;
  const hi = c.priceHigh ?? c.price ?? null;
  if (lo == null) return '价格未知';
  if (hi != null && lo !== hi) return `¥${lo}~${hi}`;
  return `¥${lo}`;
}

export function MatchBoard({
  candidates,
  markedSources,
  existing,
  onMarkSource,
  onUnmarkSource,
  onSave,
  onClose,
  onOpenUrl,
}: {
  candidates: CompareCandidates;
  markedSources: Array<{ platform: string; itemId: string; title: string }>;
  existing: Record<string, { confirmed: string[]; rejected: string[] }>;
  onMarkSource: (c: CompareCandidate) => void;
  onUnmarkSource: (c: { platform: string; itemId: string }) => void;
  onSave: (pairs: MatchPair[]) => void;
  onClose: () => void;
  /** 双击缩略图：在客户端内置视窗打开商品页 */
  onOpenUrl: (platform: string, url: string) => void;
}) {
  const [picked, setPicked] = useState<Record<string, Set<string>>>(() => {
    const init: Record<string, Set<string>> = {};
    for (const [k, v] of Object.entries(existing)) init[k] = new Set(v.confirmed);
    return init;
  });
  const [rejected, setRejected] = useState<Record<string, Set<string>>>(() => {
    const init: Record<string, Set<string>> = {};
    for (const [k, v] of Object.entries(existing)) init[k] = new Set(v.rejected);
    return init;
  });
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  // 全部候选按价格升序（找便宜货是主线）
  const all = useMemo(() => {
    const map = new Map<string, CompareCandidate>();
    for (const c of candidates.sources) map.set(keyOf(c), c);
    for (const c of [...candidates.sources, ...candidates.retails]) map.set(keyOf(c), { ...map.get(keyOf(c)), ...c });
    return [...map.values()].sort(
      (a, b) => (a.priceLow ?? a.price ?? Infinity) - (b.priceLow ?? b.price ?? Infinity)
    );
  }, [candidates]);

  const sourceKeys = useMemo(() => new Set(markedSources.map(keyOf)), [markedSources]);
  const active = markedSources.find((s) => keyOf(s) === activeKey) || markedSources[0] || null;
  const activeK = active ? keyOf(active) : null;

  // 排序/筛选：默认价格升序；可切到「图相似」优先（人工核验主要靠看，图先对齐更省眼）
  const [sortBy, setSortBy] = useState<'price' | 'image'>('price');
  const [onlySimilar, setOnlySimilar] = useState(false);

  /** 与当前货源的图片相似度（0~1）。同一 imageId 直接视为 1。 */
  const simOf = (c: CompareCandidate): number => {
    const src = all.find((x) => keyOf(x) === activeK);
    if (!src || !c) return 0;
    if (src.imageId && c.imageId && src.imageId === c.imageId) return 1;
    if (!src.imageHash || !c.imageHash) return 0;
    return hashSimilarity(src.imageHash, c.imageHash);
  };

  const targetsShown = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    let list = all.filter((c) => {
      if (activeK && keyOf(c) === activeK) return false;
      if (!kw) return true;
      return c.title.toLowerCase().includes(kw);
    });
    if (onlySimilar && activeK) {
      list = list.filter((c) => simOf(c) >= 0.7);
    }
    return list;
  }, [all, filter, activeK, onlySimilar, sortBy]);

  /** 高于阈值且未被人工否决的建议项 */
  const suggestions = useMemo(() => {
    if (!activeK) return [] as CompareCandidate[];
    return targetsShown.filter((c) => simOf(c) >= 0.7 && !rejected[activeK]?.has(keyOf(c)));
  }, [targetsShown, activeK, picked, rejected, sortBy]);

  // 参考源（聚合站 / 批发站）默认收起：它们不卖货，混在零售渠道里会误导
  const [showRefs, setShowRefs] = useState(false);

  // 按平台分组：平台内部按价格升序，平台之间按各自最低价升序（便宜的排前面）
  const grouped = useMemo(() => {
    const m = new Map<string, CompareCandidate[]>();
    for (const t of targetsShown) {
      if (!m.has(t.platform)) m.set(t.platform, []);
      m.get(t.platform)!.push(t);
    }
    return [...m.entries()]
      .map(([platform, list]) => {
        const sorted = [...list].sort((a, b) => {
          if (sortBy === 'image') {
            const d = simOf(b) - simOf(a);
            if (Math.abs(d) > 0.02) return d;
          }
          return (a.priceLow ?? a.price ?? Infinity) - (b.priceLow ?? b.price ?? Infinity);
        });
        const prices = sorted.map((x) => x.priceLow ?? x.price ?? Infinity).filter((x) => Number.isFinite(x));
        const kind = platformKind(platform);
        return { platform, list: sorted, minPrice: prices.length ? Math.min(...prices) : Infinity, kind };
      })
      .sort((a, b) => {
        // 零售渠道永远排前面；参考源内部再按价格
        const rank = (k: string) => (k === 'retail' ? 0 : 1);
        if (rank(a.kind) !== rank(b.kind)) return rank(a.kind) - rank(b.kind);
        if (sortBy === 'image') {
          const sa = Math.max(0, ...a.list.map(simOf));
          const sb = Math.max(0, ...b.list.map(simOf));
          if (Math.abs(sa - sb) > 0.02) return sb - sa;
        }
        return a.minPrice - b.minPrice;
      })
      .filter((g) => showRefs || g.kind === 'retail');
  }, [targetsShown, showRefs]);

  const hiddenRefCount = useMemo(
    () => all.filter((c) => platformKind(c.platform) !== 'retail' && (activeK ? keyOf(c) !== activeK : true)).length,
    [all, activeK]
  );
  const refGroupCount = useMemo(() => {
    const set = new Set(all.filter((c) => platformKind(c.platform) !== 'retail').map((c) => c.platform));
    return set.size;
  }, [all]);

  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggleGroup = (platform: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(platform)) next.delete(platform);
      else next.add(platform);
      return next;
    });
  const allCollapsed = grouped.length > 0 && grouped.every((g) => collapsed.has(g.platform));

  const totalPicked = Object.values(picked).reduce((n, s) => n + s.size, 0);

  const togglePick = (rk: string) => {
    if (!activeK) return;
    setPicked((prev) => {
      const cur = new Set(prev[activeK] || []);
      if (cur.has(rk)) cur.delete(rk);
      else cur.add(rk);
      return { ...prev, [activeK]: cur };
    });
    setRejected((prev) => {
      const cur = new Set(prev[activeK] || []);
      cur.delete(rk);
      return { ...prev, [activeK]: cur };
    });
  };

  const toggleReject = (rk: string) => {
    if (!activeK) return;
    setRejected((prev) => {
      const cur = new Set(prev[activeK] || []);
      if (cur.has(rk)) cur.delete(rk);
      else cur.add(rk);
      return { ...prev, [activeK]: cur };
    });
    setPicked((prev) => {
      const cur = new Set(prev[activeK] || []);
      cur.delete(rk);
      return { ...prev, [activeK]: cur };
    });
  };

  const save = () => {
    const pairs: MatchPair[] = [];
    for (const s of markedSources) {
      const sk = keyOf(s);
      const push = (rk: string, status: 'confirmed' | 'rejected') => {
        const [tp, ti] = rk.split(':');
        const target = all.find((c) => c.platform === tp && c.itemId === ti);
        pairs.push({
          sourcePlatform: s.platform,
          sourceItemId: s.itemId,
          targetPlatform: tp,
          targetItemId: ti,
          status,
          title: s.title,
          targetTitle: target?.title,
        });
      };
      for (const rk of picked[sk] || []) push(rk, 'confirmed');
      for (const rk of rejected[sk] || []) push(rk, 'rejected');
    }
    onSave(pairs);
  };

  const btn: CSSProperties = {
    width: 32, height: 32, borderRadius: 9, display: 'grid', placeItems: 'center', flexShrink: 0,
  };

  return (
    <div className="card" style={{ padding: 0, marginBottom: 16, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', borderBottom: '1px solid #f2f3f5', flexWrap: 'wrap' }}>
        <Link2 size={16} color="#7d6bf5" />
        <strong style={{ fontSize: 14 }}>第 2 步 · 人工核对</strong>
        <span style={{ fontSize: 11.5, color: '#9a9bab' }}>
          右键任意商品「标为货源」→ 在右边勾选它的同款对比项。没核对过的不参与比价。
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: '#7d6bf5' }}>
            货源 {markedSources.length} · 已勾 {totalPicked} 对
          </span>
          <button className="button primary small" onClick={save} disabled={!markedSources.length}>
            <Check size={13} /> 保存
          </button>
          <button className="button ghost small" onClick={onClose}><X size={14} /></button>
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(250px, 0.85fr) minmax(380px, 1.6fr)' }}>
        {/* 左：已标货源 */}
        <div style={{ borderRight: '1px solid #f2f3f5', maxHeight: 540, overflowY: 'auto' }}>
          <div style={{ padding: '8px 12px', fontSize: 11, color: '#9a9bab', background: '#fbfbfd', position: 'sticky', top: 0 }}>
            货源（你标记的）· {markedSources.length} 个
          </div>

          {!markedSources.length && (
            <div style={{ padding: '18px 14px', fontSize: 12, color: '#9a9bab', lineHeight: 1.8 }}>
              还没有货源。在右侧任意商品上**右键**，或点行尾的 ⭐，把它标成货源。
            </div>
          )}

          {markedSources.map((s) => {
            const sk = keyOf(s);
            const item = all.find((c) => keyOf(c) === sk);
            const on = activeK === sk;
            const n = (picked[sk]?.size || 0) + (rejected[sk]?.size || 0);
            return (
              <div
                key={sk}
                onClick={() => setActiveKey(sk)}
                style={{
                  display: 'flex', gap: 10, padding: '9px 12px', cursor: 'pointer',
                  borderTop: '1px solid #f7f7fa', background: on ? '#f6f3ff' : '#fff', alignItems: 'center',
                }}
              >
                <Thumb
                  src={item?.image}
                  alt={s.title}
                  onOpen={item?.url ? () => onOpenUrl(s.platform, item.url as string) : undefined}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div title={s.title} style={{ ...CLAMP_ONE, fontSize: 12.5, color: '#16213e', lineHeight: 1.45 }}>
                    {s.title}
                  </div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginTop: 3 }}>
                    {item ? priceOf(item) : '价格未知'}
                    <span style={{ fontSize: 10.5, color: '#9a9bab', fontWeight: 400, marginLeft: 6 }}>
                      {platformMeta[s.platform]?.label || s.platform}
                    </span>
                  </div>
                </div>
                {n > 0 && (
                  <span style={{ fontSize: 10.5, color: '#127a45', background: '#eafaf1', borderRadius: 6, padding: '1px 5px' }}>
                    已勾 {n}
                  </span>
                )}
                <button
                  title="取消货源标记"
                  onClick={(e) => { e.stopPropagation(); onUnmarkSource(s); }}
                  style={{ ...btn, width: 24, height: 24, border: '1px solid #e6e7ee', background: '#fff', color: '#9a9bab' }}
                >
                  <X size={12} />
                </button>
                <ChevronRight size={14} color="#c8c9d4" />
              </div>
            );
          })}
        </div>

        {/* 右：全部候选（除货源自身），可勾为对比项 */}
        <div style={{ maxHeight: 540, overflowY: 'auto' }}>
          <div style={{ padding: '8px 12px', background: '#fbfbfd', position: 'sticky', top: 0, display: 'flex', gap: 8, alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: '#9a9bab' }}>
              对比项候选 · {targetsShown.length} 个
              {active ? `（勾给「${active.title.slice(0, 12)}…」）` : '（先标一个货源）'}
            </span>
            <span style={{ display: 'inline-flex', gap: 4, background: '#f2f2f7', borderRadius: 7, padding: 2 }}>
              {([['price', '价格'], ['image', '图相似']] as const).map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setSortBy(k)}
                  style={{
                    padding: '2px 8px', borderRadius: 6, border: 0, fontSize: 11,
                    background: sortBy === k ? '#fff' : 'transparent',
                    color: sortBy === k ? '#5a4bd6' : '#8a8b9c',
                    fontWeight: sortBy === k ? 600 : 400,
                  }}
                >
                  {label}
                </button>
              ))}
            </span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#6b6c80', whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={onlySimilar} onChange={(e) => setOnlySimilar(e.target.checked)} />
              只看相似
            </label>
            {activeK && suggestions.length > 0 && (
              <button
                className="button tinted small"
                style={{ fontSize: 11, whiteSpace: 'nowrap' }}
                title="把图片相似度 ≥70% 的候选一次性勾上（仍可逐条取消）"
                onClick={() => {
                  setPicked((prev) => {
                    const cur = new Set(prev[activeK] || []);
                    for (const c of suggestions) cur.add(keyOf(c));
                    return { ...prev, [activeK]: cur };
                  });
                }}
              >
                采用建议 {suggestions.length}
              </button>
            )}
            {refGroupCount > 0 && (
              <button
                className="button ghost small"
                style={{ fontSize: 11, color: showRefs ? '#8a5a00' : '#7d6bf5', whiteSpace: 'nowrap' }}
                title="1688 是批发价、慢慢买/购物党是第三方比价站 —— 都不算你的销售渠道"
                onClick={() => setShowRefs((v) => !v)}
              >
                {showRefs ? '隐藏参考源' : `显示参考源（${refGroupCount} 个站 · ${hiddenRefCount} 条）`}
              </button>
            )}
            <button
              className="button ghost small"
              style={{ marginLeft: 'auto', fontSize: 11, color: '#7d6bf5' }}
              onClick={() =>
                setCollapsed(allCollapsed ? new Set() : new Set(grouped.map((g) => g.platform)))
              }
            >
              {allCollapsed ? '全部展开' : '全部折叠'}
            </button>
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="筛选标题"
              style={{ width: 120, padding: '4px 8px', borderRadius: 7, border: '1px solid #e6e7ee', fontSize: 11.5 }}
            />
          </div>

          {grouped.length === 0 && (
            <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: '#9a9bab' }}>
              没有匹配的候选
            </div>
          )}

          {grouped.map((g) => {
            const isCollapsed = collapsed.has(g.platform);
            const pickedInGroup = activeK ? g.list.filter((r) => picked[activeK]?.has(keyOf(r))).length : 0;
            const rejectedInGroup = activeK ? g.list.filter((r) => rejected[activeK]?.has(keyOf(r))).length : 0;
            const meta = platformMeta[g.platform];
            return (
              <div key={g.platform}>
                {/* 平台组头：可折叠 */}
                <button
                  onClick={() => toggleGroup(g.platform)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                    padding: '7px 12px', border: 0, borderTop: '1px solid #eef0f5',
                    background: '#fbfbfd', cursor: 'pointer', position: 'sticky', top: 33, zIndex: 1,
                  }}
                >
                  {isCollapsed ? <ChevronRight size={13} color="#9a9bab" /> : <ChevronDown size={13} color="#9a9bab" />}
                  <span style={{ fontSize: 12, fontWeight: 600, color: meta?.color || '#6b6c80' }}>
                    {meta?.label || g.platform}
                  </span>
                  <span style={{ fontSize: 11, color: '#9a9bab' }}>
                    {g.list.length} 个{g.minPrice !== Infinity ? ` · 最低 ¥${g.minPrice}` : ''}
                  </span>
                  {g.kind !== 'retail' && (
                    <span style={{ fontSize: 10, color: '#8a5a00', background: '#fff8e6', border: '1px solid #f2e0b0', borderRadius: 5, padding: '0 5px' }}>
                      {g.kind === 'wholesale' ? '批发价，不是你的上架渠道' : '比价站展示价，不是你可在其上开店'}
                    </span>
                  )}
                  {pickedInGroup > 0 && (
                    <span style={{ fontSize: 10.5, color: '#127a45', background: '#eafaf1', borderRadius: 6, padding: '0 5px' }}>
                      已勾 {pickedInGroup}
                    </span>
                  )}
                  {rejectedInGroup > 0 && (
                    <span style={{ fontSize: 10.5, color: '#b3261e', background: '#fdecea', borderRadius: 6, padding: '0 5px' }}>
                      排除 {rejectedInGroup}
                    </span>
                  )}
                </button>

                {!isCollapsed && g.list.map((r) => {
                  const rk = keyOf(r);
                  const isPicked = !!activeK && picked[activeK]?.has(rk);
                  const isRejected = !!activeK && rejected[activeK]?.has(rk);
                  const isSource = sourceKeys.has(rk);
                  return (
                    <div
                      key={rk}
                      onContextMenu={(e) => { e.preventDefault(); if (isSource) onUnmarkSource(r); else onMarkSource(r); }}
                      style={{
                        display: 'flex', gap: 10, padding: '9px 12px', alignItems: 'center',
                        borderTop: '1px solid #f7f7fa',
                        background: isPicked ? '#f2fbf6' : isRejected ? '#fdf3f2' : isSource ? '#fffdf2' : '#fff',
                      }}
                    >
                      <Thumb src={r.image} alt={r.title} onOpen={r.url ? () => onOpenUrl(r.platform, r.url as string) : undefined} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div title={r.title} style={{ ...CLAMP_ONE, fontSize: 12.5, color: '#16213e', lineHeight: 1.45 }}>
                          {r.title}
                        </div>
                        <div style={{ fontSize: 12.5, marginTop: 3 }}>
                          <span style={{ fontWeight: 600 }}>{priceOf(r)}</span>
                          {r.mall && (
                            <span title={r.mall} style={{ ...CLAMP_ONE, display: 'inline-block', maxWidth: 160, verticalAlign: 'bottom', color: '#9a9bab', fontSize: 11, marginLeft: 6 }}>
                              {r.mall}
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        title={isSource ? '取消货源标记' : '标为货源（也可右键）'}
                        onClick={() => (isSource ? onUnmarkSource(r) : onMarkSource(r))}
                        style={{
                          ...btn,
                          border: `1px solid ${isSource ? '#f0d79b' : '#e6e7ee'}`,
                          background: isSource ? '#fff3d1' : '#fff',
                          color: isSource ? '#a9751a' : '#b8b9c6',
                        }}
                      >
                        <Star size={15} fill={isSource ? '#f0b429' : 'none'} />
                      </button>

                      <button
                        title="确认是同款对比项"
                        onClick={() => togglePick(rk)}
                        disabled={!activeK}
                        style={{
                          ...btn,
                          border: `1px solid ${isPicked ? '#8fd7b0' : '#e6e7ee'}`,
                          background: isPicked ? '#12805a' : '#fff',
                          color: isPicked ? '#fff' : '#9a9bab',
                          opacity: activeK ? 1 : 0.45,
                        }}
                      >
                        <Check size={15} />
                      </button>
                      <button
                        title="确认不是同款"
                        onClick={() => toggleReject(rk)}
                        disabled={!activeK}
                        style={{
                          ...btn,
                          border: `1px solid ${isRejected ? '#f0b3ad' : '#e6e7ee'}`,
                          background: isRejected ? '#b3261e' : '#fff',
                          color: isRejected ? '#fff' : '#9a9bab',
                          opacity: activeK ? 1 : 0.45,
                        }}
                      >
                        <ThumbsDown size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
