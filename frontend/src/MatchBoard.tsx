import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  Check, ChevronDown, ChevronLeft, ChevronRight, ImageOff, Link2, Maximize2, Minimize2,
  Star, ThumbsDown, X,
} from 'lucide-react';
import type { CompareCandidate, CompareCandidates } from './domain';
import { platforms as platformMeta, platformKind } from './domain';

/**
 * 人工同款核对台
 *
 * 规则由人来定：货源由人标，但**只能标 1688**（红线：零售价不是进价），
 * 对比项由人勾。没核对过的两条商品默认不是同款。
 *
 * 为「看得快、点得快」而设计：
 *  - J/K 或 ↑/↓ 切换当前候选，Enter 确认同款，Esc 否决，空格开并排大图
 *  - 大图模式下继续用 J/K 翻，眼睛不用在列表和图之间来回找
 *  - 图相似度只用于排序与建议，从不自动产生 confirmed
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

function hashSimilarity(h1: string, h2: string): number {
  if (!h1 || !h2 || h1.length !== h2.length) return 0;
  let diff = 0;
  for (let i = 0; i < h1.length; i++) {
    let x = parseInt(h1[i], 16) ^ parseInt(h2[i], 16);
    while (x) { diff += x & 1; x >>= 1; }
  }
  return 1 - diff / (h1.length * 4);
}

const keyOf = (c: { platform: string; itemId: string }) => `${c.platform}:${c.itemId}`;

const CLAMP_ONE: CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 1,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

function Thumb({ src, alt, onOpen }: { src?: string | null; alt: string; onOpen?: () => void }) {
  const [failed, setFailed] = useState(false);
  const box: CSSProperties = { width: THUMB, height: THUMB, borderRadius: 9, flexShrink: 0 };
  const openProps = onOpen
    ? { onDoubleClick: (e: React.MouseEvent) => { e.stopPropagation(); onOpen(); }, title: '双击打开商品链接' }
    : {};
  if (!src || failed) {
    return (
      <div {...openProps} style={{ ...box, background: '#f4f4f7', display: 'grid', placeItems: 'center', cursor: onOpen ? 'pointer' : 'default' }}>
        <ImageOff size={18} color="#c0c1cd" />
      </div>
    );
  }
  return (
    <img
      src={src} alt={alt} referrerPolicy="no-referrer" onError={() => setFailed(true)} {...openProps}
      style={{ ...box, objectFit: 'cover', background: '#fff', border: '1px solid #eee', cursor: onOpen ? 'pointer' : 'default' }}
    />
  );
}

function priceOf(c: CompareCandidate) {
  const lo = c.priceLow ?? c.price ?? null;
  const hi = c.priceHigh ?? c.price ?? null;
  if (lo == null) return '价格未知';
  if (hi != null && lo !== hi) return `¥${lo}~${hi}`;
  return `¥${lo}`;
}

/** 并排大图：左边货源，右边当前候选；可放大看细节 */
function CompareOverlay({
  source, target, index, total, zoom, onZoom, onPrev, onNext, onConfirm, onReject, onClose, onOpenUrl,
}: {
  source: CompareCandidate | null;
  target: CompareCandidate | null;
  index: number;
  total: number;
  zoom: number;
  onZoom: () => void;
  onPrev: () => void;
  onNext: () => void;
  onConfirm: () => void;
  onReject: () => void;
  onClose: () => void;
  onOpenUrl: (platform: string, url: string) => void;
}) {
  const pane = (c: CompareCandidate | null, label: string) => {
    const url = c?.url || null;
    return (
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ fontSize: 11.5, color: '#9a9bab', marginBottom: 6, display: 'flex', gap: 8, alignItems: 'center' }}>
          <span>{label}</span>
          {c && (
            <>
              <span style={{ color: platformMeta[c.platform]?.color || '#7a7a8c', fontWeight: 600 }}>
                {platformMeta[c.platform]?.label || c.platform}
              </span>
              <span style={{ fontWeight: 600, color: '#16213e' }}>{priceOf(c)}</span>
            </>
          )}
          {url && (
            <button
              className="btn ghost"
              style={{ marginLeft: 'auto', fontSize: 11 }}
              onClick={() => onOpenUrl(c!.platform, url)}
            >
              <Link2 size={11} /> 打开
            </button>
          )}
        </div>

        <div
          style={{
            flex: 1, minHeight: 0, borderRadius: 10, background: '#f7f7fa',
            border: '1px solid #eef0f5', overflow: 'auto', display: 'grid', placeItems: 'center',
          }}
        >
          {c?.image ? (
            <img
              src={c.image}
              alt={c.title}
              referrerPolicy="no-referrer"
              style={{
                width: zoom > 1 ? `${zoom * 100}%` : 'auto',
                maxWidth: zoom > 1 ? 'none' : '100%',
                maxHeight: zoom > 1 ? 'none' : '100%',
                objectFit: 'contain',
                cursor: zoom > 1 ? 'zoom-out' : 'zoom-in',
              }}
              onClick={onZoom}
            />
          ) : (
            <div style={{ padding: 30, color: '#b8b9c6', fontSize: 12 }}>该来源本次未采集图片</div>
          )}
        </div>

        <div title={c?.title} style={{ fontSize: 12, color: '#4a4b5c', marginTop: 8, lineHeight: 1.5, minHeight: 36 }}>
          {c?.title || '—'}
        </div>
      </div>
    );
  };

  return (
    <div
      data-overlay="1"
      style={{
        position: 'fixed', inset: 0, background: 'rgba(22,33,62,.55)', zIndex: 60,
        display: 'grid', placeItems: 'center', padding: 24,
      }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div style={{ background: '#fff', borderRadius: 14, width: 'min(1180px, 96vw)', height: 'min(760px, 90vh)', display: 'flex', flexDirection: 'column', padding: '14px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
          <strong style={{ fontSize: 13.5 }}>并排对比</strong>
          <span style={{ fontSize: 11.5, color: '#9a9bab' }}>{index + 1} / {total}</span>
          <span style={{ fontSize: 11, color: '#b8b9c6' }}>J/K 切换 · Enter 同款 · Esc 否决 · 空格/点击图 缩放</span>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
            <button className="btn secondary" onClick={onPrev} disabled={index <= 0}>
              <ChevronLeft size={13} /> 上一个
            </button>
            <button className="btn secondary" onClick={onNext} disabled={index >= total - 1}>
              下一个 <ChevronRight size={13} />
            </button>
            <button className="btn secondary" onClick={onZoom} title="缩放">
              {zoom > 1 ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
            <button className="btn ghost" onClick={onClose}><X size={14} /></button>
          </span>
        </div>

        <div style={{ flex: 1, minHeight: 0, display: 'flex', gap: 16 }}>
          {pane(source, '货源')}
          <div style={{ width: 1, background: '#eef0f5' }} />
          {pane(target, '当前候选')}
        </div>

        <div style={{ display: 'flex', gap: 10, marginTop: 10, justifyContent: 'center' }}>
          <button className="btn primary md" onClick={onConfirm} style={{ background: '#12805a' }}>
            <Check size={15} /> 是同款（Enter）
          </button>
          <button className="btn secondary md" onClick={onReject} style={{ color: '#b3261e', borderColor: '#f0b3ad' }}>
            <ThumbsDown size={14} /> 不是同款（Esc）
          </button>
        </div>
      </div>
    </div>
  );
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
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [showRefs, setShowRefs] = useState(false);
  const [sortBy, setSortBy] = useState<'price' | 'image'>('price');
  const [onlySimilar, setOnlySimilar] = useState(false);
  // 历史货源默认收起
  const [showHistorySources, setShowHistorySources] = useState(false);

  const [cursor, setCursor] = useState(0);
  const [overlay, setOverlay] = useState(false);
  const [zoom, setZoom] = useState(1);
  const listRef = useRef<HTMLDivElement>(null);

  const all = useMemo(() => {
    const map = new Map<string, CompareCandidate>();
    for (const c of candidates.sources) map.set(keyOf(c), c);
    for (const c of [...candidates.sources, ...candidates.retails]) map.set(keyOf(c), { ...map.get(keyOf(c)), ...c });
    return [...map.values()].sort(
      (a, b) => (a.priceLow ?? a.price ?? Infinity) - (b.priceLow ?? b.price ?? Infinity)
    );
  }, [candidates]);

  const sourceKeys = useMemo(() => new Set(markedSources.map(keyOf)), [markedSources]);
  /**
   * 货源库是全局的（换个关键词也不清），但板上要分清：
   *   本次货源  = 这条货源出现在当前候选里
   *   历史货源  = 之前别的关键词标的，默认折叠，避免"莫名出现一条不相关的货源"
   */
  const sourceBuckets = useMemo(() => {
    const inBatch: Array<{ platform: string; itemId: string; title: string }> = [];
    const history: Array<{ platform: string; itemId: string; title: string }> = [];
    const keys = new Set(all.map(keyOf));
    for (const s of markedSources) (keys.has(keyOf(s)) ? inBatch : history).push(s);
    return { inBatch, history };
  }, [markedSources, all]);
  const active = markedSources.find((s) => keyOf(s) === activeKey) || markedSources[0] || null;
  const activeK = active ? keyOf(active) : null;
  const activeItem = useMemo(() => all.find((c) => keyOf(c) === activeK) || null, [all, activeK]);

  const simOf = useCallback((c: CompareCandidate): number => {
    if (!activeItem || !c) return 0;
    if (activeItem.imageId && c.imageId && activeItem.imageId === c.imageId) return 1;
    if (!activeItem.imageHash || !c.imageHash) return 0;
    return hashSimilarity(activeItem.imageHash, c.imageHash);
  }, [activeItem]);

  const targetsShown = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    let list = all.filter((c) => {
      if (activeK && keyOf(c) === activeK) return false;
      if (!kw) return true;
      return c.title.toLowerCase().includes(kw);
    });
    if (onlySimilar && activeK) list = list.filter((c) => simOf(c) >= 0.7);
    return list;
  }, [all, filter, activeK, onlySimilar, simOf]);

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
        return {
          platform, list: sorted,
          minPrice: prices.length ? Math.min(...prices) : Infinity,
          kind: platformKind(platform),
        };
      })
      .sort((a, b) => {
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
  }, [targetsShown, showRefs, sortBy, simOf]);

  /** 扁平顺序（与渲染一致），供键盘游标使用 */
  const flat = useMemo(() => grouped.flatMap((g) => g.list), [grouped]);
  const current = flat[cursor] || null;

  useEffect(() => { setCursor((c) => Math.min(c, Math.max(0, flat.length - 1))); }, [flat.length]);

  const hiddenRefCount = useMemo(
    () => all.filter((c) => platformKind(c.platform) !== 'retail' && (activeK ? keyOf(c) !== activeK : true)).length,
    [all, activeK]
  );
  const refGroupCount = useMemo(
    () => new Set(all.filter((c) => platformKind(c.platform) !== 'retail').map((c) => c.platform)).size,
    [all]
  );

  const totalPicked = Object.values(picked).reduce((n, s) => n + s.size, 0);
  const decided = activeK ? (picked[activeK]?.size || 0) + (rejected[activeK]?.size || 0) : 0;

  const suggestions = useMemo(() => {
    if (!activeK) return [] as CompareCandidate[];
    return flat.filter((c) => simOf(c) >= 0.7 && !rejected[activeK]?.has(keyOf(c)));
  }, [flat, activeK, rejected, simOf]);

  const togglePick = useCallback((rk: string) => {
    if (!activeK) return;
    setPicked((prev) => {
      const cur = new Set(prev[activeK] || []);
      if (cur.has(rk)) cur.delete(rk); else cur.add(rk);
      return { ...prev, [activeK]: cur };
    });
    setRejected((prev) => {
      const cur = new Set(prev[activeK] || []);
      cur.delete(rk);
      return { ...prev, [activeK]: cur };
    });
  }, [activeK]);

  const toggleReject = useCallback((rk: string) => {
    if (!activeK) return;
    setRejected((prev) => {
      const cur = new Set(prev[activeK] || []);
      if (cur.has(rk)) cur.delete(rk); else cur.add(rk);
      return { ...prev, [activeK]: cur };
    });
    setPicked((prev) => {
      const cur = new Set(prev[activeK] || []);
      cur.delete(rk);
      return { ...prev, [activeK]: cur };
    });
  }, [activeK]);

  const step = useCallback((delta: number) => {
    setCursor((c) => {
      const next = Math.min(Math.max(0, c + delta), Math.max(0, flat.length - 1));
      return next;
    });
  }, [flat.length]);

  /** 键盘核验流：眼睛不用离图 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const rk = current ? keyOf(current) : null;

      switch (e.key) {
        case 'j': case 'J': case 'ArrowDown':
          e.preventDefault(); step(1); return;
        case 'k': case 'K': case 'ArrowUp':
          e.preventDefault(); step(-1); return;
        case 'Enter':
          if (rk) { e.preventDefault(); togglePick(rk); step(1); } return;
        case 'Escape':
          // Esc = 不是同款（并前进），这是最常用的判断，所以放在最顺手的键上。
          // 到末尾或没有候选时，Esc 依次退化为「关大图 / 关核对台」，留一个出口。
          e.preventDefault();
          if (rk) {
            toggleReject(rk);
            // 已是最后一条：直接收起大图，避免停在空位
            if (cursor >= flat.length - 1) setOverlay(false);
            step(1);
          } else if (overlay) {
            setOverlay(false);
          } else {
            onClose();
          }
          return;
        case ' ':
          e.preventDefault(); setOverlay((v) => !v); return;
        default:
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, step, togglePick, toggleReject, overlay, onClose]);

  /** 游标行滚进视野 */
  useEffect(() => {
    if (!current || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-rk="${CSS.escape(keyOf(current))}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [cursor, current]);

  const save = () => {
    const pairs: MatchPair[] = [];
    for (const s of markedSources) {
      const sk = keyOf(s);
      const push = (rk: string, status: 'confirmed' | 'rejected') => {
        const [tp, ti] = rk.split(':');
        const target = all.find((c) => c.platform === tp && c.itemId === ti);
        pairs.push({
          sourcePlatform: s.platform, sourceItemId: s.itemId,
          targetPlatform: tp, targetItemId: ti, status,
          title: s.title, targetTitle: target?.title,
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
          右键 1688 商品「标为货源」→ 右边勾选同款对比项（淘宝/京东只能当售价）
        </span>
        <span style={{ fontSize: 11, color: '#b8b9c6' }}>
          J/K 切换 · Enter 同款 · Esc 否决 · 空格 大图
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 10, alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: '#7d6bf5' }}>
            货源 {markedSources.length} · 已勾 {totalPicked}
            {activeK ? ` · 本货源已核 ${decided}/${flat.length}` : ''}
          </span>
          <button className="btn primary" onClick={save} disabled={!markedSources.length}>
            <Check size={13} /> 保存
          </button>
          <button className="btn ghost" onClick={onClose}><X size={14} /></button>
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(250px, 0.85fr) minmax(380px, 1.6fr)' }}>
        {/* 左：已标货源 */}
        <div style={{ borderRight: '1px solid #f2f3f5', maxHeight: 560, overflowY: 'auto' }}>
          <div style={{ padding: '8px 12px', fontSize: 11, color: '#9a9bab', background: '#fbfbfd', position: 'sticky', top: 0, display: 'flex', gap: 8, alignItems: 'center' }}>
            <span>货源（你标记的）· {markedSources.length} 个</span>
            {sourceBuckets.inBatch.length > 0 && (
              <span style={{ color: '#127a45', background: '#eafaf1', borderRadius: 6, padding: '1px 6px' }}>
                本次 {sourceBuckets.inBatch.length}
              </span>
            )}
            {sourceBuckets.history.length > 0 && (
              <button
                type="button"
                onClick={() => setShowHistorySources((v) => !v)}
                title="这些是别的关键词下标的货源，不在本次结果里"
                style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#8a8b9c', fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 3 }}
              >
                历史 {sourceBuckets.history.length} {showHistorySources ? '▴' : '▾'}
              </button>
            )}
          </div>

          {!markedSources.length && (
            <div style={{ padding: '18px 14px', fontSize: 12, color: '#9a9bab', lineHeight: 1.8 }}>
              还没有货源。在右侧任意商品上**右键**，或点行尾的 ⭐，把它标成货源。
            </div>
          )}

          {[...sourceBuckets.inBatch, ...(showHistorySources ? sourceBuckets.history : [])].map((s) => {
            const isHistoryOnly = !sourceBuckets.inBatch.some((x) => keyOf(x) === keyOf(s));
            const sk = keyOf(s);
            const item = all.find((c) => keyOf(c) === sk);
            const on = activeK === sk;
            const n = (picked[sk]?.size || 0) + (rejected[sk]?.size || 0);
            return (
              <div
                key={sk}
                onClick={() => { setActiveKey(sk); setCursor(0); }}
                style={{
                  display: 'flex', gap: 10, padding: '9px 12px', cursor: 'pointer',
                  borderTop: '1px solid #f7f7fa', background: on ? '#f6f3ff' : '#fff', alignItems: 'center',
                }}
              >
                <Thumb src={item?.image} alt={s.title} onOpen={item?.url ? () => onOpenUrl(s.platform, item.url as string) : undefined} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div title={s.title} style={{ ...CLAMP_ONE, fontSize: 12.5, color: '#16213e', lineHeight: 1.45 }}>
                    {s.title}
                    {isHistoryOnly && (
                      <span style={{ marginLeft: 6, fontSize: 10, color: '#8a8b9c', background: '#f2f3f5', borderRadius: 5, padding: '0 4px' }}>
                        历史
                      </span>
                    )}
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
                    已核 {n}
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

        {/* 右：对比项候选 */}
        <div style={{ maxHeight: 560, overflowY: 'auto' }} ref={listRef}>
          <div style={{ padding: '7px 12px', background: '#fbfbfd', position: 'sticky', top: 0, zIndex: 2, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11, color: '#9a9bab' }}>
              对比项候选 · {flat.length} 个
              {active ? `（勾给「${active.title.slice(0, 10)}…」）` : '（先标一个货源）'}
            </span>

            <span style={{ display: 'inline-flex', gap: 4, background: '#f2f2f7', borderRadius: 7, padding: 2, marginLeft: 'auto' }}>
              {([['price', '价格'], ['image', '图相似']] as const).map(([k, label]) => (
                <button
                  key={k} onClick={() => setSortBy(k)}
                  style={{
                    padding: '2px 8px', borderRadius: 6, border: 0, fontSize: 11,
                    background: sortBy === k ? '#fff' : 'transparent',
                    color: sortBy === k ? '#5a4bd6' : '#8a8b9c', fontWeight: sortBy === k ? 600 : 400,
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
                className="btn secondary" style={{ fontSize: 11, whiteSpace: 'nowrap' }}
                title="把图片相似度 ≥70% 的候选一次性勾上（仍可逐条取消）"
                onClick={() => setPicked((prev) => {
                  const cur = new Set(prev[activeK] || []);
                  for (const c of suggestions) cur.add(keyOf(c));
                  return { ...prev, [activeK]: cur };
                })}
              >
                采用建议 {suggestions.length}
              </button>
            )}

            {refGroupCount > 0 && (
              <button
                className="btn ghost"
                style={{ fontSize: 11, color: showRefs ? '#8a5a00' : '#7d6bf5', whiteSpace: 'nowrap' }}
                title="1688 是批发价、慢慢买/购物党是第三方比价站 —— 都不算你的销售渠道"
                onClick={() => setShowRefs((v) => !v)}
              >
                {showRefs ? '隐藏参考源' : `参考源（${refGroupCount} 站 · ${hiddenRefCount} 条）`}
              </button>
            )}

            <button
              className="btn ghost"
              style={{ fontSize: 11, color: '#7d6bf5' }}
              onClick={() => setCollapsed(grouped.length > 0 && grouped.every((g) => collapsed.has(g.platform)) ? new Set() : new Set(grouped.map((g) => g.platform)))}
            >
              {grouped.length > 0 && grouped.every((g) => collapsed.has(g.platform)) ? '全部展开' : '全部折叠'}
            </button>

            <input
              value={filter} onChange={(e) => setFilter(e.target.value)}
              placeholder="筛选标题"
              style={{ width: 110, padding: '4px 8px', borderRadius: 7, border: '1px solid #e6e7ee', fontSize: 11.5 }}
            />
          </div>

          {grouped.length === 0 && (
            <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: '#9a9bab' }}>没有匹配的候选</div>
          )}

          {grouped.map((g) => {
            const isCollapsed = collapsed.has(g.platform);
            const meta = platformMeta[g.platform];
            const pickedInGroup = activeK ? g.list.filter((r) => picked[activeK]?.has(keyOf(r))).length : 0;
            const rejectedInGroup = activeK ? g.list.filter((r) => rejected[activeK]?.has(keyOf(r))).length : 0;
            return (
              <div key={g.platform}>
                <button
                  onClick={() => setCollapsed((prev) => {
                    const next = new Set(prev);
                    if (next.has(g.platform)) next.delete(g.platform); else next.add(g.platform);
                    return next;
                  })}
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
                    <span style={{ fontSize: 10.5, color: '#127a45', background: '#eafaf1', borderRadius: 6, padding: '0 5px' }}>已勾 {pickedInGroup}</span>
                  )}
                  {rejectedInGroup > 0 && (
                    <span style={{ fontSize: 10.5, color: '#b3261e', background: '#fdecea', borderRadius: 6, padding: '0 5px' }}>排除 {rejectedInGroup}</span>
                  )}
                </button>

                {!isCollapsed && g.list.map((r) => {
                  const rk = keyOf(r);
                  const isPicked = !!activeK && picked[activeK]?.has(rk);
                  const isRejected = !!activeK && rejected[activeK]?.has(rk);
                  const isSource = sourceKeys.has(rk);
                  const isCursor = current ? keyOf(current) === rk : false;
                  return (
                    <div
                      key={rk}
                      data-rk={rk}
                      onMouseEnter={() => setCursor(flat.findIndex((x) => keyOf(x) === rk))}
                      onContextMenu={(e) => { e.preventDefault(); if (isSource) onUnmarkSource(r); else onMarkSource(r); }}
                      style={{
                        display: 'flex', gap: 10, padding: '9px 12px', alignItems: 'center',
                        borderTop: '1px solid #f7f7fa',
                        background: isCursor ? '#eef2ff' : isPicked ? '#f2fbf6' : isRejected ? '#fdf3f2' : isSource ? '#fffdf2' : '#fff',
                        boxShadow: isCursor ? 'inset 3px 0 0 #5754df' : 'none',
                      }}
                    >
                      <Thumb src={r.image} alt={r.title} onOpen={r.url ? () => onOpenUrl(r.platform, r.url as string) : undefined} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div title={r.title} style={{ ...CLAMP_ONE, fontSize: 12.5, color: '#16213e', lineHeight: 1.45 }}>
                          {r.title}
                        </div>
                        <div style={{ fontSize: 12.5, marginTop: 3, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600 }}>{priceOf(r)}</span>
                          {activeK && (() => {
                            const sim = simOf(r);
                            if (sim < 0.55) return null;
                            const same = sim >= 0.999;
                            return (
                              <span
                                title={same ? '图片文件名完全相同：卖家复用了同一张主图' : `图片感知哈希相似度 ${(sim * 100).toFixed(0)}%（仅供排序参考）`}
                                style={{
                                  fontSize: 10, padding: '0 5px', borderRadius: 5, whiteSpace: 'nowrap',
                                  color: same ? '#0f5132' : sim >= 0.7 ? '#127a45' : '#8a8b9c',
                                  background: same ? '#d7f5e3' : sim >= 0.7 ? '#eafaf1' : '#f4f4f7',
                                  border: `1px solid ${sim >= 0.7 ? '#b7e4cc' : '#e6e7ee'}`,
                                }}
                              >
                                {same ? '同图' : `图 ${(sim * 100).toFixed(0)}%`}
                              </span>
                            );
                          })()}
                          {r.via && (
                            <span
                              title={r.platformLearned
                                ? `你打开过这条商品，已解析出真实平台（${platformMeta[r.platform]?.label || r.platform}）`
                                : `由${platformMeta[r.via]?.label || r.via}发现，已归到${platformMeta[r.platform]?.label || r.platform}`}
                              style={{ fontSize: 10, color: '#5a4bd6', background: '#f2efff', border: '1px solid #ddd6ff', borderRadius: 5, padding: '0 5px', whiteSpace: 'nowrap' }}
                            >
                              {r.platformLearned ? '已解析' : `经${platformMeta[r.via]?.label || r.via}`}
                            </span>
                          )}
                          {r.mall && (
                            <span title={r.mall} style={{ ...CLAMP_ONE, maxWidth: 150, color: '#9a9bab', fontSize: 11 }}>
                              {r.mall}
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        title={
                          isSource
                            ? '取消货源标记'
                            : r.platform === '1688'
                              ? '标为货源（也可右键）'
                              : '只有 1688 能当货源；这个价格只能当售价参考'
                        }
                        disabled={!isSource && r.platform !== '1688'}
                        onClick={() => (isSource ? onUnmarkSource(r) : onMarkSource(r))}
                        style={{
                          ...btn,
                          border: `1px solid ${isSource ? '#f0d79b' : '#e6e7ee'}`,
                          background: isSource ? '#fff3d1' : '#fff',
                          color: isSource ? '#a9751a' : '#b8b9c6',
                          opacity: !isSource && r.platform !== '1688' ? 0.45 : 1,
                          cursor: !isSource && r.platform !== '1688' ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <Star size={15} fill={isSource ? '#f0b429' : 'none'} />
                      </button>

                      <button
                        title="确认是同款对比项（Enter）"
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
                        title="确认不是同款（Esc）"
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

      {/* 大图必须 portal 到 body：外层卡片有 overflow:hidden，
          position:fixed 在里面会被裁剪掉（实测截图里完全看不到）*/}
      {overlay && current && createPortal(
        <CompareOverlay
          source={activeItem}
          target={current}
          index={cursor}
          total={flat.length}
          zoom={zoom}
          onZoom={() => setZoom((z) => (z > 1 ? 1 : 2))}
          onPrev={() => step(-1)}
          onNext={() => step(1)}
          onConfirm={() => { togglePick(keyOf(current)); step(1); }}
          onReject={() => { toggleReject(keyOf(current)); step(1); }}
          onClose={() => setOverlay(false)}
          onOpenUrl={onOpenUrl}
        />,
        document.body
      )}
    </div>
  );
}
