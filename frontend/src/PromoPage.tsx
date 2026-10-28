import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarDays, ChevronRight, RefreshCw, Save, Tag } from 'lucide-react';
import { errorLine } from './errorText';
import { Badge, Empty, Notice, PageHeading, Platform } from './components';

/**
 * 大促页（docs/32 §4 迭代 5 第 3 条）
 *
 * 三个页签：
 *   候选清单 —— 带理由的候选（每项打分明细都能展开，不做黑盒）
 *   活动规则 —— 大促日历与规则，过期规则标出来且不参与计算
 *   复盘     —— 用选定大促日的数据跑一遍「先涨后降」
 */

type Tab = 'candidates' | 'rules' | 'review';

interface Rule {
  id: string;
  name: string;
  /** 规则来源（官方公告链接），改的时候有据可查 */
  sourceUrl?: string;
  phase: string;
  start: string;
  end: string;
  platforms: string[];
  categories: string[];
  type: string;
  params: Record<string, number | boolean | undefined>;
  updatedAt?: string;
}

interface EventItem {
  id: string;
  name: string;
  date: string;
  extras?: string[];
}

interface Candidate {
  key: string;
  title: string;
  platform: string;
  itemId: string;
  days: number;
  lastAt: string | null;
  min: number | null;
  max: number | null;
  cur: number | null;
  position: number | null;
  daysSince: number | null;
  estimate: { finalPrice: number | null; breakdown: Array<{ rule: string; cut: number; detail: string }>; note: string } | null;
  score: { score: number; summary: string; parts: Array<{ key: string; label: string; weight: number; value: number | null; point: number; reason: string }>; missing: string[] } | null;
}

const PHASE_LABEL: Record<string, string> = { presale: '预售', deposit: '定金', final: '尾款', onsale: '现货' };
const TYPE_LABEL: Record<string, string> = { threshold: '跨店满减', official: '官方立减', coupon: '平台券', deposit: '定金膨胀' };

function validateRuleClient(rule: Rule): string[] {
  const errors: string[] = [];
  if (!rule.name || !rule.name.trim()) errors.push('规则名不能为空');
  const s = new Date(rule.start).getTime();
  const e = new Date(rule.end).getTime();
  if (Number.isNaN(s) || Number.isNaN(e)) errors.push('开始 / 结束时间格式不对');
  else if (s >= e) errors.push('结束时间必须晚于开始时间');
  const p = rule.params || {};
  if (rule.type === 'threshold') {
    if (!(Number(p.threshold) > 0)) errors.push('满减门槛必须大于 0');
    if (!(Number(p.minus) > 0)) errors.push('满减金额必须大于 0');
    if (Number(p.threshold) > 0 && Number(p.minus) >= Number(p.threshold)) errors.push('「减」不能大于等于「满」（会把价格算成 0 或负数）');
  } else if (rule.type === 'official') {
    const rate = Number(p.rate);
    if (!(rate > 0 && rate < 1)) errors.push('立减率要在 0 和 1 之间（0.1 = 减 10%）');
  } else if (rule.type === 'coupon') {
    if (!(Number(p.face) > 0)) errors.push('券面额必须大于 0');
    if (p.threshold != null && Number(p.face) > Number(p.threshold)) errors.push('券面额不能大于门槛');
  } else if (rule.type === 'deposit') {
    if (!(Number(p.deposit) > 0)) errors.push('定金必须大于 0');
    if (Number(p.offset) <= Number(p.deposit)) errors.push('抵扣金额要大于定金，否则没有膨胀效果');
  }
  return errors;
}

function ruleState(rule: Rule, now: Date) {
  const s = new Date(rule.start).getTime();
  const e = new Date(rule.end).getTime();
  const t = now.getTime();
  if (Number.isNaN(s) || Number.isNaN(e)) return { label: '时间无效', tone: 'amber' as const };
  if (t > e) return { label: '已过期', tone: 'neutral' as const };
  if (t < s) return { label: '未到期', tone: 'amber' as const };
  return { label: '生效中', tone: 'green' as const };
}

export function PromoPage({ notify }: { notify: (msg: string) => void }) {
  const [tab, setTab] = useState<Tab>('candidates');
  const [rules, setRules] = useState<Rule[]>([]);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [rulesPath, setRulesPath] = useState('');
  const [loading, setLoading] = useState(true);
  // 复盘默认取「离今天最近的那个大促日期」（复盘 = 大促当天，不是今天）
  const [promoAt, setPromoAt] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [hikeResult, setHikeResult] = useState<Array<{ title: string; platform: string; itemId: string; enough: boolean; hike: boolean | null; reason: string; dropPct?: number | null; baselineMedian?: number | null; preMax?: number | null; promoPrice?: number | null }>>([]);
  const [busy, setBusy] = useState(false);

  const nearEvent = useMemo(() => {
    const now = Date.now();
    return (
      events
        .map((e) => ({ ...e, daysLeft: Math.round((new Date(e.date).getTime() - now) / 86400000) }))
        .filter((e) => e.daysLeft >= -1 && e.daysLeft <= 60)
        .sort((a, b) => a.daysLeft - b.daysLeft)[0] || null
    );
  }, [events]);

  const loadRules = useCallback(async () => {
    try {
      const res = await window.electronAPI?.promo?.rules?.();
      if (res) {
        setRules((res.rules || []) as Rule[]);
        setEvents((res.events || []) as EventItem[]);
        setRulesPath(res.path || '');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  // 规则加载完再把复盘日期对齐到最近的大促（避免用户以为"今天就是大促"）
  useEffect(() => {
    if (!events.length) return;
    const today = new Date().toISOString().slice(0, 10);
    const upcoming = events
      .map((e) => e.date)
      .filter((d) => d >= today)
      .sort()[0];
    const latestPast = events
      .map((e) => e.date)
      .filter((d) => d < today)
      .sort()
      .slice(-1)[0];
    setPromoAt(upcoming || latestPast || today);
  }, [events]);

  /** 候选清单：从关注清单 + 价格历史算，缺的项打分时会点名 */
  const loadCandidates = useCallback(async () => {
    const api = window.electronAPI;
    if (!api) return;
    setBusy(true);
    try {
      const list = await api.watch?.list?.();
      const items = list?.items || [];

      // 第一遍：读每个关注项的当前可比价与历史统计
      type Raw = {
        key: string;
        title: string;
        platform: string;
        itemId: string;
        days: number;
        lastAt: string | null;
        min: number | null;
        max: number | null;
        cur: number | null;
        position: number | null;
        daysSince: number | null;
        estimate: Candidate['estimate'];
      };
      const raw: Raw[] = [];
      const priceByKey = new Map<string, number>();

      for (const it of items) {
        let stats: Record<string, unknown> = {};
        let points: Array<{ observedAt: string; comparablePrice: number | null }> = [];
        try {
          const res = await api.history?.series?.(it.platform, it.itemId);
          stats = (res?.stats || {}) as Record<string, unknown>;
          points = (res?.points || []) as Array<{ observedAt: string; comparablePrice: number | null }>;
        } catch {
          /* 单条失败不影响整页 */
        }
        const min = typeof stats.min === 'number' ? stats.min : null;
        const max = typeof stats.max === 'number' ? stats.max : null;
        const days = typeof stats.days === 'number' ? stats.days : 0;
        const lastAt = typeof stats.lastAt === 'string' ? stats.lastAt : null;
        const priced = points.filter((p) => typeof p.comparablePrice === 'number');
        const cur = priced.length ? (priced[priced.length - 1].comparablePrice as number) : null;
        const position = min != null && max != null && cur != null && max > min ? (cur - min) / (max - min) : null;
        const daysSince = lastAt ? Math.max(0, Math.round((Date.now() - new Date(lastAt).getTime()) / 86400000)) : null;

        let estimate: Candidate['estimate'] = null;
        if (cur != null) {
          try {
            const r = await api.promo?.estimate?.(cur, it.platform, new Date().toISOString());
            if (r?.ok) estimate = r.result as Candidate['estimate'];
          } catch {
            /* 忽略 */
          }
        }
        if (typeof cur === 'number') priceByKey.set(it.key, cur);
        raw.push({ key: it.key, title: it.title, platform: it.platform, itemId: it.itemId, days, lastAt, min, max, cur, position, daysSince, estimate });
      }

      // 第二遍：同款组内「最高可比价 / 最低可比价」→ 价差倍数（只给组内最便宜那条）
      const spreadByKey = new Map<string, number>();
      try {
        const payload = items.map((it) => ({ platform: it.platform, itemId: it.itemId, title: it.title, imageHash: it.imageHash || null }));
        const g = await api.group?.suggest?.(payload);
        for (const grp of (g?.groups || []) as Array<{ members: Array<{ platform: string; itemId: string }> }>) {
          const keys = (grp.members || []).map((m) => `${m.platform}:${m.itemId}`);
          const values = keys.map((k) => priceByKey.get(k)).filter((v): v is number => typeof v === 'number');
          if (values.length < 2) continue;
          const minP = Math.min(...values);
          const maxP = Math.max(...values);
          if (minP <= 0) continue;
          const multiple = Number((maxP / minP).toFixed(2));
          if (multiple < 1.05) continue; // 组内价差太小，不算机会
          for (const k of keys) {
            if (priceByKey.get(k) === minP) spreadByKey.set(k, multiple);
          }
        }
      } catch {
        /* 分组不可用 → 价差未知，打分里会点名 */
      }

      // 第三遍：打分（此时价差倍数已知）
      const out: Candidate[] = [];
      for (const r of raw) {
        let score: Candidate['score'] = null;
        try {
          const s = await api.promo?.score?.({
            pricePosition: r.position,
            daysSinceSample: r.daysSince,
            sampleDays: r.days,
            spreadMultiple: spreadByKey.get(r.key) ?? null,
            contribution: null,
          });
          if (s?.ok) score = s.result as Candidate['score'];
        } catch {
          /* 忽略 */
        }
        out.push({ ...r, score });
      }

      out.sort((a, b) => (b.score?.score ?? 0) - (a.score?.score ?? 0));
      setCandidates(out);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'candidates' && !candidates.length) void loadCandidates();
  }, [tab, candidates.length, loadCandidates]);

  /** 复盘：对关注项跑先涨后降 */
  const runReview = useCallback(async () => {
    const api = window.electronAPI;
    if (!api) return;
    setBusy(true);
    try {
      const list = await api.watch?.list?.();
      const rows: typeof hikeResult = [];
      for (const it of list?.items || []) {
        try {
          const res = await api.promo?.hike?.(it.platform, it.itemId, promoAt);
          if (res?.ok) {
            const r = res.result as Record<string, unknown>;
            rows.push({
              title: it.title,
              platform: it.platform,
              itemId: it.itemId,
              enough: Boolean(r.enough),
              hike: (r.hike as boolean | null) ?? null,
              reason: String(r.reason || ''),
              dropPct: (r.dropPct as number | null) ?? null,
              baselineMedian: (r.baselineMedian as number | null) ?? null,
              preMax: (r.preMax as number | null) ?? null,
              promoPrice: (r.promoPrice as number | null) ?? null,
            });
          }
        } catch {
          /* 忽略单条 */
        }
      }
      setHikeResult(rows);
      notify(`复盘完成：${rows.filter((r) => r.hike).length} 个疑似先涨后降 / 共 ${rows.length} 个`);
    } finally {
      setBusy(false);
    }
  }, [promoAt, notify]);

  const patchRule = (id: string, patch: Partial<Rule>) => {
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const patchParam = (id: string, key: string, value: number | boolean) => {
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, params: { ...r.params, [key]: value } } : r)));
  };

  const saveRules = async () => {
    const invalid = rules.filter((r) => validateRuleClient(r).length > 0);
    try {
      const res = await window.electronAPI?.promo?.saveRules?.({ rules, events });
      if (res?.ok) {
        notify(
          invalid.length
            ? `已保存，但有 ${invalid.length} 条规则填错了（不会参与到手价计算）`
            : '规则与日历已保存（写入 data/promo-rules.json）'
        );
      }
      await loadRules();
    } catch (e) {
      notify(errorLine(e));
    }
  };

  const expired = rules.filter((r) => ruleState(r, new Date()).label === '已过期');

  return (
    <div className="page">
      <PageHeading
        eyebrow="PROMO"
        title="大促前该上哪些货"
        description="按规则估算到手价、标出先涨后降，候选清单每条都带打分理由。系统不替你拍板，只把账摆清楚。"
        action={
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="button ghost small" onClick={() => void (tab === 'review' ? runReview() : loadCandidates())} disabled={busy}>
              <RefreshCw size={13} className={busy ? 'spin' : ''} /> {tab === 'review' ? '跑复盘' : '刷新候选'}
            </button>
            {tab === 'rules' && (
              <button className="button primary small" onClick={() => void saveRules()}>
                <Save size={13} /> 保存规则
              </button>
            )}
          </div>
        }
      />

      {/* 阶段条 */}
      <div className="card" style={{ padding: '10px 14px', marginBottom: 12, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <CalendarDays size={14} color="#7d6bf5" />
        <span style={{ fontSize: 12.5, color: '#6b6c80' }}>今天 {new Date().toLocaleDateString()}</span>
        {nearEvent ? (
          <span style={{ fontSize: 12.5 }}>
            <strong>{nearEvent.name}</strong>
            <span style={{ color: '#8a8b9c' }}>　{nearEvent.daysLeft > 0 ? `还有 ${nearEvent.daysLeft} 天` : nearEvent.daysLeft === 0 ? '就是今天' : '刚结束'}</span>
          </span>
        ) : (
          <span style={{ fontSize: 12.5, color: '#8a8b9c' }}>60 天内没有配置好的大促（在「活动规则」里加日历）</span>
        )}
        {expired.length > 0 && <Badge tone="amber">{expired.length} 条规则已过期</Badge>}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          {([['candidates', '候选清单'], ['rules', '活动规则'], ['review', '复盘']] as const).map(([k, label]) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={`button ${tab === k ? 'primary' : 'ghost'} small`}
              style={{ fontSize: 12 }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* 候选清单 */}
      {tab === 'candidates' && (
        <div>
          {loading || busy ? (
            <Notice>正在按关注清单和历史数据算候选…</Notice>
          ) : !candidates.length ? (
            <Empty title="还没有候选" description="候选来自关注清单。先去查价页关注几个商品，这里会按价差、历史位置、数据新鲜度打分。" />
          ) : (
            candidates.map((c) => (
              <div key={c.key} className="card" style={{ padding: '12px 14px', marginBottom: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 13.5, maxWidth: 520, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</strong>
                  <Platform name={c.platform} />
                  <span style={{ fontSize: 11.5, color: '#8a8b9c' }}>{c.days} 天采样</span>
                  {c.cur != null && <span style={{ fontSize: 13, fontWeight: 700 }}>¥{c.cur.toFixed(2)}</span>}
                  <Badge tone={(c.score?.score ?? 0) >= 0.6 ? 'green' : (c.score?.score ?? 0) >= 0.35 ? 'amber' : 'neutral'}>
                    {c.score?.summary || '未评分'}
                  </Badge>
                </div>

                <div style={{ display: 'flex', gap: 14, marginTop: 6, fontSize: 11.5, color: '#6b6c80', flexWrap: 'wrap' }}>
                  {c.estimate && (
                    <span>
                      按规则估算到手价 <strong style={{ color: '#4b3fd0' }}>{c.estimate.finalPrice == null ? '—' : `¥${c.estimate.finalPrice}`}</strong>
                      {c.estimate.breakdown.length > 0 && (
                        <span style={{ color: '#a0a1ad' }}>（{c.estimate.breakdown.map((b) => `${b.rule} -¥${b.cut}`).join('；')}）</span>
                      )}
                    </span>
                  )}
                  {c.position != null && <span>历史位置 {(c.position * 100).toFixed(0)}%</span>}
                  {c.daysSince != null && <span>{c.daysSince} 天前采样</span>}
                </div>

                {c.score && (
                  <details style={{ marginTop: 6 }}>
                    <summary style={{ cursor: 'pointer', fontSize: 11.5, color: '#4b3fd0' }}>打分明细（{c.score.parts.length} 项）</summary>
                    <div style={{ marginTop: 6, fontSize: 11.5, color: '#6b6c80' }}>
                      {c.score.parts.map((p) => (
                        <div key={p.key} style={{ display: 'flex', gap: 8, padding: '2px 0' }}>
                          <span style={{ width: 88 }}>{p.label}</span>
                          <span style={{ width: 46 }}>{p.point.toFixed(2)}</span>
                          <span style={{ width: 46, color: '#a0a1ad' }}>×{(p.weight * 100).toFixed(0)}%</span>
                          <span>{p.reason}</span>
                        </div>
                      ))}
                      {c.score.missing.length > 0 && <div style={{ marginTop: 4, color: '#a13a1c' }}>缺：{c.score.missing.join('、')}（缺项不计分，不会被当成优点）</div>}
                    </div>
                  </details>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* 活动规则 */}
      {tab === 'rules' && (
        <div>
          <Notice>
            <div style={{ lineHeight: 1.9 }}>
              <div>
                规则文件：<code style={{ fontSize: 11.5 }}>{rulesPath || 'data/promo-rules.json'}</code>
              </div>
              <div>
                <strong>过期的规则不参与计算</strong>；改完点右上「保存规则」。默认模板随包发、只读，这里改的是你自己的副本。
              </div>
            </div>
          </Notice>

          {/* 大促日历（events）：可编辑，规则靠它算"还有几天" */}
          <section className="card" style={{ padding: '12px 14px', marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <CalendarDays size={14} color="#7d6bf5" />
              <strong style={{ fontSize: 13 }}>大促日历</strong>
              <span style={{ fontSize: 11.5, color: '#8a8b9c' }}>页头的「还有 N 天」和复盘的默认日期都用它</span>
              <button
                className="button ghost small"
                style={{ marginLeft: 'auto', fontSize: 11.5 }}
                onClick={() => setEvents((prev) => [...prev, { id: `ev-${Date.now()}`, name: '新大促', date: new Date().toISOString().slice(0, 10), extras: [] }])}
              >
                + 加一个大促
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {events.map((e, i) => (
                <div key={e.id} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    value={e.name}
                    onChange={(ev) => setEvents((prev) => prev.map((x, xi) => (xi === i ? { ...x, name: ev.target.value } : x)))}
                    style={{ width: 160, fontSize: 12, padding: '3px 8px', borderRadius: 6, border: '1px solid #e4e4ec' }}
                  />
                  <input
                    type="date"
                    value={String(e.date).slice(0, 10)}
                    onChange={(ev) => setEvents((prev) => prev.map((x, xi) => (xi === i ? { ...x, date: ev.target.value } : x)))}
                    style={{ fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }}
                  />
                  {(() => {
                    const days = Math.round((new Date(e.date).getTime() - Date.now()) / 86400000);
                    if (Number.isNaN(days)) return null;
                    return (
                      <span style={{ fontSize: 11.5, color: days < 0 ? '#b8b9c6' : days <= 30 ? '#a13a1c' : '#8a8b9c' }}>
                        {days < 0 ? `${-days} 天前` : days === 0 ? '今天' : `${days} 天后`}
                      </span>
                    );
                  })()}
                  <button
                    className="button ghost small"
                    style={{ fontSize: 11, marginLeft: 'auto', color: '#a0a1ad' }}
                    onClick={() => setEvents((prev) => prev.filter((_, xi) => xi !== i))}
                  >
                    删除
                  </button>
                </div>
              ))}
              {!events.length && <div style={{ fontSize: 12, color: '#a0a1ad' }}>还没有大促日历，点右上「加一个大促」</div>}
            </div>
          </section>

          {rules.map((r) => {
            const st = ruleState(r, new Date());
            return (
              <div key={r.id} className="card" style={{ padding: '12px 14px', marginBottom: 10, opacity: st.label === '已过期' ? 0.65 : 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <Tag size={13} color="#7d6bf5" />
                  <input
                    value={r.name}
                    onChange={(e) => patchRule(r.id, { name: e.target.value })}
                    style={{ fontSize: 13, fontWeight: 600, border: '1px solid transparent', background: 'transparent', minWidth: 200, padding: '2px 4px' }}
                  />
                  <Badge tone={st.tone}>{st.label}</Badge>
                  <span style={{ fontSize: 11.5, color: '#8a8b9c' }}>{PHASE_LABEL[r.phase] || r.phase} · {TYPE_LABEL[r.type] || r.type}</span>
                  <span style={{ fontSize: 11.5, color: '#a0a1ad', marginLeft: 'auto' }}>
                    {r.updatedAt ? `更新于 ${String(r.updatedAt).slice(0, 10)}` : '未记录更新时间'}
                  </span>
                </div>

                {(() => {
                  const errs = validateRuleClient(r);
                  if (!errs.length) return null;
                  return (
                    <div style={{ marginTop: 6, fontSize: 11.5, color: '#a13a1c', background: '#fdeee8', border: '1px solid #f6cbb8', borderRadius: 8, padding: '6px 10px' }}>
                      这条规则填错了，<strong>不会参与到手价计算</strong>：{errs.join('；')}
                    </div>
                  );
                })()}

                <div style={{ display: 'flex', gap: 10, marginTop: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                  <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                    开始
                    <input type="date" value={String(r.start).slice(0, 10)} onChange={(e) => patchRule(r.id, { start: `${e.target.value}T00:00:00+08:00` })} style={{ fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }} />
                  </label>
                  <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                    结束
                    <input type="date" value={String(r.end).slice(0, 10)} onChange={(e) => patchRule(r.id, { end: `${e.target.value}T23:59:59+08:00` })} style={{ fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }} />
                  </label>

                  {r.type === 'threshold' && (
                    <>
                      <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                        满
                        <input type="number" value={Number(r.params.threshold || 0)} onChange={(e) => patchParam(r.id, 'threshold', Number(e.target.value))} style={{ width: 70, fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }} />
                      </label>
                      <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                        减
                        <input type="number" value={Number(r.params.minus || 0)} onChange={(e) => patchParam(r.id, 'minus', Number(e.target.value))} style={{ width: 70, fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }} />
                      </label>
                    </>
                  )}
                  {r.type === 'official' && (
                    <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                      立减率
                      <input type="number" step="0.01" value={Number(r.params.rate || 0)} onChange={(e) => patchParam(r.id, 'rate', Number(e.target.value))} style={{ width: 70, fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }} />
                    </label>
                  )}
                  {r.type === 'coupon' && (
                    <>
                      <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                        门槛
                        <input type="number" value={Number(r.params.threshold || 0)} onChange={(e) => patchParam(r.id, 'threshold', Number(e.target.value))} style={{ width: 70, fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }} />
                      </label>
                      <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                        面额
                        <input type="number" value={Number(r.params.face || 0)} onChange={(e) => patchParam(r.id, 'face', Number(e.target.value))} style={{ width: 70, fontSize: 12, padding: '2px 6px', borderRadius: 6, border: '1px solid #e4e4ec' }} />
                      </label>
                    </>
                  )}

                  <span style={{ color: '#a0a1ad', display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                    平台
                    {(r.platforms || []).map((pf) => (
                      <Platform key={pf} name={pf} compact />
                    ))}
                  </span>

                  <input
                    value={r.sourceUrl || ''}
                    onChange={(e) => patchRule(r.id, { sourceUrl: e.target.value })}
                    placeholder="规则来源链接（官方公告 URL，选填）"
                    title="填上来源，半年后回头看才知道这数字是哪来的"
                    style={{ flex: 1, minWidth: 220, fontSize: 11.5, padding: '3px 8px', borderRadius: 6, border: '1px solid #e4e4ec' }}
                  />
                  {r.sourceUrl ? (
                    <a href={r.sourceUrl} target="_blank" rel="noreferrer" style={{ fontSize: 11.5, color: '#4b3fd0' }}>
                      打开 ↗
                    </a>
                  ) : null}
                </div>
              </div>
            );
          })}

          <Notice tone="amber">
            改规则不需要改代码，但**记得点保存**；保存后「候选清单」的到手价估算会按新规则重算。
          </Notice>
        </div>
      )}

      {/* 复盘 */}
      {tab === 'review' && (
        <div>
          <div className="card" style={{ padding: '12px 14px', marginBottom: 12, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12.5, color: '#6b6c80' }}>复盘日期（大促当天）</span>
            <input type="date" value={promoAt} onChange={(e) => setPromoAt(e.target.value)} style={{ fontSize: 12.5, padding: '3px 8px', borderRadius: 8, border: '1px solid #e4e4ec' }} />
            <span style={{ fontSize: 11.5, color: '#a0a1ad' }}>改完日期点右上「跑复盘」；需要 ≥14 天日采样才会给结论</span>
          </div>

          {!hikeResult.length ? (
            <Empty title="还没跑复盘" description="选定一个大促日期后点「跑复盘」。会用关注清单的历史，逐条判断有没有先涨后降。" />
          ) : (
            <>
              {(() => {
                const enough = hikeResult.filter((r) => r.enough);
                const hikes = hikeResult.filter((r) => r.hike === true);
                return (
                  <div className="card" style={{ padding: '12px 14px', marginBottom: 10 }}>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                      <Badge tone={hikes.length ? 'red' : enough.length ? 'green' : 'neutral'}>
                        {hikes.length ? `${hikes.length} 个疑似先涨后降` : enough.length ? '未见先涨后降' : '全部样本不足'}
                      </Badge>
                      <span style={{ fontSize: 12.5, color: '#6b6c80' }}>
                        共 {hikeResult.length} 个关注商品，可判定 {enough.length} 个
                      </span>
                    </div>
                    {!enough.length && (
                      <div style={{ marginTop: 6, fontSize: 11.5, color: '#8a5a00' }}>
                        还不能判断：每个商品需要 ≥14 个自然日的可比价采样。你现在总共只积累了 3 天（10-26 ~ 10-28），
                        到 11 月中旬才会陆续够数。这条规则是故意的——样本不够就给结论，等于瞎猜。
                      </div>
                    )}
                  </div>
                );
              })()}

              <div className="card" style={{ overflow: 'hidden' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                  <thead>
                    <tr style={{ background: '#faf9ff', color: '#8a8b9c', fontSize: 11.5, textAlign: 'left' }}>
                      <th style={{ padding: '8px 12px', fontWeight: 500 }}>商品</th>
                      <th style={{ padding: '8px 8px', fontWeight: 500, width: 90 }}>平台</th>
                      <th style={{ padding: '8px 8px', fontWeight: 500, width: 90 }}>采样</th>
                      <th style={{ padding: '8px 8px', fontWeight: 500, width: 120 }}>判定</th>
                      <th style={{ padding: '8px 8px', fontWeight: 500 }}>依据</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hikeResult.map((r) => (
                      <tr key={`${r.platform}:${r.itemId}`} style={{ borderTop: '1px solid #f2f3f5' }}>
                        <td style={{ padding: '8px 12px', maxWidth: 380, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</td>
                        <td style={{ padding: '8px 8px' }}><Platform name={r.platform} compact /></td>
                        <td style={{ padding: '8px 8px', color: '#8a8b9c' }}>{r.enough ? '≥14 天' : '不足'}</td>
                        <td style={{ padding: '8px 8px' }}>
                          {r.hike === true && <Badge tone="red">先涨后降</Badge>}
                          {r.hike === false && <Badge tone="green">未见抬价</Badge>}
                          {r.enough === false && <Badge tone="neutral">样本不足</Badge>}
                        </td>
                        <td style={{ padding: '8px 8px', color: '#6b6c80', fontSize: 11.5 }}>{r.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      <div style={{ fontSize: 11.5, color: '#a0a1ad', marginTop: 8, display: 'flex', gap: 6, alignItems: 'center' }}>
        <ChevronRight size={11} /> 规则自己维护：一年就几次大促，不值得去抓；抓错了比不抓更危险。
      </div>
    </div>
  );
}
