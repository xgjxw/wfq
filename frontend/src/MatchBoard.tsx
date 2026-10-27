import { useMemo, useState, type CSSProperties } from 'react';
import { Check, ChevronRight, ImageOff, Link2, ThumbsDown, X } from 'lucide-react';
import type { CompareCandidate, CompareCandidates } from './domain';
import { platforms as platformMeta } from './domain';

/**
 * 人工同款确认台
 *
 * 左边货源（1688 各档），右边零售候选，全部带缩略图。
 * 人看图勾选 → 保存成「人工确认」，之后比价优先采用，
 * 下次遇到同样的 SKU 链接会自动命中，不用再勾。
 *
 * 明确不做识图：图只是给人看的，判断由人来下。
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

/** 缩略图：人工核对靠图判断，尺寸给足 */
const THUMB = 76;

function Thumb({ src, alt }: { src?: string | null; alt: string }) {
  const [failed, setFailed] = useState(false);
  const box: CSSProperties = {
    width: THUMB, height: THUMB, borderRadius: 9, flexShrink: 0,
  };
  if (!src || failed) {
    return (
      <div style={{ ...box, background: '#f4f4f7', display: 'grid', placeItems: 'center' }}>
        <ImageOff size={20} color="#c0c1cd" />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      style={{ ...box, objectFit: 'cover', background: '#fff', border: '1px solid #eee' }}
    />
  );
}

/** 单行截断 + 悬停看全文 */
const CLAMP_ONE: CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 1,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

function priceLabel(c: CompareCandidate) {
  if (c.priceLow != null && c.priceHigh != null && c.priceLow !== c.priceHigh) return `¥${c.priceLow}~${c.priceHigh}`;
  const v = c.priceLow ?? c.price;
  return v == null ? '价格未知' : `¥${v}`;
}

export function MatchBoard({
  candidates,
  existing,
  onSave,
  onClose,
}: {
  candidates: CompareCandidates;
  /** 已有人工决定：`${sourcePlatform}:${sourceItemId}` → { confirmed:[], rejected:[] } */
  existing: Record<string, { confirmed: string[]; rejected: string[] }>;
  onSave: (pairs: MatchPair[]) => void;
  onClose: () => void;
}) {
  // 选中：sourceKey → Set<`${platform}:${itemId}`>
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
  const [activeSource, setActiveSource] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  // 两边都按价格从低到高：找便宜货是主线，贵的排后面
  const sortByPrice = (a: CompareCandidate, b: CompareCandidate) =>
    (a.priceLow ?? a.price ?? Infinity) - (b.priceLow ?? b.price ?? Infinity);

  const sources = useMemo(() => [...candidates.sources].sort(sortByPrice), [candidates.sources]);
  const retails = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    const list = kw ? candidates.retails.filter((r) => r.title.toLowerCase().includes(kw)) : candidates.retails;
    return [...list].sort(sortByPrice);
  }, [candidates.retails, filter]);

  const key = (c: CompareCandidate) => `${c.platform}:${c.itemId}`;
  const totalPicked = Object.values(picked).reduce((n, s) => n + s.size, 0);

  const toggle = (sourceKey: string, retailKey: string) => {
    setPicked((prev) => {
      const cur = new Set(prev[sourceKey] || []);
      if (cur.has(retailKey)) cur.delete(retailKey);
      else cur.add(retailKey);
      return { ...prev, [sourceKey]: cur };
    });
    setRejected((prev) => {
      const cur = new Set(prev[sourceKey] || []);
      cur.delete(retailKey);
      return { ...prev, [sourceKey]: cur };
    });
  };

  const toggleReject = (sourceKey: string, retailKey: string) => {
    setRejected((prev) => {
      const cur = new Set(prev[sourceKey] || []);
      if (cur.has(retailKey)) cur.delete(retailKey);
      else cur.add(retailKey);
      return { ...prev, [sourceKey]: cur };
    });
    setPicked((prev) => {
      const cur = new Set(prev[sourceKey] || []);
      cur.delete(retailKey);
      return { ...prev, [sourceKey]: cur };
    });
  };

  const save = () => {
    const pairs: MatchPair[] = [];
    for (const s of sources) {
      const sk = key(s);
      for (const rk of picked[sk] || []) {
        const [tp, ti] = rk.split(':');
        const target = candidates.retails.find((r) => r.platform === tp && r.itemId === ti);
        pairs.push({
          sourcePlatform: s.platform,
          sourceItemId: s.itemId,
          targetPlatform: tp,
          targetItemId: ti,
          status: 'confirmed',
          title: s.title,
          targetTitle: target?.title,
        });
      }
      for (const rk of rejected[sk] || []) {
        const [tp, ti] = rk.split(':');
        const target = candidates.retails.find((r) => r.platform === tp && r.itemId === ti);
        pairs.push({
          sourcePlatform: s.platform,
          sourceItemId: s.itemId,
          targetPlatform: tp,
          targetItemId: ti,
          status: 'rejected',
          title: s.title,
          targetTitle: target?.title,
        });
      }
    }
    onSave(pairs);
  };

  const active = sources.find((s) => key(s) === activeSource) || null;

  return (
    <div className="card" style={{ padding: 0, marginBottom: 16, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '13px 16px', borderBottom: '1px solid #f2f3f5' }}>
        <Link2 size={16} color="#7d6bf5" />
        <strong style={{ fontSize: 14 }}>人工核对同款</strong>
        <span style={{ fontSize: 11.5, color: '#9a9bab' }}>
          左边点货源，右边勾选同款零售（可多选）；确认过之后会记下来，下次同样的 SKU 自动命中
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: '#7d6bf5' }}>已选 {totalPicked} 对</span>
          <button className="button primary small" onClick={save} disabled={!totalPicked && !Object.keys(rejected).length}>
            <Check size={13} /> 保存并重算
          </button>
          <button className="button ghost small" onClick={onClose}><X size={14} /></button>
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(270px, 1fr) minmax(360px, 1.5fr)', minHeight: 320 }}>
        {/* 左：货源 */}
        <div style={{ borderRight: '1px solid #f2f3f5', maxHeight: 520, overflowY: 'auto' }}>
          <div style={{ padding: '8px 12px', fontSize: 11, color: '#9a9bab', background: '#fbfbfd', position: 'sticky', top: 0 }}>
            货源（1688）· {sources.length} 个
          </div>
          {sources.map((s) => {
            const sk = key(s);
            const n = (picked[sk]?.size || 0) + (rejected[sk]?.size || 0);
            const on = activeSource === sk;
            return (
              <button
                key={sk}
                onClick={() => setActiveSource(sk)}
                style={{
                  display: 'flex', gap: 10, width: '100%', textAlign: 'left', padding: '9px 12px',
                  border: 0, borderTop: '1px solid #f7f7fa', background: on ? '#f6f3ff' : '#fff', cursor: 'pointer',
                }}
              >
                <Thumb src={s.image} alt={s.title} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span title={s.title} style={{ ...CLAMP_ONE, fontSize: 12.5, lineHeight: 1.45, color: '#16213e' }}>
                    {s.title}
                  </span>
                  <span style={{ display: 'block', fontSize: 12.5, fontWeight: 600, color: '#16213e', marginTop: 4 }}>
                    {priceLabel(s)}
                  </span>
                  {(s.specs?.length || 0) > 1 && (
                    <span style={{ display: 'block', fontSize: 11, color: '#9a9bab' }}>{s.specs?.length} 个规格</span>
                  )}
                </span>
                {n > 0 && (
                  <span style={{ alignSelf: 'center', fontSize: 11, color: '#127a45', background: '#eafaf1', borderRadius: 6, padding: '1px 6px' }}>
                    已核 {n}
                  </span>
                )}
                <ChevronRight size={14} color="#c8c9d4" style={{ alignSelf: 'center' }} />
              </button>
            );
          })}
        </div>

        {/* 右：零售候选 */}
        <div style={{ maxHeight: 520, overflowY: 'auto' }}>
          <div style={{ padding: '8px 12px', background: '#fbfbfd', position: 'sticky', top: 0, display: 'flex', gap: 8, alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: '#9a9bab' }}>
              零售候选 · {retails.length} 个{active ? `（正在给「${active.title.slice(0, 14)}…」选同款）` : '（先点左侧货源）'}
            </span>
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="筛选标题"
              style={{ marginLeft: 'auto', width: 130, padding: '4px 8px', borderRadius: 7, border: '1px solid #e6e7ee', fontSize: 11.5 }}
            />
          </div>

          {!active && (
            <div style={{ padding: 30, textAlign: 'center', fontSize: 12.5, color: '#9a9bab' }}>
              先在左边选一个货源，再在这里勾选它的同款零售
            </div>
          )}

          {active && retails.map((r) => {
            const sk = activeSource as string;
            const rk = key(r);
            const isPicked = picked[sk]?.has(rk);
            const isRejected = rejected[sk]?.has(rk);
            return (
              <div
                key={rk}
                style={{
                  display: 'flex', gap: 10, padding: '9px 12px', alignItems: 'center',
                  borderTop: '1px solid #f7f7fa',
                  background: isPicked ? '#f2fbf6' : isRejected ? '#fdf3f2' : '#fff',
                }}
              >
                <Thumb src={r.image} alt={r.title} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div title={r.title} style={{ ...CLAMP_ONE, fontSize: 12.5, color: '#16213e', lineHeight: 1.45 }}>
                    {r.title}
                  </div>
                  <div style={{ fontSize: 12.5, marginTop: 4 }}>
                    <span style={{ color: platformMeta[r.platform]?.color || '#7a7a8c', fontWeight: 600 }}>
                      {platformMeta[r.platform]?.label || r.platform}
                    </span>
                    <span style={{ fontWeight: 600, color: '#16213e', marginLeft: 6 }}>
                      {r.price == null ? '价格未知' : `¥${r.price}`}
                    </span>
                    {r.mall && (
                      <span title={r.mall} style={{ ...CLAMP_ONE, display: 'inline-block', maxWidth: 150, verticalAlign: 'bottom', color: '#9a9bab', fontSize: 11.5, marginLeft: 6 }}>
                        {r.mall}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  onClick={() => toggle(sk, rk)}
                  title="确认是同款"
                  style={{
                    width: 34, height: 34, borderRadius: 9, display: 'grid', placeItems: 'center', flexShrink: 0,
                    border: `1px solid ${isPicked ? '#8fd7b0' : '#e6e7ee'}`,
                    background: isPicked ? '#12805a' : '#fff', color: isPicked ? '#fff' : '#9a9bab',
                  }}
                >
                  <Check size={15} />
                </button>
                <button
                  onClick={() => toggleReject(sk, rk)}
                  title="确认不是同款（以后不再归到这一组）"
                  style={{
                    width: 34, height: 34, borderRadius: 9, display: 'grid', placeItems: 'center', flexShrink: 0,
                    border: `1px solid ${isRejected ? '#f0b3ad' : '#e6e7ee'}`,
                    background: isRejected ? '#b3261e' : '#fff', color: isRejected ? '#fff' : '#9a9bab',
                  }}
                >
                  <ThumbsDown size={14} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
