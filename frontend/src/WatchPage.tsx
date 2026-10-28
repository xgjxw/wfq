import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Star, Trash2, ExternalLink } from 'lucide-react';
import { Badge, Empty, Modal, Notice, PageHeading, Platform } from './components';
import { PriceChart } from './PriceChart';
import { errorLine } from './errorText';
import type { PricePoint, WatchEstimate, WatchItem, WatchRefreshResult } from './domain';

/**
 * 关注页（V2 迭代 2 · P1）
 *
 * 只做「看得见 + 刷得到」：列表、一键刷新、每个平台还剩多少次。
 * 价格曲线（§5.4）在下一步接进来，这里先给采样天数和最近可比价，数据来自 history:series。
 */
export function WatchPage({ notify }: { notify: (msg: string) => void }) {
  const api = window.electronAPI?.watch;
  const [items, setItems] = useState<WatchItem[]>([]);
  const [overLimit, setOverLimit] = useState(false);
  const [estimate, setEstimate] = useState<WatchEstimate | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<Record<string, { days: number; min: number | null; lastAt: string | null }>>({});
  const [lastRefreshAt, setLastRefreshAt] = useState<string | null>(() => localStorage.getItem('wfq.watch.lastRefresh'));
  // 点一行 → 右侧抽屉看价格曲线（§5.4）
  const [detail, setDetail] = useState<WatchItem | null>(null);
  const [detailPoints, setDetailPoints] = useState<PricePoint[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  const load = useCallback(async () => {
    if (!api) {
      setLoading(false);
      return;
    }
    try {
      const list = await api.list();
      setItems(list.items);
      setOverLimit(list.overLimit);
      setEstimate(await api.estimate());

      // 每行的采样深度：关注列表 ≤ 50 行，逐个读序列可以接受
      const next: Record<string, { days: number; min: number | null; lastAt: string | null }> = {};
      await Promise.all(
        list.items.map(async (it) => {
          try {
            const res = await window.electronAPI?.history?.series?.(it.platform, it.itemId);
            const s = (res?.stats || {}) as Record<string, unknown>;
            next[it.key] = {
              days: typeof s.days === 'number' ? s.days : 0,
              min: typeof s.min === 'number' ? s.min : null,
              lastAt: typeof s.lastAt === 'string' ? s.lastAt : null,
            };
          } catch {
            next[it.key] = { days: 0, min: null, lastAt: null };
          }
        })
      );
      setStats(next);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDetail = useCallback(async (item: WatchItem) => {
    setDetail(item);
    setDetailPoints([]);
    setDetailLoading(true);
    try {
      const res = await window.electronAPI?.history?.series?.(item.platform, item.itemId);
      setDetailPoints(res?.points || []);
    } catch (e) {
      notify(errorLine(e));
    } finally {
      setDetailLoading(false);
    }
  }, [notify]);

  const handleRefresh = useCallback(async () => {
    if (!api) return;
    setRefreshing(true);
    try {
      const res: WatchRefreshResult = await api.refresh();
      const at = new Date().toLocaleString();
      setLastRefreshAt(at);
      localStorage.setItem('wfq.watch.lastRefresh', at);
      const stopped = Object.values(res.stoppedPlatforms || {})[0];
      notify(
        `刷新完成：${res.requests} 次请求 · 命中 ${res.updated} · 未出现 ${res.missing}` + (stopped ? ` · ${stopped.text}` : '')
      );
      await load();
    } catch (e) {
      notify(errorLine(e));
    } finally {
      setRefreshing(false);
    }
  }, [api, notify, load]);

  const handleRemove = useCallback(
    async (item: WatchItem) => {
      if (!api) return;
      try {
        await api.remove(item.key);
        notify('已取消关注：' + item.title.slice(0, 16));
        await load();
      } catch (e) {
        notify('取消失败：' + (e as Error).message);
      }
    },
    [api, notify, load]
  );

  if (!api) {
    return (
      <div className="page">
        <PageHeading eyebrow="WATCHLIST" title="关注" description="放下想盯的商品，价格变动会记进历史。" />
        <Notice tone="amber">关注功能需要在桌面客户端里使用（Web 预览没有本地数据）。</Notice>
      </div>
    );
  }

  const minutes = estimate ? Math.max(1, Math.round(estimate.estMs / 60000)) : 0;

  return (
    <div className="page">
      <PageHeading
        eyebrow="WATCHLIST"
        title="关注"
        description="按「平台 × 关键词」归并刷新：同一关键词下加 20 个也只发一次请求。"
        action={
          <button className="button primary small" onClick={() => void handleRefresh()} disabled={refreshing || items.length === 0}>
            <RefreshCw size={14} className={refreshing ? 'spin' : ''} /> {refreshing ? '刷新中…' : '一键刷新'}
          </button>
        }
      />

      <div className="card" style={{ padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <Star size={14} color="#eab308" fill={items.length ? '#eab308' : 'none'} />
          关注 <strong>{items.length}</strong> 个
          <span style={{ color: '#8a8b9c', fontSize: 12 }}>
            {lastRefreshAt ? `· 上次刷新 ${lastRefreshAt}` : '· 还没刷新过'}
          </span>
          {overLimit && <Badge tone="amber">超过建议上限 {estimate ? '50' : ''}</Badge>}
        </span>
        {items.length > 0 && estimate && (
          <span style={{ fontSize: 12, color: '#8a8b9c' }}>
            {estimate.missingKeyword > 0 && `有 ${estimate.missingKeyword} 个缺关键词会被跳过 · `}
            约 {minutes} 分钟 ·{' '}
            {estimate.platforms
              .map((p) =>
                `${p.platform} 需 ${p.requests} 次` + (p.remaining == null ? '' : `（本小时剩 ${p.remaining}）`)
              )
              .join(' · ')}
          </span>
        )}
      </div>

      {loading ? (
        <Notice>正在读取关注清单…</Notice>
      ) : items.length === 0 ? (
        <Empty
          title="还没有关注"
          description="在「查价」的结果里点一下星标，就会出现在这里。关注后可以一键刷新价格，并积累价格历史。"
          action={
            <a className="button secondary small" href="#search" style={{ textDecoration: 'none' }}>
              去查价
            </a>
          }
        />
      ) : (
        <div className="card" style={{ overflow: 'hidden' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ background: '#faf9ff', color: '#8a8b9c', fontSize: 11.5, textAlign: 'left' }}>
                <th style={{ padding: '9px 14px', fontWeight: 500 }}>商品</th>
                <th style={{ padding: '9px 10px', fontWeight: 500, width: 110 }}>平台</th>
                <th style={{ padding: '9px 10px', fontWeight: 500, width: 130 }}>刷新用关键词</th>
                <th style={{ padding: '9px 10px', fontWeight: 500, width: 96 }}>采样</th>
                <th style={{ padding: '9px 10px', fontWeight: 500, width: 110 }}>最低可比价</th>
                <th style={{ padding: '9px 10px', fontWeight: 500, width: 96 }}>最近采样</th>
                <th style={{ padding: '9px 10px', fontWeight: 500, width: 96 }} />
              </tr>
            </thead>
            <tbody>
              {items.map((it) => {
                const st = stats[it.key];
                return (
                  <tr key={it.key} style={{ borderTop: '1px solid #f2f3f5' }}>
                    <td style={{ padding: '10px 14px' }}>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                        {it.image ? (
                          <img src={it.image} alt="" referrerPolicy="no-referrer" style={{ width: 40, height: 40, objectFit: 'contain', borderRadius: 8, border: '1px solid #eee', background: '#fff' }} />
                        ) : (
                          <div style={{ width: 40, height: 40, borderRadius: 8, background: '#f6f6f8', border: '1px dashed #e2e2e8' }} />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <button
                            type="button"
                            onClick={() => void openDetail(it)}
                            title="打开价格曲线"
                            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: '#1b1b26', fontSize: 13, textAlign: 'left' }}
                          >
                            {it.title || '(无标题)'}
                          </button>
                          <div style={{ fontSize: 11.5, color: '#a0a1ad' }}>加入于 {String(it.addedAt).slice(0, 10)}</div>
                        </div>
                      </div>
                    </td>
                    <td style={{ padding: '10px 10px' }}><Platform name={it.platform} /></td>
                    <td style={{ padding: '10px 10px', color: it.keyword ? '#6b6c80' : '#c2410c' }}>
                      {it.keyword || '缺关键词（刷不了）'}
                    </td>
                    <td style={{ padding: '10px 10px', color: st?.days ? '#1b1b26' : '#a0a1ad' }}>
                      {st ? `${st.days} 天` : '—'}
                    </td>
                    <td style={{ padding: '10px 10px', fontWeight: st?.min != null ? 700 : 400, color: st?.min != null ? '#1b1b26' : '#a0a1ad' }}>
                      {st?.min != null ? `¥${st.min.toFixed(2)}` : '—'}
                    </td>
                    <td style={{ padding: '10px 10px', color: '#8a8b9c', fontSize: 12 }}>
                      {st?.lastAt ? String(st.lastAt).slice(5, 16).replace('T', ' ') : '—'}
                    </td>
                    <td style={{ padding: '10px 10px', display: 'flex', gap: 4 }}>
                      <button className="button ghost small" onClick={() => void openDetail(it)} title="价格曲线" style={{ fontSize: 11.5 }}>
                        曲线
                      </button>
                      <button
                        className="button ghost small"
                        onClick={() => void handleRemove(it)}
                        title="取消关注（历史价格不会删）"
                        style={{ fontSize: 11.5 }}
                      >
                        <Trash2 size={12} /> 取消
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {detail && (
        <Modal title="价格曲线" subtitle={`${detail.platform} · ${detail.title || ''}`} onClose={() => setDetail(null)} drawer>
          <div className="modal-body">
          {detailLoading ? (
            <div style={{ padding: '24px 8px', fontSize: 13, color: '#8a8b9c' }}>读取价格历史…</div>
          ) : (
            <PriceChart
              title={detail.title}
              platform={detail.platform}
              points={detailPoints}
              days={stats[detail.key]?.days ?? 0}
              onOpenUrl={(url) => void window.electronAPI?.openInApp?.(detail.platform, url)}
            />
          )}
          </div>
        </Modal>
      )}

      <Notice>
        刷新只写 <code>data/refreshes/</code> 与 <code>data/price-history/</code>，<strong>不会挤占「最近搜索」</strong>；
        某个平台撞上验证或配额用完时会立刻停下，不会反复重试。
      </Notice>
    </div>
  );
}
