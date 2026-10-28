import { useMemo, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { PricePoint } from './domain';

/**
 * 价格曲线卡（docs/32 §5.4）
 *
 * 硬规则：
 *   1. 可比价实线、到手价虚线，**两条线不合并**；标价不画线，只在点上看详情
 *   2. 缺数据**断线不插值**；中间断档标「N 天无数据」
 *   3. `inResults: false` 的点画成空心点（本次搜索没出现）
 *   4. 采样不足 7 天不给趋势结论，只写「数据不足，暂不判断」
 *   5. 统计只用可比价（最低 / 最高 / 中位）
 *
 * 大促竖线要等迭代 5 的大促日历，这里先留接口（promoDates）。
 */

const W = 620;
const H = 190;
const PAD = { l: 44, r: 12, t: 14, b: 26 };

const DAY = 86400000;

function fmtDay(iso: string) {
  return String(iso).slice(5, 10); // MM-DD
}
function fmtTime(iso: string) {
  return String(iso).slice(5, 16).replace('T', ' ');
}
function money(v: number | null) {
  return v == null ? '—' : '¥' + v.toFixed(2);
}

export interface OverlaySeries {
  label: string;
  points: PricePoint[];
  color: string;
}

export function PriceChart({
  title,
  platform,
  points,
  days,
  onOpenUrl,
  overlays = [],
}: {
  title: string;
  platform: string;
  points: PricePoint[];
  days: number;
  onOpenUrl?: (url: string) => void;
  /** 同款组里其它平台的可比价曲线（叠加对比用，都是实线、颜色区分） */
  overlays?: OverlaySeries[];
}) {
  const [active, setActive] = useState<number | null>(null);

  const model = useMemo(() => {
    const sorted = [...points].sort((a, b) => String(a.observedAt).localeCompare(String(b.observedAt)));
    const times = sorted.map((p) => new Date(p.observedAt).getTime());
    const values: number[] = [];
    for (const p of sorted) {
      if (typeof p.comparablePrice === 'number') values.push(p.comparablePrice);
      if (typeof p.finalPrice === 'number') values.push(p.finalPrice);
    }
    const minT = times.length ? times[0] : 0;
    const maxT = times.length ? times[times.length - 1] : 0;
    const minV = values.length ? Math.min(...values) : 0;
    const maxV = values.length ? Math.max(...values) : 1;
    const spanV = maxV - minV || 1;
    const lo = minV - spanV * 0.15;
    const hi = maxV + spanV * 0.15;
    const spanT = maxT - minT || 1;

    const x = (t: number) => PAD.l + ((t - minT) / spanT) * (W - PAD.l - PAD.r);
    const y = (v: number) => PAD.t + ((hi - v) / (hi - lo)) * (H - PAD.t - PAD.b);

    /** 把点拆成连续段：相隔超过 1.5 天就断开（缺数据不插值） */
    const segments = (pick: (p: PricePoint) => number | null) => {
      const segs: Array<{ pts: Array<[number, number]>; gapBefore: number }> = [];
      let cur: Array<[number, number]> = [];
      let gapBefore = 0;
      let lastT: number | null = null;
      sorted.forEach((p) => {
        const v = pick(p);
        const t = new Date(p.observedAt).getTime();
        if (v == null) {
          if (cur.length) segs.push({ pts: cur, gapBefore });
          cur = [];
          gapBefore = 0;
          lastT = t;
          return;
        }
        if (lastT != null && t - lastT > 1.5 * DAY) {
          if (cur.length) segs.push({ pts: cur, gapBefore });
          cur = [];
          gapBefore = Math.round((t - lastT) / DAY);
        }
        cur.push([x(t), y(v)]);
        lastT = t;
      });
      if (cur.length) segs.push({ pts: cur, gapBefore });
      return segs;
    };

    const gridVals = [lo + (hi - lo) * 0.15, (lo + hi) / 2, hi - (hi - lo) * 0.15];

    return { sorted, x, y, minT, maxT, lo, hi, segments, gridVals };
  }, [points]);

  if (!points.length) {
    return (
      <div style={{ padding: '24px 8px', fontSize: 13, color: '#8a8b9c' }}>
        这个商品还没有价格采样点。刷新一次关注清单就会记下第一个点。
      </div>
    );
  }

  const pathOf = (segs: Array<{ pts: Array<[number, number]> }>) =>
    segs.map((s) => 'M' + s.pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' L ')).join(' ');

  const comparableSegs = model.segments((p) => (typeof p.comparablePrice === 'number' ? p.comparablePrice : null));
  const finalSegs = model.segments((p) => (typeof p.finalPrice === 'number' ? p.finalPrice : null));
  const gaps = comparableSegs.filter((s) => s.gapBefore > 0);

  const comparableVals = points.map((p) => p.comparablePrice).filter((v): v is number => typeof v === 'number');
  const min = comparableVals.length ? Math.min(...comparableVals) : null;
  const max = comparableVals.length ? Math.max(...comparableVals) : null;
  const median = (() => {
    if (!comparableVals.length) return null;
    const arr = [...comparableVals].sort((a, b) => a - b);
    const mid = Math.floor(arr.length / 2);
    return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
  })();

  const activePoint = active != null ? model.sorted[active] : null;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: '#1b1b26' }}>{title || '(无标题)'}</div>
          <div style={{ fontSize: 11.5, color: '#8a8b9c', marginTop: 2 }}>{platform}</div>
        </div>
        <div style={{ fontSize: 11.5, color: '#a0a1ad' }}>
          首次采集 {fmtDay(model.sorted[0].observedAt)} · 采样 {points.length} 次 · {days} 天
        </div>
      </div>

      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ marginTop: 8, display: 'block' }} role="img" aria-label="价格曲线">
        {/* 网格 */}
        {model.gridVals.map((v, i) => (
          <g key={i}>
            <line x1={PAD.l} y1={model.y(v)} x2={W - PAD.r} y2={model.y(v)} stroke="#f0f0f6" strokeWidth={1} />
            <text x={PAD.l - 6} y={model.y(v) + 3} textAnchor="end" fontSize={9.5} fill="#b8b9c6">
              ¥{v.toFixed(1)}
            </text>
          </g>
        ))}

        {/* 同款组其它平台（细线叠加，只画可比价） */}
        {overlays.map((o) => {
          const segs: Array<{ pts: Array<[number, number]> }> = [];
          let cur: Array<[number, number]> = [];
          let lastT: number | null = null;
          [...o.points]
            .sort((a, b) => String(a.observedAt).localeCompare(String(b.observedAt)))
            .forEach((p) => {
              const v = typeof p.comparablePrice === 'number' ? p.comparablePrice : null;
              const t = new Date(p.observedAt).getTime();
              if (v == null) {
                if (cur.length) segs.push({ pts: cur });
                cur = [];
                lastT = t;
                return;
              }
              if (lastT != null && t - lastT > 1.5 * DAY) {
                if (cur.length) segs.push({ pts: cur });
                cur = [];
              }
              cur.push([model.x(t), model.y(v)]);
              lastT = t;
            });
          if (cur.length) segs.push({ pts: cur });
          const d = segs.map((seg) => 'M' + seg.pts.map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(' L ')).join(' ');
          return <path key={o.label} d={d} fill="none" stroke={o.color} strokeWidth={1.3} opacity={0.75} strokeLinejoin="round" />;
        })}

        {/* 可比价：实线 */}
        <path d={pathOf(comparableSegs)} fill="none" stroke="#5754df" strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />
        {/* 到手价：虚线 */}
        <path d={pathOf(finalSegs)} fill="none" stroke="#c8861a" strokeWidth={1.6} strokeDasharray="5 4" strokeLinejoin="round" strokeLinecap="round" />

        {/* 断档标注 */}
        {gaps.map((g, i) => {
          const first = g.pts[0];
          return (
            <text key={i} x={first[0]} y={H - 8} fontSize={9} fill="#b8b9c6" textAnchor="middle">
              {g.gapBefore} 天无数据
            </text>
          );
        })}

        {/* 点：可比价实心 / 到手价实心小点 / 本次未出现空心 */}
        {model.sorted.map((p, i) => {
          const t = new Date(p.observedAt).getTime();
          const cx = model.x(t);
          if (!p.inResults) {
            return <circle key={'e' + i} cx={cx} cy={H - PAD.b} r={3} fill="#fff" stroke="#b8b9c6" strokeWidth={1.2} />;
          }
          return (
            <g key={i} onClick={() => setActive(i)} style={{ cursor: 'pointer' }}>
              {typeof p.comparablePrice === 'number' && (
                <circle cx={cx} cy={model.y(p.comparablePrice)} r={active === i ? 5 : 3.2} fill="#5754df" stroke="#fff" strokeWidth={1.2} />
              )}
              {typeof p.finalPrice === 'number' && (
                <circle cx={cx} cy={model.y(p.finalPrice)} r={active === i ? 4.4 : 2.8} fill="#c8861a" stroke="#fff" strokeWidth={1.1} />
              )}
              {/* 点击热区 */}
              <circle cx={cx} cy={H / 2} r={10} fill="transparent" />
            </g>
          );
        })}

        {/* 横轴日期 */}
        <text x={PAD.l} y={H - 8} fontSize={9} fill="#b8b9c6">{fmtDay(model.sorted[0].observedAt)}</text>
        <text x={W - PAD.r} y={H - 8} fontSize={9} fill="#b8b9c6" textAnchor="end">
          {fmtDay(model.sorted[model.sorted.length - 1].observedAt)}
        </text>
      </svg>

      {/* 图例 */}
      <div style={{ display: 'flex', gap: 16, fontSize: 11.5, color: '#6b6c80', marginTop: 2, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <i style={{ width: 16, height: 2, background: '#5754df', display: 'inline-block' }} /> 可比价（实线）
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <i style={{ width: 16, height: 0, borderTop: '2px dashed #c8861a', display: 'inline-block' }} /> 到手价（虚线）
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <i style={{ width: 8, height: 8, borderRadius: '50%', border: '1.2px solid #b8b9c6', display: 'inline-block' }} /> 本次未出现
        </span>
        {overlays.map((o) => (
          <span key={o.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <i style={{ width: 16, height: 2, background: o.color, display: 'inline-block', opacity: 0.75 }} /> {o.label}
          </span>
        ))}
        <span>标价不画线，点一个点看详情</span>
      </div>

      {/* 统计：只用可比价 */}
      <div style={{ display: 'flex', gap: 10, marginTop: 10, flexWrap: 'wrap' }}>
        {[
          ['最低（可比）', money(min), '#127a45'],
          ['最高（可比）', money(max), '#1b1b26'],
          ['中位（可比）', money(median), '#1b1b26'],
          ['采样天数', `${days} 天`, '#6b6c80'],
        ].map(([label, value, color]) => (
          <div key={label} style={{ flex: '1 1 96px', background: '#faf9ff', borderRadius: 10, padding: '8px 10px' }}>
            <div style={{ fontSize: 10.5, color: '#8a8b9c' }}>{label}</div>
            <div style={{ fontSize: 15, fontWeight: 700, color }}>{value}</div>
          </div>
        ))}
      </div>

      {days < 7 && (
        <div style={{ marginTop: 8, fontSize: 12, color: '#c2410c' }}>
          数据不足，暂不判断（需要至少 7 个日采样点，现在只有 {days} 天）
        </div>
      )}

      {/* 点详情 */}
      {activePoint && (
        <div style={{ marginTop: 10, padding: '10px 12px', borderRadius: 10, background: '#fbfbfd', border: '1px solid #f0f0f6', fontSize: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 12.5 }}>{fmtTime(activePoint.observedAt)}</strong>
            <span style={{ color: '#8a8b9c' }}>
              来源：{activePoint.source === 'watch-refresh' ? '刷新关注' : activePoint.source === 'schedule' ? '定时刷新' : '搜索'}
            </span>
          </div>
          <div style={{ marginTop: 4, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            <span>可比价 <strong>{money(activePoint.comparablePrice)}</strong></span>
            <span style={{ color: '#c8861a' }}>到手价 <strong>{money(activePoint.finalPrice)}</strong></span>
            <span style={{ color: '#a0a1ad' }}>标价 {money(activePoint.listPrice)}</span>
          </div>
          {activePoint.conditions?.length > 0 && (
            <div style={{ marginTop: 4, color: '#c2410c' }}>条件：{activePoint.conditions.join('、')}</div>
          )}
          {activePoint.priceRaw && <div style={{ marginTop: 4, color: '#8a8b9c' }}>原文：{activePoint.priceRaw}</div>}
          {activePoint.url && onOpenUrl && (
            <button className="button ghost small" style={{ marginTop: 6, fontSize: 11.5 }} onClick={() => onOpenUrl(activePoint.url as string)}>
              <ExternalLink size={11} /> 打开链接
            </button>
          )}
        </div>
      )}
    </div>
  );
}
