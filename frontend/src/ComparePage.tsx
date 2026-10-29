import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight, ChevronDown, ChevronRight, Copy, Database, Download, History, ImageOff, Info, Link2, Play,
  RefreshCw, Settings2, ShieldAlert, Star, X,
} from 'lucide-react';
import { Btn, MenuButton, PageHeading, Platform } from './components';
import { MatchBoard } from './MatchBoard';
import { errorLine, humanizeError } from './errorText';
import { MatchManager } from './MatchManager';
import type { MatchPair } from './MatchBoard';
import { FETCHABLE_PLATFORMS, platforms as platformMeta, type FeeRatePart } from './domain';
import type {
  BusinessMode, CollectResult, CompareAssumptions, CompareCandidate,
  CompareReport, ConfirmedGroup, ConfirmedReport, ConfirmedTarget, QuotaRow, SearchHistoryEntry,
} from './domain';

/**
 * 智能比价（三步，顺序不可颠倒）
 *
 *   1. 拉取候选   —— 只收集，不做任何同款判断
 *   2. 人工核对   —— 右键标货源、勾对比项（人说了算，规则不插手）
 *   3. 开始比价   —— 只对确认过的配对核算成本与贡献
 *
 * 为什么必须这样：没被人工确认的两条商品，默认就是不同款。
 * 让规则先猜再让人改，等于把「猜错」当默认结果。
 */

const MODES: Array<{ id: BusinessMode; label: string; hint: string }> = [
  { id: 'dropship', label: '一件代发', hint: '供应商直接发货：运费、包装、售后都不计入成本' },
  { id: 'stock', label: '自己囤货发货', hint: '自己压货自己发：运费、包装、损耗都算成本' },
];

/** 费率输入的悬浮说明：有明细就列明细，没明细就提醒按实际填 */
function feeTitle(label: string, parts: FeeRatePart[]) {
  if (!parts.length) return `${label}费率没有一手来源，请按你实际被扣的比例填`;
  const lines = parts.map((x) => {
    const pct = x.rate == null ? '（你填）' : `${(x.rate * 100).toFixed(2)}%`;
    return `· ${x.name} ${pct}${x.note ? ` —— ${x.note}` : ''}`;
  });
  return [`${label}费率明细：`, ...lines].join(String.fromCharCode(10));
}

const DEFAULTS: CompareAssumptions = {
  mode: 'dropship',
  // 只有真实零售渠道才谈佣金；聚合站与批发站不在这里
  feeRates: {
    taobao: { rate: 0.012, verified: true, parts: [] },
    jd: { rate: 0.08, verified: false, parts: [] },
    pdd: { rate: 0.01, verified: false, parts: [] },
    douyin: { rate: 0.05, verified: false, parts: [] },
  },
  packaging: 0,
  afterSalesRate: 0,
  shippingPerUnit: 0,
  targetContribution: 5,
};

function applyMode(mode: BusinessMode, a: CompareAssumptions): CompareAssumptions {
  return mode === 'dropship'
    ? { ...a, mode, shippingPerUnit: 0, packaging: 0, afterSalesRate: 0 }
    : { ...a, mode, shippingPerUnit: 5, packaging: 1, afterSalesRate: 0.07 };
}

const money = (v: number | null | undefined) => (v == null || Number.isNaN(v) ? '价格未知' : `¥${v}`);
const pct = (v: number) => `${(v * 100).toFixed((v * 100) % 1 === 0 ? 0 : 1)}%`;

// 和测算页用同一套说法（V3.2 #13）：贡献达标 / 勉强 / 不达标
const VERDICT: Record<string, { label: string; color: string; bg: string }> = {
  recommended: { label: '贡献达标', color: '#0f5132', bg: '#d7f5e3' },
  possible: { label: '勉强', color: '#8a5a00', bg: '#fff8e6' },
  no_margin: { label: '不达标', color: '#8a8b9c', bg: '#f4f4f7' },
};

/** 第 1 步折叠时显示的关键词（carry 优先，其次输入框） */

function Steps({ done, running }: { done: boolean[]; running: number }) {
  const items = ['拉取候选', '人工核对', '比价结果'];
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 14, fontSize: 12 }}>
      {items.map((t, i) => {
        const on = running === i;
        const ok = done[i];
        return (
          <span key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                width: 20, height: 20, borderRadius: '50%', display: 'grid', placeItems: 'center',
                fontSize: 11, fontWeight: 600,
                background: on ? '#5754df' : ok ? '#d7f5e3' : '#eeeff4',
                color: on ? '#fff' : ok ? '#0f5132' : '#9a9bab',
              }}
            >
              {ok && !on ? '✓' : i + 1}
            </span>
            <span style={{ color: on ? '#5754df' : ok ? '#16213e' : '#9a9bab', fontWeight: on ? 600 : 400 }}>{t}</span>
            {i < items.length - 1 && <ArrowRight size={12} color="#d5d6e0" />}
          </span>
        );
      })}
    </div>
  );
}

function Thumb({ src, alt, size = 56, onOpen }: { src?: string | null; alt: string; size?: number; onOpen?: () => void }) {
  const [bad, setBad] = useState(false);
  const open = onOpen
    ? { onDoubleClick: () => onOpen(), title: '双击打开商品链接', style: { cursor: 'pointer' as const } }
    : { style: {} as React.CSSProperties };
  if (!src || bad) {
    return (
      <div {...open} style={{ ...open.style, width: size, height: size, borderRadius: 8, background: '#f4f4f7', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
        <ImageOff size={16} color="#c0c1cd" />
      </div>
    );
  }
  return (
    <img
      src={src} alt={alt} referrerPolicy="no-referrer" onError={() => setBad(true)} {...open}
      style={{ ...open.style, width: size, height: size, objectFit: 'cover', borderRadius: 8, border: '1px solid #eee', flexShrink: 0 }}
    />
  );
}

/** 一个对比项：零售平台算贡献，批发平台只报价差 */
function TargetRow({ t, isBest, onOpen }: { t: ConfirmedTarget; isBest: boolean; onOpen: (platform: string, url: string) => void }) {
  if (t.kind === 'peer' || t.kind === 'reference') {
    const higher = (t.gap ?? 0) > 0;
    return (
      <div style={{ display: 'flex', gap: 10, padding: '9px 0', borderTop: '1px solid #f7f7fa', alignItems: 'center', minWidth: 0 }}>
        <Thumb src={t.image} alt={t.title} size={44} onOpen={t.url ? () => onOpen(t.platform, t.url as string) : undefined} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 12.5, color: '#16213e', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.title}>
            {t.title}
          </div>
          <div style={{ fontSize: 11.5, color: '#9a9bab', marginTop: 2 }}>
            <Platform name={t.platform} compact />
            {t.kind === 'peer' ? ' 同为批发 · 他的进货价 ' : ' 比价站展示价 '}
            {money(t.price)}
          </div>
        </div>
        <div style={{ textAlign: 'right', width: 118, flexShrink: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', color: higher ? '#b3261e' : '#127a45' }}>
            {higher ? '比你贵' : '比你便宜'} {money(Math.abs(t.gap ?? 0))}
          </div>
          <div style={{ fontSize: 11, color: '#9a9bab', whiteSpace: 'nowrap' }}>
            {t.gapPct != null ? `${t.gapPct > 0 ? '+' : ''}${t.gapPct}%` : ''}
          </div>
        </div>
      </div>
    );
  }

  const v = VERDICT[t.verdict] || VERDICT.no_margin;
  return (
    <div
      style={{
        display: 'flex', gap: 10, padding: '10px 0', alignItems: 'center',
        borderTop: '1px solid #f7f7fa', minWidth: 0,
      }}
    >
      <Thumb src={t.image} alt={t.title} size={44} onOpen={t.url ? () => onOpen(t.platform, t.url as string) : undefined} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12.5, color: '#16213e', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.title}>
          {t.title}
        </div>
        <div style={{ fontSize: 11.5, color: '#9a9bab', marginTop: 2 }}>
          <Platform name={t.platform} compact /> 上架价 {money(t.price)}
          {t.listPrice && t.listPrice > t.price ? `（标价 ${t.listPrice}）` : ''}
          {' · '}佣金 {t.feeRate != null ? pct(t.feeRate) : '—'} {money(t.fee)}
        </div>
      </div>
      <div style={{ textAlign: 'right', width: 118, flexShrink: 0 }}>
        <div
          style={{
            padding: '1px 6px', borderRadius: 6, fontSize: 10.5, fontWeight: 600,
            color: v.color, background: v.bg, display: 'inline-block', whiteSpace: 'nowrap',
          }}
        >
          {v.label}
        </div>
        <div
          style={{
            fontSize: 15, fontWeight: 700, marginTop: 3, whiteSpace: 'nowrap',
            color: (t.contribution ?? 0) > 0 ? '#127a45' : '#b3261e',
            display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 3,
          }}
        >
          {isBest && <Star size={11} color="#f0b429" fill="#f0b429" />}
          {money(t.contribution)}
        </div>
        <div style={{ fontSize: 10.5, color: '#9a9bab', whiteSpace: 'nowrap' }}>单件贡献</div>
      </div>
    </div>
  );
}

function GroupCard({ g, target, onOpen }: { g: ConfirmedGroup; target: number; onOpen: (platform: string, url: string) => void }) {
  const src = g.sources[0];
  const listings = g.targets.filter((t) => t.kind === 'listing');
  const peers = g.targets.filter((t) => t.kind === 'peer');
  const refs = g.targets.filter((t) => t.kind === 'reference');

  return (
    <div className="card" style={{ padding: '15px 18px', marginBottom: 12, overflow: 'hidden' }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', minWidth: 0 }}>
        <Thumb src={src?.image} alt={g.title} size={64} onOpen={src?.url ? () => onOpen(src.platform, src.url as string) : undefined} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.5 }}>{g.title}</div>
          <div style={{ display: 'flex', gap: 10, marginTop: 6, fontSize: 12, flexWrap: 'wrap', alignItems: 'baseline', minWidth: 0 }}>
            <span style={{ color: '#0f5132', background: '#d7f5e3', borderRadius: 6, padding: '1px 7px', fontSize: 10.5, fontWeight: 600 }}>
              人工确认
            </span>
            <span>
              <Platform name={src?.platform || ''} /> 货源 {money(src?.price)}
              {src?.priceSource === 'list-approx' && (
                <span
                  title="这条货源来自列表页，没取到详情 SKU 价。可能是非 1688 货源，或详情抓取受限"
                  style={{ marginLeft: 5, fontSize: 10.5, color: '#8a5a00', background: '#fff8e6', border: '1px solid #f2e0b0', borderRadius: 5, padding: '0 5px' }}
                >
                  列表约价
                </span>
              )}
            </span>
            {g.sources.length > 1 && <span style={{ color: '#9a9bab', fontSize: 11 }}>{g.sources.length} 个档位</span>}
            <span>到手成本 <b>{money(g.cost?.total)}</b></span>
            <span style={{ color: '#9a9bab', fontSize: 11 }}>
              {[
                `${g.cost?.purchase ?? 0} 采购`,
                g.cost?.shipping ? `${g.cost.shipping} 运费` : null,
                g.cost?.packaging ? `${g.cost.packaging} 包装` : null,
                g.cost?.afterSales ? `${g.cost.afterSales} 售后` : null,
              ].filter(Boolean).join(' + ')}
            </span>
          </div>
        </div>
        <div style={{ textAlign: 'right', flexShrink: 0 }}>
          <div style={{ fontSize: 11, color: '#9a9bab' }}>目标贡献</div>
          <div style={{ fontSize: 13, fontWeight: 600, color: '#6b6c80' }}>{money(target)}</div>
        </div>
      </div>

      {!g.targets.length && (
        <div style={{ marginTop: 10, padding: '9px 12px', borderRadius: 8, background: '#fff8e6', fontSize: 12, color: '#8a5a00' }}>
          这个货源还没勾对比项。点上面「人工核对」把它对应的同款勾上，再比价。
        </div>
      )}

      {listings.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 11, color: '#9a9bab', marginBottom: 2 }}>上架方案（零售平台）</div>
          {listings.map((t, i) => <TargetRow key={`${t.platform}:${t.itemId}`} t={t} isBest={i === 0} onOpen={onOpen} />)}
        </div>
      )}

      {peers.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, color: '#9a9bab', marginBottom: 2 }}>
            同为批发（别人的进货价，不扣佣金，只作对照）
          </div>
          {peers.map((t) => <TargetRow key={`${t.platform}:${t.itemId}`} t={t} isBest={false} onOpen={onOpen} />)}
        </div>
      )}

      {refs.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, color: '#8a5a00', marginBottom: 2 }}>
            市场参考价（慢慢买 / 购物党等第三方比价站展示的他人售价，不是你可在其上开店的渠道）
          </div>
          {refs.map((t) => <TargetRow key={`${t.platform}:${t.itemId}`} t={t} isBest={false} onOpen={onOpen} />)}
        </div>
      )}
    </div>
  );
}

function AssumptionPanel({ value, onChange, onClose }: { value: CompareAssumptions; onChange: (v: CompareAssumptions) => void; onClose: () => void }) {
  const mode = value.mode || 'dropship';
  const numeric: Array<{ key: keyof CompareAssumptions; label: string; hint: string; step?: number }> = [
    { key: 'shippingPerUnit', label: '发货运费 / 件', hint: mode === 'dropship' ? '代发：供应商出，一般填 0' : '列表没写运费时用这个', step: 0.5 },
    { key: 'packaging', label: '包装成本 / 件', hint: mode === 'dropship' ? '代发：供应商出，一般填 0' : '纸箱、气泡膜、胶带', step: 0.5 },
    { key: 'afterSalesRate', label: '售后计提率', hint: mode === 'dropship' ? '代发：退货按源仓库规则，一般填 0' : '按到手成本预留退换损耗', step: 0.01 },
    { key: 'targetContribution', label: '目标单件贡献', hint: '低于它判「勉强可做」', step: 1 },
  ];

  return (
    <div className="card" style={{ padding: '16px 18px', marginBottom: 16, background: '#fbfaff', border: '1px solid #e8e4ff' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <Settings2 size={15} color="#7d6bf5" />
        <strong style={{ fontSize: 14 }}>比价假设值</strong>
        <span style={{ fontSize: 11.5, color: '#9a9bab' }}>费率是假设值，不是平台实际报价</span>
        <button className="button ghost small" style={{ marginLeft: 'auto' }} onClick={onClose}><X size={14} /></button>
      </div>

      <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        {MODES.map((m) => {
          const on = mode === m.id;
          return (
            <button
              key={m.id}
              onClick={() => onChange(applyMode(m.id, value))}
              style={{
                padding: '7px 13px', borderRadius: 9, fontSize: 12.5, textAlign: 'left',
                border: `1px solid ${on ? '#c9bfff' : '#e6e7ee'}`,
                background: on ? '#f2efff' : '#fff', color: on ? '#5a4bd6' : '#6b6c80', fontWeight: on ? 600 : 400,
              }}
            >
              {m.label}
              <div style={{ fontSize: 10.5, color: on ? '#7d6bf5' : '#a3a4b5', fontWeight: 400 }}>{m.hint}</div>
            </button>
          );
        })}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 12, marginTop: 12 }}>
        {numeric.map((f) => (
          <label key={String(f.key)} style={{ display: 'block', fontSize: 11.5, color: '#6b6c80' }}>
            {f.label}
            <input
              type="number" step={f.step ?? 1} value={String(value[f.key] ?? 0)}
              onChange={(e) => onChange({ ...value, [f.key]: Number(e.target.value) })}
              style={{ display: 'block', width: '100%', marginTop: 5, padding: '7px 10px', borderRadius: 8, border: '1px solid #ddd9f5', fontSize: 13 }}
            />
            <small style={{ color: '#a3a4b5' }}>{f.hint}</small>
          </label>
        ))}
      </div>

      <div style={{ marginTop: 14 }}>
        <div style={{ fontSize: 11.5, color: '#6b6c80', marginBottom: 6 }}>平台佣金率（%）· 按成交额抽成</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {Object.entries(value.feeRates).map(([id, fee]) => {
            const rate = typeof fee === 'number' ? fee : fee?.rate;
            const verified = typeof fee === 'number' ? true : Boolean(fee?.verified);
            const parts = (typeof fee === 'object' && fee && Array.isArray(fee.parts) ? fee.parts : []) as FeeRatePart[];
            const label = platformMeta[id]?.label || id;
            return (
              <label
                key={id}
                title={feeTitle(label, parts)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 9px', borderRadius: 8, border: `1px solid ${verified ? '#e6e7ee' : '#f0d79b'}`, background: verified ? '#fff' : '#fffdf5', fontSize: 12 }}
              >
                <span style={{ color: platformMeta[id]?.color || '#7a7a8c' }}>{label}</span>
                <input
                  type="number" step={0.1} value={rate == null ? '' : String(Math.round(rate * 1000) / 10)}
                  placeholder="你填"
                  onChange={(e) =>
                    onChange({
                      ...value,
                      feeRates: { ...value.feeRates, [id]: { rate: e.target.value === '' ? null : Number(e.target.value) / 100, verified: true, parts } },
                    })
                  }
                  style={{ width: 52, padding: '3px 6px', borderRadius: 6, border: '1px solid #e6e7ee', fontSize: 12.5, textAlign: 'right' }}
                />
                <span style={{ color: '#9a9bab' }}>%</span>
                {!verified && <span title="没有核实来源" style={{ color: '#a9751a', fontSize: 11 }}>未核实</span>}
              </label>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function ComparePage({ notify }: { notify: (m: string) => void }) {
  /**
   * 从查价页点「去比价」带过来的上下文（V2 迭代 2：查价页合并了比价第一步）
   * { keyword, platforms, historyId, at } —— 10 分钟内有效，可以复用那次拉取的快照
   */
  const [carry, setCarry] = useState<{ keyword: string; platforms: string[]; historyId: string | null; fromSnapshot?: boolean } | null>(null);
  // 第 1 步默认展开；带快照进来时自动收起（V3.2 #12）
  const [stepOneOpen, setStepOneOpen] = useState(true);
  const carryKeyword = () => (carry?.keyword || '').trim();
  /** 待自动打开的快照 id：从历史快照点「去比价」时，进页面就按快照打开，不用再点一次 */
  const [autoCarry, setAutoCarry] = useState<string | null>(null);

  // 从查价页点「去比价」时，关键词放在 localStorage 里带过来，落地即可直接点拉取
  const [keyword, setKeyword] = useState(() => {
    try {
      const carried = localStorage.getItem('wfq.compare.keyword') || '';
      if (carried) localStorage.removeItem('wfq.compare.keyword');
      return carried;
    } catch {
      return '';
    }
  });
  const [selected, setSelected] = useState<string[]>(['1688', 'taobao', 'jd']);
  const [limit, setLimit] = useState(12);

  useEffect(() => {
    try {
      const raw = localStorage.getItem('wfq.compare.carry');
      if (!raw) return;
      localStorage.removeItem('wfq.compare.carry');
      const c = JSON.parse(raw) as { keyword?: string; platforms?: string[]; historyId?: string | null; fromSnapshot?: boolean; at?: number };
      if (!c || !c.at || Date.now() - c.at > 10 * 60 * 1000) return; // 过期就不认
      setCarry({
        keyword: c.keyword || '',
        platforms: Array.isArray(c.platforms) ? c.platforms : [],
        historyId: c.historyId || null,
        fromSnapshot: Boolean(c.fromSnapshot),
      });
      if (c.keyword) setKeyword(c.keyword);
      // 带了快照就不要再让人对着一张表单发呆
      if (c.historyId) setStepOneOpen(false);
      if (Array.isArray(c.platforms) && c.platforms.length) setSelected(c.platforms);
      // 有快照就直接打开，不等用户再点「复用快照」
      if (c.historyId) setAutoCarry(String(c.historyId));
    } catch {
      /* 忽略 */
    }
  }, []);
  // 1688 实测 90 秒内 3 次请求就会被要验证，所以默认只取 1 条详情；
  // 需要更准时用户自己往上调（会消耗配额）
  const [detailTop, setDetailTop] = useState(1);
  const [assumptions, setAssumptions] = useState<CompareAssumptions>(DEFAULTS);
  const [showAssumptions, setShowAssumptions] = useState(false);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');

  const [collected, setCollected] = useState<CollectResult | null>(null);
  const [report, setReport] = useState<ConfirmedReport | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [marked, setMarked] = useState<Array<{ platform: string; itemId: string; title: string }>>([]);
  const [pairCount, setPairCount] = useState(0);
  const [history, setHistory] = useState<SearchHistoryEntry[]>([]);
  const [recentOpen, setRecentOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  /** 已有人工决定 → 核对台初始勾选 */
  const [manualMap, setManualMap] = useState<Record<string, { confirmed: string[]; rejected: string[] }>>({});

  const clearTimer = useCallback(() => {
    if (timer.current) { clearInterval(timer.current); timer.current = null; }
  }, []);

  useEffect(() => {
    if (!running) { clearTimer(); return; }
    const started = Date.now();
    timer.current = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return clearTimer;
  }, [running, clearTimer]);

  useEffect(() => {
    if (!running) return;
    const poll = setInterval(async () => {
      try {
        const p = await window.electronAPI?.compareProgress?.();
        if (p?.message) setProgress(p.message);
      } catch { /* 忽略 */ }
    }, 1500);
    return () => clearInterval(poll);
  }, [running]);

  const loadManual = useCallback(async () => {
    try {
      const [res, src] = await Promise.all([
        window.electronAPI?.listMatches?.(),
        window.electronAPI?.listSources?.(),
      ]);
      const out: Record<string, { confirmed: string[]; rejected: string[] }> = {};
      let n = 0;
      for (const rec of Object.values((res?.store || {}) as Record<string, Record<string, string>>)) {
        const sk = `${rec.source_platform || '1688'}:${rec.source_item_id}`;
        if (!out[sk]) out[sk] = { confirmed: [], rejected: [] };
        const tk = `${rec.target_platform}:${rec.target_item_id}`;
        if (rec.status === 'confirmed') { out[sk].confirmed.push(tk); n += 1; }
        else if (rec.status === 'rejected') out[sk].rejected.push(tk);
      }
      setManualMap(out);
      setPairCount(n);
      setMarked((src?.items || []).map((x) => ({ platform: x.platform, itemId: x.itemId, title: x.title })));
    } catch {
      setManualMap({});
    }
  }, []);

  useEffect(() => { void loadManual(); }, [loadManual]);

  const loadHistory = useCallback(async () => {
    try {
      const rows = await window.electronAPI?.history?.list({ limit: 20 });
      setHistory(Array.isArray(rows) ? rows : []);
    } catch { setHistory([]); }
  }, []);

  useEffect(() => { void loadHistory(); }, [loadHistory]);

  /** 第 1 步：只拉候选 */
  const collect = useCallback(async (historyId?: string) => {
    const kw = keyword.trim();
    if (!kw && !historyId) { notify('请先输入关键词，或从最近搜索里挑一条'); return; }
    if (!historyId && !selected.length) { notify('至少选一个平台'); return; }
    if (!window.electronAPI?.collect) { notify('桌面核心不可用'); return; }

    setRunning(true); setError(''); setProgress(''); setElapsed(0); setReport(null);
    try {
      const res = await window.electronAPI.collect({
        keyword: kw || undefined,
        platforms: selected,
        limit,
        detailTop,
        historyId: historyId || null,
      });
      setCollected(res);
      setBoardOpen(true);
      await loadManual();
      const failed = (res.platformStatus || []).filter((p) => !p.ok);
      if (failed.length) notify(`${failed.length} 个平台没拉到数据`);
      else notify(`已拉到 ${res.candidates.sources.length} 个候选，请人工核对同款`);
    } catch (err) {
      const f = humanizeError(err);
      setError(f.reason ? `${f.title}：${f.reason}` : f.title);
    } finally {
      setRunning(false);
    }
  }, [keyword, selected, limit, detailTop, notify, loadManual]);

  // 从历史快照进来的：进页面就按快照打开（不重新拉列表）
  useEffect(() => {
    if (!autoCarry) return;
    const id = autoCarry;
    setAutoCarry(null);
    void collect(id);
  }, [autoCarry, collect]);

  /** 第 3 步：只对人工确认的配对比价 */
  const runCompare = useCallback(async () => {
    if (!collected) { notify('请先拉取候选'); return; }
    if (!marked.length) { notify('先右键把某个商品标为货源'); return; }
    if (!pairCount) { notify('还没有勾选任何对比项'); return; }
    setRunning(true); setError('');
    try {
      const res = await window.electronAPI?.compareConfirmed?.({
        keyword: collected.keyword,
        candidates: collected.candidates,
        assumptions,
        mode: assumptions.mode || 'dropship',
        historyId: collected.fromHistory,
        platformStatus: collected.platformStatus,
        timing: collected.timing,
      });
      if (!res) throw new Error('桌面核心不可用');
      setReport(res);
      setBoardOpen(false);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      setError(humanizeError(raw).title);
    } finally {
      setRunning(false);
    }
  }, [collected, marked, pairCount, assumptions, notify]);

  const markSource = useCallback(
    async (c: CompareCandidate) => {
      // 零售平台只能按自备货当进货来源：必须显式带 mode，界面还要说清风险
      const isSupply = c.platform === '1688';
      const r = await window.electronAPI?.markSource?.(c, '', { mode: isSupply ? 'dropship' : 'stock' });
      if (r && r.ok === false) {
        notify(`没标成：${r.reason}`);
        return;
      }
      await loadManual();
      notify(
        isSupply
          ? '已标为 1688 货源（一件代发）'
          : `已标为货源，按「自备货」记：${c.platform} 是零售平台，价格里含对方利润，件数要自己填`
      );
    },
    [loadManual, notify]
  );

  const unmarkSource = useCallback(async (c: { platform: string; itemId: string }) => {
    const r = await window.electronAPI?.unmarkSource?.(c.platform, c.itemId);
    await loadManual();
    notify(`已取消货源${r?.removedPairs ? `，同时清掉 ${r.removedPairs} 条配对` : ''}`);
  }, [loadManual, notify]);

  const saveMatches = useCallback(async (pairs: MatchPair[]) => {
    try {
      const r = await window.electronAPI?.saveMatches?.(pairs);
      notify(`已记录 ${r?.saved ?? 0} 对`);
      await loadManual();
    } catch (err) {
      notify(errorLine(err));
    }
  }, [loadManual, notify]);

  /** 双击缩略图：在客户端内置视窗打开（复用同一份登录态） */
  const openUrl = useCallback(async (platform: string, url: string) => {
    if (!url) { notify('该来源本次未采集链接'); return; }
    await window.electronAPI?.openInApp?.(platform, url);
  }, [notify]);

  /** 导出 Markdown + Excel（由 Python 侧 openpyxl 生成，界面只负责触发和报路径） */
  const [exporting, setExporting] = useState(false);
  const exportFiles = useCallback(async () => {
    if (!window.electronAPI?.exportCompare) { notify('桌面核心不可用'); return; }
    setExporting(true);
    try {
      const r = await window.electronAPI.exportCompare({});
      if (r?.ok) {
        notify(`已导出 Markdown + Excel：${String(r.markdown || '').split(/[\/]/).pop()}`);
      } else {
        notify(r?.message || '导出失败');
      }
    } catch (err) {
      notify(errorLine(err));
    } finally {
      setExporting(false);
    }
  }, [notify]);

  const copyShare = useCallback(async () => {
    if (!report) return;
    const lines: string[] = [`# ${report.keyword} 比价（人工确认）`];
    for (const g of report.groups) {
      lines.push('', `## ${g.title}`, `货源 ${money(g.sources[0]?.price)} → 到手成本 ${money(g.cost?.total)}`);
      for (const t of g.plans) {
        lines.push(`${t.platform} 上架 ${money(t.price)} → 单件贡献 ${money(t.contribution)}`);
      }
      for (const t of g.targets.filter((x) => x.kind === 'peer')) {
        lines.push(`同为批发 ${t.platform} ${money(t.price)}（${(t.gap ?? 0) > 0 ? '比你贵' : '比你便宜'} ${money(Math.abs(t.gap ?? 0))}）`);
      }
      for (const t of g.targets.filter((x) => x.kind === 'reference')) {
        lines.push(`市场参考 ${t.platform} ${money(t.price)}（仅供参考，不是销售渠道）`);
      }
    }
    lines.push('', '— 页面抓取值，人工确认同款，费率为假设值，单件贡献不等于净利润');
    await window.electronAPI?.copyText?.(lines.join('\n'));
    notify('已复制分享文本');
  }, [report, notify]);

  const failed = (collected?.platformStatus || []).filter((p) => !p.ok);
  const candidateCount = collected?.candidates.sources.length || 0;
  const step = report ? 3 : collected ? 2 : 1;

  return (
    <>
      <PageHeading
        eyebrow="SMART COMPARE"
        title="智能比价"
        description="先拉候选，再人工核对同款，最后算成本与贡献。顺序不能颠倒：没核对过的两条商品默认不是同款。"
        action={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {/* 一屏一个主按钮；其余收进 更多 */}
            <Btn tone="primary" loading={running} onClick={() => void collect()} disabled={!keyword.trim() && !selected.length}>
              <Play size={14} /> 拉取候选
            </Btn>
            <MenuButton
              size="sm"
              label="更多"
              actions={[
                { key: 'assumptions', label: showAssumptions ? '收起假设值' : '假设值', icon: <Settings2 size={13} />, onSelect: () => setShowAssumptions((v) => !v) },
                {
                  key: 'manager',
                  label: `确认库${marked.length || pairCount ? ` ${pairCount}` : ''}`,
                  icon: <Database size={13} />,
                  hint: '撤销标记',
                  onSelect: () => setManagerOpen((v) => !v),
                },
                {
                  key: 'export',
                  label: exporting ? '导出中…' : '导出文件',
                  icon: <Download size={13} />,
                  hint: 'MD+Excel',
                  disabled: exporting || !pairCount || !marked.length,
                  onSelect: () => void exportFiles(),
                },
                { key: 'share', label: '复制分享', icon: <Copy size={13} />, disabled: !report, onSelect: () => void copyShare() },
              ]}
            />
          </div>
        }
      />

      <Steps done={[!!collected, pairCount > 0, !!report]} running={step - 1} />

      {showAssumptions && (
        <AssumptionPanel value={assumptions} onChange={setAssumptions} onClose={() => setShowAssumptions(false)} />
      )}

      {/* 第 1 步：带快照进来时默认折叠（V3.2 #12），避免一进来就是一张表单 */}
      <div className="card" style={{ padding: stepOneOpen ? '20px 22px' : '12px 16px', marginBottom: 14, background: 'linear-gradient(135deg,#faf9ff 0%,#ffffff 55%)', border: '1px solid #e8e4ff' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: stepOneOpen ? 12 : 0, cursor: 'pointer' }} onClick={() => setStepOneOpen((v) => !v)}>
          <Play size={16} color="#7d6bf5" />
          <strong style={{ fontSize: 15 }}>第 1 步 · 搜索候选</strong>
          <span style={{ fontSize: 12, color: '#9a9bab' }}>
            {stepOneOpen
              ? '只收集商品，不猜同款'
              : carryKeyword()
                ? `已带入「${carryKeyword()}」${carry?.platforms.length ? ` · ${carry.platforms.length} 个平台` : ''} —— 点这里展开重新搜`
                : '点这里展开'}
          </span>
          <span style={{ marginLeft: 'auto', fontSize: 12, color: '#9a9bab' }}>{stepOneOpen ? '收起' : '展开'}</span>
        </div>
        {!stepOneOpen && null}
        {stepOneOpen && (
        <>

        {carry && (
          <div
            style={{
              display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
              padding: '8px 12px', marginBottom: 12, borderRadius: 10,
              background: '#f3f1ff', border: '1px solid #e2ddff', color: '#4b3fd0', fontSize: 12.5,
            }}
          >
            <span style={{ flex: 1, minWidth: 240 }}>
              已从查价页带过来：关键词「{carry.keyword || '未填'}」· {carry.platforms.length} 个平台
              {carry.historyId
                ? carry.fromSnapshot
                  ? ' · 正在按这份历史快照打开（不会重新搜）'
                  : ' · 可以复用刚才那份快照，不重新抓列表'
                : ' · 需要重新拉一次'}
            </span>
            <button
              className="button primary small"
              style={{ fontSize: 12 }}
              onClick={() => {
                const id = carry.historyId || undefined;
                setCarry(null);
                void collect(id);
              }}
              disabled={running}
            >
              {carry.historyId ? '再次打开快照' : '拉取候选'}
            </button>
            <button className="button ghost small" style={{ fontSize: 12 }} onClick={() => setCarry(null)}>
              忽略
            </button>
          </div>
        )}

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            // 带快照进来时回车不重拉（V3.2 #12）：要么先清掉 carry，要么点按钮
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              if (carry?.historyId) {
                notify('已带了一份快照：要重新搜请先点「重新搜索」按钮');
                return;
              }
              void collect();
            }}
            placeholder="输入商品关键词，例如：电动饮水抽水器"
            className="input"
            style={{ flex: 1, minWidth: 260, padding: '12px 15px', borderRadius: 10, border: '1.5px solid #dcd6ff', fontSize: 14.5, background: '#fff' }}
          />
          <button className="button primary" onClick={() => void collect()} disabled={running}
            style={{ padding: '11px 22px', fontSize: 14, borderRadius: 10, whiteSpace: 'nowrap' }}>
            {running ? <RefreshCw size={15} className="spin" /> : <Play size={15} />}
            {running ? `拉取中…（${elapsed}s）` : '拉取候选'}
          </button>
          <button
            className="button secondary"
            onClick={() => { setRecentOpen((v) => !v); if (!recentOpen) void loadHistory(); }}
            title="复用工作台抓过的快照，不重新拉列表"
            style={{ padding: '11px 16px', fontSize: 13, borderRadius: 10, whiteSpace: 'nowrap' }}
          >
            <History size={14} /> 最近搜索
            {history.length > 0 && <span style={{ marginLeft: 4, color: '#9a9bab' }}>{history.length}</span>}
            {recentOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <span style={{ fontSize: 12.5, color: '#6b6c80' }}>平台</span>
          {FETCHABLE_PLATFORMS.map((id) => {
            const on = selected.includes(id);
            return (
              <label key={id} onClick={() => setSelected((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 8,
                  fontSize: 12, cursor: 'pointer', border: `1px solid ${on ? '#c9bfff' : '#e6e7ee'}`,
                  background: on ? '#f2efff' : '#fff', color: on ? '#5a4bd6' : '#8a8b9c',
                }}>
                <input type="checkbox" checked={on} readOnly style={{ display: 'none' }} />
                {platformMeta[id]?.label || id}
              </label>
            );
          })}
          <button className="button ghost small" style={{ fontSize: 11.5, color: '#7d6bf5' }}
            onClick={() => setSelected(selected.length === FETCHABLE_PLATFORMS.length ? ['1688'] : [...FETCHABLE_PLATFORMS])}>
            {selected.length === FETCHABLE_PLATFORMS.length ? '全不选' : '全选'}
          </button>

          <span style={{ display: 'inline-flex', gap: 6, marginLeft: 6 }}>
            {MODES.map((m) => {
              const on = (assumptions.mode || 'dropship') === m.id;
              return (
                <button key={m.id} onClick={() => setAssumptions((a) => applyMode(m.id, a))} title={m.hint}
                  style={{
                    padding: '4px 10px', borderRadius: 8, fontSize: 11.5,
                    border: `1px solid ${on ? '#c9bfff' : '#e6e7ee'}`,
                    background: on ? '#f2efff' : '#fff', color: on ? '#5a4bd6' : '#8a8b9c', fontWeight: on ? 600 : 400,
                  }}>
                  {m.label}
                </button>
              );
            })}
          </span>

          {collected?.quota && (
            <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 11, color: '#8a8b9c' }}>
              {Object.entries(collected.quota)
                .filter(([id]) => selected.includes(id))
                .map(([id, q]) => {
                  const sq: QuotaRow = q.search || { used: 0, limit: 0, remaining: 0, resetInSeconds: 0 };
                  const dq: QuotaRow = q.detail || { used: 0, limit: 0, remaining: 0, resetInSeconds: 0 };
                  const tight = (sq.remaining ?? 9) <= 1 || (dq.remaining ?? 9) <= 1;
                  return (
                    <span
                      key={id}
                      title={`${platformMeta[id]?.label || id} 本小时配额：搜索 ${sq.used}/${sq.limit}，详情 ${dq.used}/${dq.limit}。该平台按请求次数限流，加大间隔无效。`}
                      style={{
                        padding: '1px 6px', borderRadius: 5, whiteSpace: 'nowrap',
                        color: tight ? '#b3261e' : '#6b6c80',
                        background: tight ? '#fdecea' : '#f2f2f7',
                      }}
                    >
                      {platformMeta[id]?.label || id} 搜{sq.remaining ?? '—'}/详{dq.remaining ?? '—'}
                    </span>
                  );
                })}
            </span>
          )}

          <span style={{ marginLeft: 'auto', display: 'flex', gap: 12, fontSize: 12, color: '#8a8b9c' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              列表条数
              <input type="number" min={5} max={40} value={limit} onChange={(e) => setLimit(Number(e.target.value))}
                style={{ width: 54, padding: '4px 7px', borderRadius: 7, border: '1px solid #e6e7ee', fontSize: 12 }} />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5 }} title="取几条 1688 详情拿确切 SKU 价。每多一条都消耗配额：1688 实测 90 秒内 3 次就会被要验证，所以默认只取 1 条">
              详情条数
              <input type="number" min={0} max={8} value={detailTop} onChange={(e) => setDetailTop(Number(e.target.value))}
                style={{ width: 46, padding: '4px 7px', borderRadius: 7, border: '1px solid #e6e7ee', fontSize: 12 }} />
            </label>
          </span>
        </div>

        {recentOpen && (
          <div style={{ marginTop: 12, borderTop: '1px solid #eee9ff', paddingTop: 10 }}>
            <div style={{ fontSize: 11.5, color: '#9a9bab', marginBottom: 6 }}>
              复用工作台抓过的快照（不重新拉列表，货源详情仍会核对）
            </div>
            {history.length === 0 ? (
              <div style={{ fontSize: 12, color: '#9a9bab', padding: '6px 0' }}>还没有搜索记录。</div>
            ) : (
              <div style={{ maxHeight: 220, overflowY: 'auto' }}>
                {history.map((h) => (
                  <div
                    key={h.id}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 10, padding: '7px 8px',
                      fontSize: 12, borderRadius: 7,
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = '#f7f5ff'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                  >
                    <span style={{ minWidth: 126, color: '#9a9bab', fontSize: 11 }}>
                      {new Date(h.observedAt).toLocaleString('zh-CN', { hour12: false })}
                    </span>
                    <span style={{ fontWeight: 600, minWidth: 96 }}>{h.keyword}</span>
                    <span style={{ color: '#8a8b9c', fontSize: 11 }}>
                      {(h.platforms || []).length} 平台 · {h.totalCount} 条
                    </span>
                    <button
                      className="button secondary small"
                      style={{ marginLeft: 'auto', fontSize: 11 }}
                      disabled={running}
                      onClick={() => { setRecentOpen(false); void collect(h.id); }}
                    >
                      <Play size={11} /> 拉这份
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {running && <div style={{ marginTop: 10, fontSize: 12, color: '#7d6bf5' }}>{progress || '正在搜索…'}</div>}
        </>
        )}
      </div>

      {error && (
        <div className="card" style={{ padding: 14, marginBottom: 14, border: '1px solid #f5c6c2', background: '#fdf3f2' }}>
          <strong style={{ color: '#b3261e', fontSize: 13 }}>出错了</strong>
          <div style={{ fontSize: 12.5, color: '#7a3b36', marginTop: 4 }}>{error}</div>
        </div>
      )}

      {failed.length > 0 && (
        <div className="card" style={{ padding: 12, marginBottom: 14, background: '#fff8e6', border: '1px solid #f2e0b0' }}>
          <div style={{ fontSize: 12.5, color: '#8a5a00', fontWeight: 600 }}>
            <ShieldAlert size={13} style={{ verticalAlign: -2 }} /> {failed.length} 个平台没拉到数据
          </div>
          {failed.map((f) => (
            <div key={f.platform} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: '#8a5a00', marginTop: 3 }}>
              <span style={{ flex: '1 1 320px', minWidth: 0 }}>
                {platformMeta[f.platform]?.label || f.platform}：{f.error || '未知原因'}
                {f.guard === 'throttled' ? ` → 限频，等 ${f.retryAfterSeconds || 60} 秒` : ''}
                {f.guard === 'quota' ? ` → 本小时配额用完（该平台按次数限流，加大间隔无效），约 ${Math.ceil((f.retryAfterSeconds || 60) / 60)} 分钟后恢复` : ''}
                {f.needsVerification ? ' → 手动滑一下验证，再点右边「重新搜索」' : ''}
              </span>
              {(f.needsVerification || f.guard === 'permission_denied' || f.guard === 'needs-login') && (
                <button
                  className="button secondary small"
                  style={{ fontSize: 11, whiteSpace: 'nowrap' }}
                  onClick={() => void window.electronAPI?.openPlatformWindow?.(f.platform)}
                >
                  打开内置视窗过验证
                </button>
              )}
            </div>
          ))}
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button className="button secondary small" style={{ fontSize: 11.5 }} onClick={() => void collect()} disabled={running}>
              重新搜索
            </button>
            <span style={{ fontSize: 11, color: '#a08a4a', alignSelf: 'center' }}>
              少一个平台就少一批对照 —— 但流程不用等它：可以先从已拉到的平台标货源
            </span>
          </div>
        </div>
      )}

      {/* 第 2 步 */}
      {collected && (
        <div className="card" style={{ padding: '12px 16px', marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 14, whiteSpace: 'nowrap' }}>第 2 步 · 人工核对</strong>
            <span style={{ fontSize: 12, color: '#6b6c80', whiteSpace: 'nowrap' }}>
              候选 {candidateCount} · 货源 <b>{marked.length}</b> · 对比项 <b>{pairCount}</b>
            </span>
            <button
              className="button tinted small"
              onClick={() => setBoardOpen((v) => !v)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' }}
            >
              <Link2 size={13} />
              {boardOpen ? '收起核对台' : '打开核对台'}
              {boardOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            <button
              className="button primary small"
              onClick={() => void runCompare()}
              disabled={running || !marked.length || !pairCount}
              title={!marked.length ? '先右键把某个商品标为货源' : !pairCount ? '先勾选对比项' : '对确认过的配对算成本与贡献'}
              style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}
            >
              <Play size={13} /> 第 3 步 · 开始比价
            </button>
          </div>
          {(!marked.length || !pairCount) && (
            <div style={{ marginTop: 8, fontSize: 11.5, color: '#8a5a00' }}>
              {!marked.length
                ? `还没有货源：在核对台里右键任意商品标为货源。` +
                  (!collected?.candidates?.sources?.some((c) => c.platform === '1688')
                    ? '1688 这批没拉到 —— 可以先用淘宝/京东的条目当货源，成本按列表价估算（组卡片会标注「列表约价」）。'
                    : '可以是 1688，也可以是别的平台，甚至是另一个 1688 offer。')
                : '已标货源，但还没勾对比项：在核对台右侧勾选与它同款的商品。'}
            </div>
          )}
        </div>
      )}

      {managerOpen && (
        <MatchManager
          onChanged={() => void loadManual()}
          onClose={() => setManagerOpen(false)}
        />
      )}

      {boardOpen && collected && (
        <MatchBoard
          candidates={collected.candidates}
          markedSources={marked}
          existing={manualMap}
          onMarkSource={(c) => void markSource(c)}
          onUnmarkSource={(c) => void unmarkSource(c)}
          onSave={(pairs) => void saveMatches(pairs)}
          onClose={() => setBoardOpen(false)}
          onOpenUrl={(p, u) => void openUrl(p, u)}
        />
      )}

      {/* 第 3 步 */}
      {report && (
        <>
          <div className="card" style={{ padding: '12px 16px', marginBottom: 12, overflow: 'hidden' }}>
            <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'baseline', fontSize: 13, minWidth: 0 }}>
              <strong style={{ fontSize: 15 }}>第 3 步 · 比价结果</strong>
              <span style={{ color: '#6b6c80' }}>{report.summary.groupCount} 个货源组</span>
              <span style={{ color: '#6b6c80' }}>
                保守口径下 <b style={{ color: '#127a45' }}>{report.summary.conservativePositiveCount}</b> 组有空间
              </span>
              <span style={{ color: '#9a9bab' }}>{report.summary.targetCount} 个对比项</span>
              {report.awaitingTargets ? (
                <span style={{ color: '#8a5a00' }}>其中 {report.awaitingTargets} 个货源还没勾对比项</span>
              ) : null}
              {report.observedAt && (
                <span style={{ marginLeft: 'auto', fontSize: 11.5, color: '#9a9bab' }}>
                  {report.fromHistory ? '历史快照 ' : '页面抓取值 '}
                  {new Date(report.observedAt).toLocaleString('zh-CN', { hour12: false })}
                </span>
              )}
            </div>
          </div>

          {report.groups.map((g) => (
            <GroupCard key={g.sourceKey} g={g} target={assumptions.targetContribution} onOpen={openUrl} />
          ))}

          <div className="card" style={{ padding: '12px 16px', background: '#fbfbfd' }}>
            <div style={{ fontSize: 11.5, color: '#8a8b9c', lineHeight: 1.9 }}>
              {(report.caveats || []).map((c) => <div key={c}>— {c}</div>)}
            </div>
          </div>
        </>
      )}

      {!collected && (
        <div className="card" style={{ padding: 28, textAlign: 'center' }}>
          <Info size={24} color="#b8b9c6" />
          <h3 style={{ fontSize: 14.5, margin: '10px 0 6px' }}>先拉取候选</h3>
          <p style={{ fontSize: 12.5, color: '#8a8b9c', lineHeight: 1.8 }}>
            拉回来之后，在核对台里右键标货源、勾对比项，再点「开始比价」。<br />
            没核对过的商品不参与比价 —— 它们默认就不是同款。
          </p>
        </div>
      )}
    </>
  );
}
