import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, CalendarDays, RefreshCw, ShieldAlert, Star, TrendingDown, TrendingUp, Sparkles, LogIn } from 'lucide-react';
import { Badge, Modal, PageHeading, Platform, Skeleton, SkeletonTable , ComplianceNote } from './components';
import { MIN_DAYS_FOR_LOW, isNewLow } from './resultFormat';
import { errorLine } from './errorText';
import { PriceChart } from './PriceChart';

/**
 * 今日（docs/32 §4 迭代 6 第 1、2 条）
 *
 * 一页回答三个问题，外加「需要你处理」清单：
 *   1. 今天有什么变化（降价 / 创新低），按幅度排序
 *   2. 离下个大促还有几天
 *   3. 有什么需要我动手的（登录失效 / 验证拦截 / 缺主图指纹 / 太久没刷新）
 *
 * 空数据时不是空白页，而是三步引导：登录 → 搜一个词 → 加一个关注。
 */

interface DayPoint {
  day: string;
  price: number;
}

/** 按自然日聚合（同一天多次采样取最后一次），返回升序 */
function dailyPoints(points: Array<{ observedAt: string; comparablePrice: number | null }>): DayPoint[] {
  const byDay = new Map<string, number>();
  for (const p of points) {
    if (typeof p.comparablePrice !== 'number') continue;
    const day = String(p.observedAt).slice(0, 10);
    byDay.set(day, p.comparablePrice); // 后者覆盖前者 = 取当天最后一次
  }
  return [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, price]) => ({ day, price }));
}

interface ChangeRow {
  key: string;
  title: string;
  platform: string;
  itemId: string;
  cur: number | null;
  prev: number | null;
  delta: number | null;
  deltaPct: number | null;
  /** 和哪一天比（'10-27'）；只有 1 天数据时为 null */
  deltaFrom: string | null;
  isLow: boolean;
  days: number;
}

interface DetailState {
  title: string;
  platform: string;
  itemId: string;
  points: Array<{ observedAt: string; source: string; inResults: boolean; priceBasis: string; comparablePrice: number | null; finalPrice: number | null; listPrice: number | null; conditions: string[]; priceRaw: string | null; url: string | null }>;
  days: number;
}

interface Todo {
  id: string;
  icon: 'login' | 'verify' | 'fingerprint' | 'refresh';
  text: string;
  action: string;
  onAction: () => void;
}

export function TodayPage({ notify }: { notify: (msg: string) => void }) {
  const api = window.electronAPI;
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<ChangeRow[]>([]);
  const [watchCount, setWatchCount] = useState(0);
  const [noFingerprint, setNoFingerprint] = useState(0);
  const [event, setEvent] = useState<{ name: string; date: string; daysLeft: number } | null>(null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefreshAt, setLastRefreshAt] = useState<string | null>(() => localStorage.getItem('wfq.watch.lastRefresh'));
  // 点「曲线」直接在今日页开抽屉，不再跳回关注列表
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const openDetail = useCallback(
    async (row: ChangeRow) => {
      setDetail({ title: row.title, platform: row.platform, itemId: row.itemId, points: [], days: row.days });
      setDetailLoading(true);
      try {
        const res = await window.electronAPI?.history?.series?.(row.platform, row.itemId);
        setDetail({
          title: row.title,
          platform: row.platform,
          itemId: row.itemId,
          points: (res?.points || []) as DetailState['points'],
          days: row.days,
        });
      } catch (e) {
        notify(errorLine(e));
      } finally {
        setDetailLoading(false);
      }
    },
    [notify]
  );

  const load = useCallback(async () => {
    if (!api) {
      setLoading(false);
      return;
    }
    try {
      // 1) 关注清单 + 每条的历史（最多 20 条，够今日概览用）
      const list = await api.watch?.list?.();
      const items = (list?.items || []).slice(0, 20);
      setWatchCount(list?.count || 0);

      const out: ChangeRow[] = [];
      let noHash = 0;
      for (const it of items) {
        if (!it.imageHash) noHash += 1;
        try {
          const res = await api.history?.series?.(it.platform, it.itemId);
          const points = ((res?.points || []) as Array<{ observedAt: string; comparablePrice: number | null; inResults?: boolean }>).filter(
            (p) => typeof p.comparablePrice === 'number'
          );
          const stats = (res?.stats || {}) as Record<string, unknown>;
          // 按天聚合后再比，避免「同一天两个点」被当成「较上次」，
          // 也避免中间缺采样时方向判错（V3.1-5）
          const daily = dailyPoints(points);
          const cur = daily.length ? daily[daily.length - 1].price : null;
          const prevDay = daily.length > 1 ? daily[daily.length - 2] : null;
          const prev = prevDay ? prevDay.price : null;
          const delta = cur != null && prev != null ? cur - prev : null;
          const deltaPct = delta != null && prev ? (delta / prev) * 100 : null;
          const days = typeof stats.days === 'number' ? stats.days : 0;
          const min = typeof stats.min === 'number' ? stats.min : null;
          out.push({
            key: it.key,
            title: it.title,
            platform: it.platform,
            itemId: it.itemId,
            cur,
            prev,
            delta,
            deltaPct,
            deltaFrom: prevDay ? prevDay.day.slice(5) : null,
            // 只有 1~2 个采样点时「当前 ≤ 最低」必然成立，会天天喊新低 → 至少 3 天
            isLow: isNewLow(cur, min, days),
            days,
          });
        } catch {
          /* 单条失败不影响整页 */
        }
      }
      out.sort((a, b) => Math.abs(b.deltaPct ?? 0) - Math.abs(a.deltaPct ?? 0));
      setRows(out);
      setNoFingerprint(noHash);

      // 2) 下个大促
      try {
        const pr = await api.promo?.rules?.();
        const events = ((pr?.events || []) as Array<{ name: string; date: string }>) || [];
        const today = new Date().toISOString().slice(0, 10);
        const next = events
          .map((e) => ({ ...e, daysLeft: Math.round((new Date(e.date).getTime() - Date.now()) / 86400000) }))
          .filter((e) => e.daysLeft >= 0)
          .sort((a, b) => a.daysLeft - b.daysLeft)[0];
        setEvent(next && next.date >= today ? next : null);
      } catch {
        setEvent(null);
      }

      // 3) 需要你处理
      const nextTodos: Todo[] = [];
      try {
        const plats = (await api.getAllPlatforms?.()) || [];
        const needLogin = plats.filter((p) => p.needLogin && p.loggedIn === false);
        if (needLogin.length) {
          nextTodos.push({
            id: 'login',
            icon: 'login',
            text: `${needLogin.map((p) => p.name).join('、')}登录已失效，相关结果会缺失`,
            action: '去登录',
            onAction: () => void api.openPlatformWindow?.(needLogin[0].id),
          });
        }
        for (const p of plats) {
          try {
            const st = await api.searchState?.(p.id);
            if (st?.needsVerification) {
              nextTodos.push({
                id: 'verify:' + p.id,
                icon: 'verify',
                text: `${p.name}需要验证，刷新已暂停`,
                action: '去验证',
                onAction: () => {
                  void api.openPlatformWindow?.(p.id);
                  if (st.verifyUrl) void api.navigatePlatform?.(p.id, st.verifyUrl);
                },
              });
              break;
            }
          } catch {
            /* 忽略 */
          }
        }
      } catch {
        /* 忽略 */
      }

      if (noHash > 0) {
        nextTodos.push({
          id: 'fingerprint',
          icon: 'fingerprint',
          text: `有 ${noHash} 个关注商品缺主图指纹（老数据），同款判定只能"待确认"`,
          action: '重新拉一次',
          onAction: () => {
            window.location.hash = 'search';
          },
        });
      }

      const lastAt = localStorage.getItem('wfq.watch.lastRefresh');
      if (list?.count && lastAt) {
        const hours = (Date.now() - new Date(lastAt).getTime()) / 3600000;
        if (hours > 24) {
          nextTodos.push({
            id: 'refresh',
            icon: 'refresh',
            text: `已经 ${Math.round(hours / 24)} 天没刷新关注清单了，价格历史会断档`,
            action: '一键刷新',
            onAction: () => void handleRefresh(),
          });
        }
      } else if (list?.count) {
        nextTodos.push({
          id: 'refresh-never',
          icon: 'refresh',
          text: '关注清单还没刷新过，先刷一次才有价格历史',
          action: '一键刷新',
          onAction: () => void handleRefresh(),
        });
      }
      setTodos(nextTodos);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleRefresh = useCallback(async () => {
    if (!api?.watch || refreshing) return;
    setRefreshing(true);
    try {
      const res = await api.watch.refresh();
      const at = new Date().toLocaleString();
      localStorage.setItem('wfq.watch.lastRefresh', at);
      setLastRefreshAt(at);
      const stopped = Object.values(res.stoppedPlatforms || {})[0];
      notify(`刷新完成：${res.requests} 次请求 · 命中 ${res.updated} · 未出现 ${res.missing}` + (stopped ? ` · ${stopped.text}` : ''));
      await load();
    } catch (e) {
      notify(errorLine(e));
    } finally {
      setRefreshing(false);
    }
  }, [api, notify, load, refreshing]);

  useEffect(() => {
    void load();
  }, [load]);

  // 计数用全量，只有「最多展示几条」才截取（V3.1-4：以前先 slice 再计数，最大只能显示 6）
  const dropRows = useMemo(() => rows.filter((r) => (r.deltaPct ?? 0) < 0), [rows]);
  const lowRows = useMemo(() => rows.filter((r) => r.isLow), [rows]);
  const drops = dropRows;
  const lows = lowRows;
  const isEmpty = !loading && watchCount === 0 && rows.length === 0;

  // 首次加载：骨架屏，避免一片空白 + 高度跳动
  if (loading) {
    return (
      <div className="page">
        <PageHeading eyebrow="TODAY" title="今日" description="正在读取关注清单与价格历史…" />
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12, marginBottom: 14 }}>
          {[0, 1, 2].map((i) => (
            <div key={i} className="card" style={{ padding: '14px 16px' }}>
              <Skeleton width={80} height={11} />
              <Skeleton width={56} height={24} style={{ marginTop: 8 }} />
              <Skeleton width={120} height={11} style={{ marginTop: 6 }} />
            </div>
          ))}
        </div>
        <div className="card" style={{ overflow: 'hidden' }}>
          <SkeletonTable rows={4} cols={5} />
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeading
        eyebrow="TODAY"
        title="今日"
        description="今天有什么变化、离下个大促还有几天、有什么需要你动手。"
        action={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {lastRefreshAt && <span style={{ fontSize: 11.5, color: '#a0a1ad' }}>上次刷新 {lastRefreshAt}</span>}
            <button className="button primary small" onClick={() => void handleRefresh()} disabled={refreshing || watchCount === 0}>
              <RefreshCw size={13} className={refreshing ? 'spin' : ''} /> {refreshing ? '刷新中…' : '一键刷新'}
            </button>
          </div>
        }
      />

      {/* 空数据：三步引导（§4 迭代6 第 2 条） */}
      {isEmpty ? (
        <div className="card" style={{ padding: '22px 24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <Sparkles size={16} color="#7d6bf5" />
            <strong style={{ fontSize: 15 }}>三步开始用</strong>
          </div>
          <p style={{ margin: '0 0 14px', fontSize: 12.5, color: '#8a8b9c' }}>
            不用注册、不用配置。做完这三步，明天这里就会告诉你价格有什么变化。
          </p>
          <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13, lineHeight: 2.1 }}>
            <li>
              <strong>登录平台</strong>（1688 / 淘宝 / 京东）
              <button
                className="button ghost small"
                style={{ marginLeft: 8, fontSize: 11.5 }}
                onClick={() => void api?.openPlatformWindow?.('1688')}
              >
                <LogIn size={11} /> 打开登录
              </button>
            </li>
            <li>
              <strong>搜第一个关键词</strong>
              <a className="button ghost small" href="#search" style={{ marginLeft: 8, fontSize: 11.5, textDecoration: 'none' }}>
                <ArrowRight size={11} /> 去查价
              </a>
            </li>
            <li>
              <strong>在结果里点「关注」</strong>
              <span style={{ color: '#8a8b9c', fontSize: 12 }}>　关注后每天刷一次，才有价格曲线</span>
            </li>
          </ol>
        </div>
      ) : (
        <>
          {/* 三个概览 */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12, marginBottom: 14 }}>
            <div className="card" style={{ padding: '14px 16px' }}>
              <div style={{ fontSize: 11.5, color: '#8a8b9c', display: 'flex', gap: 5, alignItems: 'center' }}>
                <TrendingDown size={13} /> 今天降价
              </div>
              <div className="num" style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>{drops.length}</div>
              <div style={{ fontSize: 11.5, color: '#8a8b9c' }}>个关注商品比上次便宜</div>
            </div>
            <div className="card" style={{ padding: '14px 16px' }}>
              <div style={{ fontSize: 11.5, color: '#8a8b9c', display: 'flex', gap: 5, alignItems: 'center' }}>
                <TrendingUp size={13} /> 创新低
              </div>
              <div className="num" style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>{lows.length}</div>
              <div style={{ fontSize: 11.5, color: '#8a8b9c' }}>
                个商品现在是历史最低
                {rows.some((r) => r.days < MIN_DAYS_FOR_LOW) && (
                  <span title={`采样不足 ${MIN_DAYS_FOR_LOW} 天的商品不参与判断，避免"假新低"`} style={{ color: '#a0a1ad' }}>
                    　（采样不足 {MIN_DAYS_FOR_LOW} 天不计）
                  </span>
                )}
              </div>
            </div>
            <div className="card" style={{ padding: '14px 16px' }}>
              <div style={{ fontSize: 11.5, color: '#8a8b9c', display: 'flex', gap: 5, alignItems: 'center' }}>
                <CalendarDays size={13} /> 下个大促
              </div>
              <div className="num" style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>{event ? `${event.daysLeft} 天` : '—'}</div>
              <div style={{ fontSize: 11.5, color: '#8a8b9c' }}>{event ? event.name : '没有配置大促日历'}</div>
            </div>
          </div>

          {/* 需要你处理 */}
          {todos.length > 0 && (
            <section className="card" style={{ padding: '14px 16px', marginBottom: 14 }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>需要你处理（{todos.length}）</div>
              {todos.map((t) => (
                <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', borderTop: '1px solid #f6f6fa' }}>
                  {t.icon === 'verify' ? <ShieldAlert size={14} color="#a13a1c" /> : t.icon === 'login' ? <LogIn size={14} color="#8a5a00" /> : <Star size={14} color="#8a8b9c" />}
                  <span style={{ flex: 1, fontSize: 12.5 }}>{t.text}</span>
                  <button className="button ghost small" style={{ fontSize: 11.5 }} onClick={t.onAction}>
                    {t.action}
                  </button>
                </div>
              ))}
            </section>
          )}

          {/* 今日变化（按幅度排序） */}
          <section className="card" style={{ padding: '14px 16px', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <strong style={{ fontSize: 13 }}>关注商品的变化</strong>
              <span style={{ fontSize: 11.5, color: '#8a8b9c' }}>按变化幅度排序（只看可比价）</span>
            </div>
            {!rows.length ? (
              <div style={{ fontSize: 12.5, color: '#a0a1ad', padding: '8px 0' }}>还没有价格历史。点上角「一键刷新」记下第一个采样点。</div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr style={{ color: '#8a8b9c', fontSize: 11.5, textAlign: 'left' }}>
                    <th style={{ padding: '6px 4px', fontWeight: 500 }}>商品</th>
                    <th style={{ padding: '6px 4px', fontWeight: 500, width: 80 }}>平台</th>
                    <th style={{ padding: '6px 4px', fontWeight: 500, width: 90 }}>现价</th>
                    <th style={{ padding: '6px 4px', fontWeight: 500, width: 110 }}>较上次</th>
                    <th style={{ padding: '6px 4px', fontWeight: 500, width: 80 }}>采样</th>
                    <th style={{ padding: '6px 4px', fontWeight: 500, width: 70 }} />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.key} style={{ borderTop: '1px solid #f2f3f5' }}>
                      <td style={{ padding: '7px 4px', maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {r.title}
                        {r.isLow && <Badge tone="green">新低</Badge>}
                      </td>
                      <td style={{ padding: '7px 4px' }}><Platform name={r.platform} compact /></td>
                      <td className="num num-r" style={{ padding: '7px 10px', fontWeight: 600 }}>{r.cur == null ? '—' : `¥${r.cur.toFixed(2)}`}</td>
                      <td className="num num-r" style={{ padding: '7px 10px', color: (r.delta ?? 0) < 0 ? '#127a45' : (r.delta ?? 0) > 0 ? '#a13a1c' : '#8a8b9c' }}>
                        {r.delta == null ? '—' : `${r.delta > 0 ? '↑' : r.delta < 0 ? '↓' : '持平'} ${Math.abs(r.delta).toFixed(2)}`}
                        {r.deltaPct != null && <span style={{ color: '#a0a1ad', marginLeft: 4 }}>({r.deltaPct.toFixed(1)}%)</span>}
                        {r.deltaFrom && <span style={{ color: '#b8b9c6', marginLeft: 4 }}>较 {r.deltaFrom}</span>}
                      </td>
                      <td style={{ padding: '7px 4px', color: '#8a8b9c' }}>{r.days} 天</td>
                      <td style={{ padding: '7px 4px' }}>
                        <button
                          type="button"
                          onClick={() => void openDetail(r)}
                          style={{ fontSize: 11.5, color: '#4b3fd0', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                        >
                          曲线
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}

      {detail && (
        <Modal
          title="价格曲线"
          subtitle={`${detail.platform} · ${detail.title}`}
          onClose={() => setDetail(null)}
          drawer
        >
          <div className="modal-body">
            {detailLoading ? (
              <div style={{ padding: '24px 8px', fontSize: 13, color: '#8a8b9c' }}>读取价格历史…</div>
            ) : (
              <PriceChart
                title={detail.title}
                platform={detail.platform}
                points={detail.points}
                days={detail.days}
                onOpenUrl={(url) => void api?.openInApp?.(detail.platform, url)}
              />
            )}
          </div>
        </Modal>
      )}

      <ComplianceNote compact />
    </div>
  );
}
