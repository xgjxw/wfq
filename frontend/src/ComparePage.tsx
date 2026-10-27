import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight, ChevronDown, ChevronRight, Copy, History, Info, Link2, Play, RefreshCw,
  Settings2, ShieldAlert, Sparkles, X,
} from 'lucide-react';
import { Badge, PageHeading, Platform } from './components';
import { MatchBoard, type MatchPair } from './MatchBoard';
import { FETCHABLE_PLATFORMS, platforms as platformMeta } from './domain';
import type { BusinessMode, CompareAssumptions, CompareGroup, ComparePlan, CompareReport, SearchHistoryEntry } from './domain';

/**
 * 智能比价页
 *
 * 只负责渲染：分组、成本、方案、判定全在 desktop/compare.cjs。
 * 界面与 CLI 消费同一份 payload，不允许在这里重算价格。
 */

const MODES: Array<{ id: BusinessMode; label: string; hint: string }> = [
  { id: 'dropship', label: '一件代发（零货源）', hint: '供应商直接发货：运费、包装不计入成本' },
  { id: 'stock', label: '自己囤货发货', hint: '自己压货自己发：运费、包装都算成本' },
];

const DEFAULTS: CompareAssumptions = {
  mode: 'dropship',
  feeRates: { taobao: 0.06, jd: 0.08, pdd: 0.01, douyin: 0.05, gwdang: 0.06, manmanbuy: 0.06 },
  packaging: 0,
  afterSalesRate: 0,
  shippingPerUnit: 0,
  targetContribution: 5,
};

/** 切换业务模式时把运费/包装换成对应预设，其它假设保留 */
function applyMode(mode: BusinessMode, a: CompareAssumptions): CompareAssumptions {
  return mode === 'dropship'
    ? { ...a, mode, shippingPerUnit: 0, packaging: 0, afterSalesRate: 0 }
    : { ...a, mode, shippingPerUnit: 5, packaging: 1, afterSalesRate: 0.07 };
}

const SOURCE_PLATFORMS = ['1688'];

function money(v: number | null | undefined) {
  if (v == null || Number.isNaN(v)) return '价格未知';
  return `¥${v}`;
}

function pct(v: number) {
  return `${(v * 100).toFixed(v * 100 % 1 === 0 ? 0 : 1)}%`;
}

const VERDICT: Record<string, { label: string; tone: string; color: string; bg: string }> = {
  recommended: { label: '★ 推荐', tone: 'green', color: '#127a45', bg: '#eafaf1' },
  possible: { label: '△ 勉强可做', tone: 'amber', color: '#8a5a00', bg: '#fff8e6' },
  no_margin: { label: '不建议', tone: 'neutral', color: '#8a8b9c', bg: '#f4f4f7' },
};

const CONFIDENCE: Record<string, { label: string; color: string; bg: string }> = {
  confirmed: { label: '人工确认 ✓✓', color: '#0f5132', bg: '#d7f5e3' },
  strong: { label: 'strong ✓', color: '#127a45', bg: '#eafaf1' },
  weak: { label: 'weak ~', color: '#8a5a00', bg: '#fff8e6' },
  conflict: { label: 'conflict ✗', color: '#b3261e', bg: '#fdecea' },
};

/** 假设值面板：费率和成本口径都能改，改完立即重算（不发请求，只重渲染） */
function AssumptionPanel({
  value, onChange, onClose,
}: { value: CompareAssumptions; onChange: (v: CompareAssumptions) => void; onClose: () => void }) {
  const mode = value.mode || 'dropship';
  const numeric: Array<{ key: keyof CompareAssumptions; label: string; hint: string; step?: number }> = [
    { key: 'shippingPerUnit', label: '发货运费 / 件', hint: mode === 'dropship' ? '零货源：供应商出，一般填 0' : '列表没写运费时用这个', step: 0.5 },
    { key: 'packaging', label: '包装成本 / 件', hint: mode === 'dropship' ? '零货源：供应商出，一般填 0' : '纸箱、气泡膜、胶带', step: 0.5 },
    {
      key: 'afterSalesRate',
      label: '售后计提率',
      hint: mode === 'dropship' ? '代发：退货按源仓库规则，损耗不由你承担，一般填 0' : '按到手成本比例预留退换货损耗',
      step: 0.01,
    },
    { key: 'targetContribution', label: '目标单件贡献', hint: '低于它判「勉强可做」', step: 1 },
  ];

  return (
    <div className="card" style={{ padding: '16px 18px', marginBottom: 16, background: '#fbfaff', border: '1px solid #e8e4ff' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <Settings2 size={15} color="#7d6bf5" />
        <strong style={{ fontSize: 14 }}>比价假设值</strong>
        <span style={{ fontSize: 11.5, color: '#9a9bab' }}>费率是假设值，不是平台实际报价</span>
        <button className="button ghost small" style={{ marginLeft: 'auto' }} onClick={onClose}>
          <X size={14} />
        </button>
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
                background: on ? '#f2efff' : '#fff',
                color: on ? '#5a4bd6' : '#6b6c80', fontWeight: on ? 600 : 400,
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
              type="number"
              step={f.step ?? 1}
              value={String(value[f.key] ?? 0)}
              onChange={(e) => onChange({ ...value, [f.key]: Number(e.target.value) })}
              style={{ display: 'block', width: '100%', marginTop: 5, padding: '7px 10px', borderRadius: 8, border: '1px solid #ddd9f5', fontSize: 13 }}
            />
            <small style={{ color: '#a3a4b5' }}>{f.hint}</small>
          </label>
        ))}
      </div>

      <div style={{ marginTop: 14 }}>
        <div style={{ fontSize: 11.5, color: '#6b6c80', marginBottom: 2 }}>
          平台佣金率（%）—— 按成交额抽成，零货源生意里这是最大的固定成本
        </div>
        <div style={{ fontSize: 10.5, color: '#a3a4b5', marginBottom: 8 }}>
          实际费率按类目不同，请以平台后台为准
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {Object.entries(value.feeRates).map(([id, rate]) => (
            <label
              key={id}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 9px',
                borderRadius: 8, border: '1px solid #e6e7ee', background: '#fff', fontSize: 12,
              }}
            >
              <span style={{ color: platformMeta[id]?.color || '#7a7a8c' }}>{platformMeta[id]?.label || id}</span>
              <input
                type="number"
                step={0.5}
                value={String(Math.round(rate * 1000) / 10)}
                onChange={(e) =>
                  onChange({ ...value, feeRates: { ...value.feeRates, [id]: Number(e.target.value) / 100 } })
                }
                style={{ width: 52, padding: '3px 6px', borderRadius: 6, border: '1px solid #e6e7ee', fontSize: 12.5, textAlign: 'right' }}
              />
              <span style={{ color: '#9a9bab' }}>%</span>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 三档情景条：保守 / 中性 / 乐观 */
function ScenarioBars({ plan, target }: { plan: ComparePlan; target: number }) {
  const rows = [
    { ...plan.scenarios.conservative, title: '保守 P25' },
    { ...plan.scenarios.neutral, title: '中性中位' },
    { ...plan.scenarios.optimistic, title: '乐观 P75' },
  ];
  const max = Math.max(...rows.map((r) => Math.abs(r.contribution)), target, 1);

  return (
    <div style={{ display: 'grid', gap: 5, marginTop: 8 }}>
      {rows.map((r) => {
        const positive = r.contribution >= 0;
        const width = Math.min(100, (Math.abs(r.contribution) / max) * 100);
        return (
          <div key={r.title} style={{ display: 'grid', gridTemplateColumns: '78px 62px 1fr 96px', gap: 8, alignItems: 'center', fontSize: 11.5 }}>
            <span style={{ color: '#9a9bab' }}>{r.title}</span>
            <span style={{ color: '#6b6c80' }}>{money(r.price)}</span>
            <div style={{ height: 6, borderRadius: 3, background: '#eeeff4', overflow: 'hidden' }}>
              <div style={{ width: `${width}%`, height: '100%', borderRadius: 3, background: positive ? '#5b8def' : '#e07a75' }} />
            </div>
            <span style={{ textAlign: 'right', fontWeight: 600, color: positive ? '#16213e' : '#b3261e' }}>
              {r.contribution >= 0 ? '' : '-'}{money(Math.abs(r.contribution))}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function PlanRow({ plan, isBest, target, onEditAssumptions }: { plan: ComparePlan; isBest: boolean; target: number; onEditAssumptions: () => void }) {
  const [open, setOpen] = useState(isBest);
  const v = VERDICT[plan.verdict] || VERDICT.no_margin;

  return (
    <div style={{ borderTop: '1px solid #f2f3f5', padding: '10px 0' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <button
          className="button ghost small"
          onClick={() => setOpen((v2) => !v2)}
          style={{ padding: 0, minWidth: 16, color: '#9a9bab' }}
          aria-label={open ? '收起' : '展开'}
        >
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </button>
        <Platform name={plan.platform} />
        <span style={{ padding: '2px 8px', borderRadius: 6, fontSize: 11.5, fontWeight: 600, color: v.color, background: v.bg }}>{v.label}</span>
        <span style={{ fontSize: 12.5, color: '#6b6c80' }}>
          保本价 <b>{money(plan.breakeven)}</b> · 达目标需 {money(plan.targetPrice)}
        </span>
        <button
          className="button ghost small"
          title="点这里调整佣金率"
          onClick={onEditAssumptions}
          style={{ padding: '1px 6px', fontSize: 11.5, color: '#7d6bf5', border: '1px dashed #d5caff', borderRadius: 6 }}
        >
          佣金 {pct(plan.feeRate)} ✎
        </button>
        {plan.band.spread != null && plan.band.spread >= 2 ? (
          <span style={{ marginLeft: 'auto', fontSize: 11.5, color: '#8a5a00' }}>
            <ShieldAlert size={12} style={{ verticalAlign: -2 }} /> 倍差 {plan.band.spread}×
          </span>
        ) : null}
      </div>

      {open && (
        <>
          <ScenarioBars plan={plan} target={target} />
          <div style={{ display: 'flex', gap: 14, marginTop: 8, fontSize: 11.5, color: '#9a9bab', flexWrap: 'wrap' }}>
            <span>
              零售分位 {plan.band.p25} / {plan.band.median} / {plan.band.p75}（{plan.band.n} 条，{plan.band.low}~{plan.band.high}）
            </span>
            {plan.band.spread != null && plan.band.spread >= 2 && <span>档位很杂</span>}
          </div>
        </>
      )}
    </div>
  );
}

function GroupCard({ group, index, target, onOpenItem, onEditAssumptions }: {
  group: CompareGroup;
  index: number;
  target: number;
  onOpenItem: (platform: string, itemId: string, url?: string | null) => void;
  onEditAssumptions: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const conf = CONFIDENCE[group.level] || CONFIDENCE.weak;
  const best = group.best;
  const source = group.sources[0];
  const restCount = Math.max(0, (group.plans || []).length - 1);

  return (
    <div className="card" style={{ padding: '16px 18px', marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <span style={{ fontSize: 12, color: '#b8b9c6', paddingTop: 2, minWidth: 18 }}>{index + 1}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, color: '#16213e', lineHeight: 1.5 }}>{group.title}</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ padding: '2px 7px', borderRadius: 6, fontSize: 11, fontWeight: 600, color: conf.color, background: conf.bg }}>{conf.label}</span>
            <span style={{ fontSize: 11.5, color: '#9a9bab' }}>
              {(group.reasons || []).slice(0, 2).join(' · ') || '未核同款'}
            </span>
          </div>
        </div>
        {best && (
          <div style={{ textAlign: 'right', flexShrink: 0 }}>
            <div style={{ fontSize: 11, color: '#9a9bab' }}>单件贡献（保守）</div>
            <div style={{ fontSize: 19, fontWeight: 700, color: best.conservativeContribution > 0 ? '#127a45' : '#9a9bab', lineHeight: 1.2 }}>
              {best.conservativeContribution > 0 ? '' : '-'}{money(Math.abs(best.conservativeContribution))}
            </div>
          </div>
        )}
      </div>

      {/* 货源与成本 */}
      <div style={{ display: 'flex', gap: 18, marginTop: 12, flexWrap: 'wrap', fontSize: 12.5, color: '#4a4b5c' }}>
        <div>
          <div style={{ fontSize: 11, color: '#9a9bab', marginBottom: 3 }}>货源（1688 详情 SKU 价）</div>
          <div>
            <b style={{ fontSize: 14 }}>{money(source.price)}</b>
            {source.specName ? <span style={{ color: '#8a8b9c' }}> · {source.specName}</span> : null}
            {source.priceSource === 'list-approx' && <span style={{ color: '#8a5a00', fontSize: 11 }}>（列表约价，未取详情）</span>}
          </div>
          <div style={{ fontSize: 11, color: '#9a9bab', marginTop: 2 }}>
            {[source.moq != null ? `起批 ${source.moq} 件` : null, source.stock != null ? `库存 ${source.stock}` : null]
              .filter(Boolean).join(' · ')}
          </div>
        </div>

        {group.cost && (
          <div>
            <div style={{ fontSize: 11, color: '#9a9bab', marginBottom: 3 }}>
              到手成本
              <span
                title="售后计提 = 到手成本 × 售后计提率，用来预留退换货损耗；费率在「假设值」里改"
                style={{ marginLeft: 4, cursor: 'help', borderBottom: '1px dotted #c8c9d4' }}
              >
                含售后计提
              </span>
            </div>
            <div><b style={{ fontSize: 14 }}>{money(group.cost.total)}</b></div>
            <div style={{ fontSize: 11, color: '#9a9bab', marginTop: 2 }}>
              {[
                `${group.cost.purchase} 采购`,
                group.cost.shipping ? `${group.cost.shipping} 运费` : null,
                group.cost.packaging ? `${group.cost.packaging} 包装` : null,
                group.cost.afterSales
                  ? `${group.cost.afterSales} 售后计提${group.cost.afterSalesRate != null ? ` ${Math.round(group.cost.afterSalesRate * 1000) / 10}%` : ''}`
                  : null,
              ].filter(Boolean).join(' + ')}
              {group.cost.mode === 'dropship' && (
                <span>
                  {' · '}
                  {group.cost.shipping
                    ? '代发：运费按页面标注计，包装与售后未计'
                    : '代发：运费/包装/售后未计'}
                </span>
              )}
            </div>
          </div>
        )}

        <div style={{ marginLeft: 'auto', alignSelf: 'flex-end' }}>
          <button className="button ghost small" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '只看最优' : `展开全部 ${(group.plans || []).length} 个平台`}
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        </div>
      </div>

      {/* 方案 */}
      <div style={{ marginTop: 10 }}>
        {(group.plans || []).slice(0, expanded ? undefined : 1).map((plan, i) => (
          <PlanRow key={plan.platform} plan={plan} isBest={i === 0} target={target} onEditAssumptions={onEditAssumptions} />
        ))}
        {!expanded && restCount > 0 && (
          <div style={{ fontSize: 11.5, color: '#9a9bab', paddingLeft: 26, marginTop: 2 }}>
            还有 {restCount} 个平台{group.plans.some((p) => p.verdict !== 'no_margin') ? '' : '（均无空间）'}
          </div>
        )}
      </div>

      {/* 货源链接 */}
      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        {group.sources.slice(0, 3).map((s) => (
          <button
            key={`${s.itemId}-${s.specName}`}
            className="button ghost small"
            onClick={() => onOpenItem(s.platform, s.itemId, s.url)}
            style={{ fontSize: 11.5 }}
          >
            <ArrowUpRight size={12} /> {s.specName || s.itemId}
          </button>
        ))}
        {group.sources.length > 3 && (
          <span style={{ fontSize: 11.5, color: '#9a9bab', alignSelf: 'center' }}>另有 {group.sources.length - 3} 档</span>
        )}
      </div>
    </div>
  );
}

export function ComparePage({ notify }: { notify: (m: string) => void }) {
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<string[]>(['1688', 'taobao', 'jd', 'gwdang']);
  const [limit, setLimit] = useState(12);
  const [detailTop, setDetailTop] = useState(3);
  const [assumptions, setAssumptions] = useState<CompareAssumptions>(DEFAULTS);
  const [showAssumptions, setShowAssumptions] = useState(false);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [progress, setProgress] = useState('');
  const [report, setReport] = useState<CompareReport | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  /** 已有人工决定，传给核对台做初始勾选 */
  const [manualMap, setManualMap] = useState<Record<string, { confirmed: string[]; rejected: string[] }>>({});
  const [error, setError] = useState('');
  const [history, setHistory] = useState<SearchHistoryEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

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
      } catch { /* 忽略轮询失败 */ }
    }, 1500);
    return () => clearInterval(poll);
  }, [running]);

  const loadHistory = useCallback(async () => {
    try {
      const rows = await window.electronAPI?.history?.list({ limit: 20 });
      setHistory(Array.isArray(rows) ? rows : []);
    } catch {
      setHistory([]);
    }
  }, []);

  useEffect(() => { void loadHistory(); }, [loadHistory]);

  const loadManual = useCallback(async () => {
    try {
      const res = await window.electronAPI?.listMatches?.();
      const out: Record<string, { confirmed: string[]; rejected: string[] }> = {};
      for (const rec of Object.values((res?.store || {}) as Record<string, Record<string, string>>)) {
        const sk = `${rec.source_platform || '1688'}:${rec.source_item_id}`;
        if (!out[sk]) out[sk] = { confirmed: [], rejected: [] };
        const tk = `${rec.target_platform}:${rec.target_item_id}`;
        if (rec.status === 'confirmed') out[sk].confirmed.push(tk);
        else if (rec.status === 'rejected') out[sk].rejected.push(tk);
      }
      setManualMap(out);
    } catch {
      setManualMap({});
    }
  }, []);

  useEffect(() => { void loadManual(); }, [loadManual]);

  /** 保存人工决定后本地重算：不重新抓，直接拿同一份候选再跑一遍 */
  const saveMatches = useCallback(async (pairs: MatchPair[]) => {
    try {
      const r = await window.electronAPI?.saveMatches?.(pairs);
      notify(`已记录 ${r?.saved ?? 0} 对同款`);
      await loadManual();
      setBoardOpen(false);
      // 用同一批候选重算（不联网）；核心会读人工库覆盖规则
      const last = report;
      if (last?.keyword) {
        const fresh = await window.electronAPI?.compare?.({
          keyword: last.keyword,
          platforms: last.platforms,
          limit,
          detailTop: 0,
          assumptions,
          historyId: last.fromHistory || null,
          mode: assumptions.mode || 'dropship',
        });
        if (fresh) setReport(fresh as CompareReport);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存失败');
    }
  }, [loadManual, notify, report, limit, detailTop, assumptions]);

  const toggle = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const run = useCallback(async (historyId?: string) => {
    const kw = keyword.trim();
    if (!kw && !historyId) { notify('请先输入关键词，或从最近搜索里挑一条'); return; }
    if (!historyId && !selected.length) { notify('至少选一个平台'); return; }
    if (!window.electronAPI?.compare) { notify('桌面核心不可用：请用客户端打开本页'); return; }

    setRunning(true);
    setError('');
    setProgress('');
    setElapsed(0);
    try {
      const result = await window.electronAPI.compare({
        keyword: kw || undefined,
        platforms: selected,
        limit,
        detailTop,
        assumptions,
        historyId: historyId || null,
        mode: assumptions.mode || 'dropship',
      });
      setReport(result as CompareReport);
      if (!result.groups?.length) {
        const failed = (result.platformStatus || []).filter((p) => !p.ok);
        notify(failed.length ? `${failed.length} 个平台没拉到数据，结论会偏` : '没归到同款组，换个词或加平台');
      }
    } catch (err) {
      // Electron 会给 IPC 错误加一层 "Error invoking remote method 'x': Error: " 前缀，
      // 直接展示给用户没法看，剥掉
      const raw = err instanceof Error ? err.message : String(err);
      setError(raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, ''));
    } finally {
      setRunning(false);
    }
  }, [keyword, selected, limit, detailTop, assumptions, notify]);

  const openItem = useCallback(async (platform: string, itemId: string, url?: string | null) => {
    if (!url) { notify('该来源本次未采集链接'); return; }
    await window.electronAPI?.openInApp?.(platform, url);
  }, [notify]);

  const copyShare = useCallback(async () => {
    if (!report) return;
    const lines: string[] = [`# ${report.keyword} 比价（未核同款）`];
    for (const g of report.groups) {
      const best = g.best;
      if (!best || best.conservativeContribution <= 0) continue;
      lines.push('', `## ${g.title}`, `货源 1688 ${money(g.sources[0].price)} → 成本 ${money(g.cost?.total)}`);
      lines.push(`推荐 ${best.platform} 保守 ${money(best.scenarios.conservative.price)} → 单件贡献 ${money(best.conservativeContribution)}`);
      lines.push(`保本价 ${money(best.breakeven)}`);
    }
    lines.push('', '— 页面抓取值，未核同款，费率是假设值，单件贡献不等于净利润');
    await window.electronAPI?.copyText?.(lines.join('\n'));
    notify('已复制分享文本');
  }, [report, notify]);

  const failed = useMemo(
    () => (report?.platformStatus || []).filter((p) => !p.ok),
    [report]
  );

  const summary = report?.summary;

  return (
    <>
      <PageHeading
        eyebrow="SMART COMPARE"
        title="智能比价"
        description="聚合同款、核算到手成本、给出上架方案。货源用 1688 详情 SKU 价，零售用列表到手价，分组是粗筛不是同款判定。"
        action={
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="button secondary small" onClick={() => setShowAssumptions((v) => !v)}>
              <Settings2 size={15} /> 假设值
            </button>
            <button
              className="button secondary small"
              onClick={() => { void loadManual(); setBoardOpen((v) => !v); }}
              disabled={!report?.candidates?.sources?.length}
              title="左右对照看图和链接，人工勾选同款；确认结果会记住，下次同 SKU 自动命中"
            >
              <Link2 size={15} /> 人工核对同款
            </button>
            <button className="button secondary small" onClick={() => void copyShare()} disabled={!report}>
              <Copy size={15} /> 复制分享
            </button>
          </div>
        }
      />

      {showAssumptions && (
        <AssumptionPanel value={assumptions} onChange={setAssumptions} onClose={() => setShowAssumptions(false)} />
      )}

      {/* 发起比价 */}
      <div
        className="card"
        style={{ padding: '22px 24px', marginBottom: 16, background: 'linear-gradient(135deg,#faf9ff 0%,#ffffff 55%)', border: '1px solid #e8e4ff' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
          <Sparkles size={16} color="#7d6bf5" />
          <strong style={{ fontSize: 15.5 }}>发起一次比价</strong>
          <span style={{ fontSize: 12, color: '#9a9bab' }}>
            选平台 → 输关键词 → 回车。货源会逐条取详情，每条约等 20 秒
          </span>
        </div>

        <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 14, flexWrap: 'wrap' }}>
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void run()}
            placeholder="输入商品关键词，例如：电动饮水抽水器 / 保温杯"
            className="input"
            style={{ flex: 1, minWidth: 280, padding: '13px 16px', borderRadius: 10, border: '1.5px solid #dcd6ff', fontSize: 15, background: '#fff' }}
          />
          <button
            className="button primary"
            onClick={() => void run()}
            disabled={running}
            style={{ padding: '12px 26px', fontSize: 14.5, borderRadius: 10, whiteSpace: 'nowrap' }}
          >
            {running ? <RefreshCw size={16} className="spin" /> : <Play size={16} />}
            {running ? `比价中…（${elapsed}s）` : '开始比价'}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12.5, color: '#6b6c80' }}>平台</span>
          {FETCHABLE_PLATFORMS.map((id) => {
            const on = selected.includes(id);
            const isSource = SOURCE_PLATFORMS.includes(id);
            return (
              <label
                key={id}
                onClick={() => toggle(id)}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 11px',
                  borderRadius: 8, fontSize: 12.5, cursor: 'pointer',
                  border: `1px solid ${on ? '#c9bfff' : '#e6e7ee'}`,
                  background: on ? '#f2efff' : '#fff',
                  color: on ? '#5a4bd6' : '#8a8b9c',
                }}
              >
                <input type="checkbox" checked={on} readOnly style={{ display: 'none' }} />
                {platformMeta[id]?.label || id}
                {isSource && <span style={{ fontSize: 10, color: '#d96a23', background: '#fff0e3', padding: '0 4px', borderRadius: 4 }}>货源</span>}
              </label>
            );
          })}

          <button
            className="button ghost small"
            style={{ fontSize: 11.5, color: '#7d6bf5' }}
            onClick={() => setSelected(selected.length === FETCHABLE_PLATFORMS.length ? ['1688'] : [...FETCHABLE_PLATFORMS])}
          >
            {selected.length === FETCHABLE_PLATFORMS.length ? '全不选' : '全选'}
          </button>

          <span style={{ display: 'inline-flex', gap: 6, marginLeft: 10 }}>
            {MODES.map((m) => {
              const on = (assumptions.mode || 'dropship') === m.id;
              return (
                <button
                  key={m.id}
                  onClick={() => setAssumptions((a) => applyMode(m.id, a))}
                  title={m.hint}
                  style={{
                    padding: '4px 10px', borderRadius: 8, fontSize: 11.5,
                    border: `1px solid ${on ? '#c9bfff' : '#e6e7ee'}`,
                    background: on ? '#f2efff' : '#fff', color: on ? '#5a4bd6' : '#8a8b9c',
                    fontWeight: on ? 600 : 400,
                  }}
                >
                  {m.label}
                </button>
              );
            })}
          </span>

          <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12, fontSize: 12, color: '#8a8b9c' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              列表条数
              <input
                type="number" min={5} max={40} value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
                style={{ width: 56, padding: '4px 7px', borderRadius: 7, border: '1px solid #e6e7ee', fontSize: 12 }}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5 }} title="取几条 1688 详情拿确切 SKU 价，每条约 +20 秒">
              详情条数
              <input
                type="number" min={0} max={8} value={detailTop}
                onChange={(e) => setDetailTop(Number(e.target.value))}
                style={{ width: 48, padding: '4px 7px', borderRadius: 7, border: '1px solid #e6e7ee', fontSize: 12 }}
              />
            </label>
          </span>
        </div>

        {running && (
          <div style={{ marginTop: 12, fontSize: 12, color: '#7d6bf5' }}>
            {progress || '正在拉取列表…'}
            {detailTop > 0 && <span style={{ color: '#9a9bab' }}>（货源详情每条约 20 秒，可在「假设值」里把详情条数调 0 跳过）</span>}
          </div>
        )}
      </div>

      {/* 最近搜索：直接复用工作台抓过的快照，不用重新拉 */}
      <div className="card" style={{ padding: 0, marginBottom: 16, overflow: 'hidden' }}>
        <button
          className="button ghost"
          onClick={() => { setRecentOpen((v) => !v); if (!recentOpen) void loadHistory(); }}
          style={{ width: '100%', justifyContent: 'flex-start', gap: 8, padding: '12px 16px', borderRadius: 0, fontSize: 13 }}
        >
          <History size={15} color="#7d6bf5" />
          <strong style={{ fontSize: 13.5 }}>最近搜索</strong>
          <span style={{ fontSize: 11.5, color: '#9a9bab', fontWeight: 400 }}>
            复用工作台抓过的快照，不重新拉列表（货源详情仍会核对）
          </span>
          <span style={{ marginLeft: 'auto', color: '#b8b9c6' }}>
            {recentOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </span>
        </button>

        {recentOpen && (
          <div style={{ borderTop: '1px solid #f2f3f5' }}>
            {history.length === 0 ? (
              <div style={{ padding: '14px 16px', fontSize: 12.5, color: '#9a9bab' }}>
                还没有搜索记录。去「平台工作台」拉一次，或在上方直接比价。
              </div>
            ) : (
              history.map((h, i) => (
                <div
                  key={h.id}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 10, padding: '9px 16px',
                    borderTop: i ? '1px solid #f7f7fa' : 'none', fontSize: 12.5,
                  }}
                >
                  <span style={{ minWidth: 132, color: '#9a9bab', fontSize: 11.5 }}>
                    {new Date(h.observedAt).toLocaleString('zh-CN', { hour12: false })}
                  </span>
                  <span style={{ fontWeight: 600, minWidth: 110 }}>{h.keyword}</span>
                  <span style={{ color: '#8a8b9c', fontSize: 11.5 }}>
                    {(h.platforms || []).length} 平台 · {h.totalCount} 条
                  </span>
                  <button
                    className="button secondary small"
                    style={{ marginLeft: 'auto', fontSize: 11.5 }}
                    disabled={running}
                    onClick={() => { setRecentOpen(false); void run(h.id); }}
                  >
                    <Play size={12} /> 用这份比价
                  </button>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {boardOpen && report?.candidates && (
        <MatchBoard
          candidates={report.candidates}
          existing={manualMap}
          onSave={(pairs) => void saveMatches(pairs)}
          onClose={() => setBoardOpen(false)}
        />
      )}

      {error && (
        <div className="card" style={{ padding: 16, marginBottom: 14, border: '1px solid #f5c6c2', background: '#fdf3f2' }}>
          <strong style={{ color: '#b3261e', fontSize: 13 }}>比价失败</strong>
          <div style={{ fontSize: 12.5, color: '#7a3b36', marginTop: 4 }}>{error}</div>
        </div>
      )}

      {/* 结果 */}
      {report && (
        <>
          <div className="card" style={{ padding: '14px 18px', marginBottom: 14 }}>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'baseline', fontSize: 13 }}>
              <strong style={{ fontSize: 15 }}>{report.keyword}</strong>
              <span style={{ color: '#6b6c80' }}>{summary?.groupCount ?? 0} 个同款组</span>
              <span style={{ color: '#6b6c80' }}>
                保守口径下 <b style={{ color: '#127a45' }}>{summary?.conservativePositiveCount ?? 0}</b> 组有空间
                {summary?.recommendedCount ? `（${summary.recommendedCount} 组达到目标贡献）` : ''}
              </span>
              {report.timing && (
                <span style={{ color: '#9a9bab', fontSize: 12 }}>
                  总耗时 {(report.timing.totalMs / 1000).toFixed(1)}s（列表 {(report.timing.listMs / 1000).toFixed(1)}s
                  + 详情 {(report.timing.detailMs / 1000).toFixed(1)}s
                  {report.timing.detailCached ? `，${report.timing.detailCached} 个命中缓存` : ''}）
                </span>
              )}
              {report.observedAt && (
                <span style={{ marginLeft: 'auto', fontSize: 11.5, color: '#9a9bab' }}>
                  {report.fromHistory ? '历史快照 ' : '页面抓取值 '}
                  {new Date(report.observedAt).toLocaleString('zh-CN', { hour12: false })}
                </span>
              )}
            </div>

            {failed.length > 0 && (
              <div style={{ marginTop: 10, padding: '9px 12px', borderRadius: 8, background: '#fff8e6', border: '1px solid #f2e0b0' }}>
                <div style={{ fontSize: 12.5, color: '#8a5a00', fontWeight: 600 }}>
                  <ShieldAlert size={13} style={{ verticalAlign: -2 }} /> {failed.length} 个平台没拉到数据，结论会偏
                </div>
                {failed.map((f) => (
                  <div key={f.platform} style={{ fontSize: 11.5, color: '#8a5a00', marginTop: 2 }}>
                    {platformMeta[f.platform]?.label || f.platform}：{f.error || '未知原因'}
                    {f.needsVerification ? ' → 需要你在内置视窗里过验证，60 秒后再跑' : ''}
                    {f.guard === 'throttled' ? ` → 限频，等 ${f.retryAfterSeconds || 60} 秒` : ''}
                  </div>
                ))}
              </div>
            )}
          </div>

          {report.groups.length === 0 ? (
            <div className="card" style={{ padding: 30, textAlign: 'center' }}>
              <Info size={26} color="#b8b9c6" />
              <h3 style={{ fontSize: 15, margin: '10px 0 6px' }}>没有能归组的商品</h3>
              <p style={{ fontSize: 12.5, color: '#8a8b9c' }}>
                {!report.sourceCount
                  ? '没有 1688 货源数据，无法比价。'
                  : !report.retailCount
                    ? `有 ${report.sourceCount} 条货源，但零售平台全部失败。`
                    : `货源 ${report.sourceCount} 条、零售 ${report.retailCount} 条，但没归到同一组 —— 品类跨度大或标题差异过大。`}
              </p>
            </div>
          ) : (
            report.groups.map((g, i) => (
              <GroupCard
                key={g.groupId}
                group={g}
                index={i}
                target={assumptions.targetContribution}
                onOpenItem={openItem}
                onEditAssumptions={() => setShowAssumptions(true)}
              />
            ))
          )}

          <div className="card" style={{ padding: '14px 18px', marginTop: 6, background: '#fbfbfd' }}>
            <div style={{ fontSize: 11.5, color: '#8a8b9c', lineHeight: 1.9 }}>
              {(report.caveats || []).map((c) => (
                <div key={c}>— {c}</div>
              ))}
            </div>
          </div>
        </>
      )}
    </>
  );
}
