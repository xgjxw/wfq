import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  ArrowRight, ArrowUpRight, ImageOff,
Play, RefreshCw, ShieldAlert, SlidersHorizontal, ArrowDownRight, Copy,
  History, Trash2, RotateCw, Star, StarOff, ExternalLink, Search,
} from 'lucide-react';
import { Badge, Btn, IconBtn, MenuButton, Notice, PageHeading, Platform } from './components';
import { takePendingSource, takePendingQuery, type SourceAnchor } from './pendingQuery';
import { GroupCard, summarizeGroup } from './GroupCard';
import { GroupInspect } from './GroupInspect';
import { abnormalPrice, comparableMedian, unitPrice } from './resultFormat';
import { errorLine } from './errorText';
import { loadSearchSession, saveSearchSession } from './searchSession';
import type { BatchResult, ElectronPlatformStatus, SearchHistoryEntry, ShapedItem } from './domain';
import { FETCHABLE_PLATFORMS } from './domain';
import {
  conclusionText, filterItems, listPriceText, lowLabel, moqText, priceKindLabel,
  priceText, salesText, shippingText, sortItems, tierTexts, type SortKey,
} from './resultFormat';

type PlatformCard = ElectronPlatformStatus & { hasExtractor: boolean };

const fallbackPlatforms: PlatformCard[] = [
  { id: '1688', name: '1688 批发', homeUrl: 'https://www.1688.com/', role: '核心上游工厂 / 一件代发货源', needLogin: true, cookieCount: 0, isReady: false, hasExtractor: true },
  { id: 'gwdang', name: '购物党', homeUrl: 'https://www.gwdang.com/', role: '公开比价与历史行情（覆盖京东/天猫/拼多多/抖音）', needLogin: false, cookieCount: 0, isReady: false, hasExtractor: true },
  { id: 'manmanbuy', name: '慢慢买', homeUrl: 'https://www.manmanbuy.com/', role: '全网好价与历史价格走势', needLogin: false, cookieCount: 0, isReady: false, hasExtractor: true },
  { id: 'taobao', name: '淘宝', homeUrl: 'https://www.taobao.com/', role: '下游零售参考（搜索页直采）', needLogin: true, cookieCount: 0, isReady: false, hasExtractor: true },
  { id: 'jd', name: '京东', homeUrl: 'https://www.jd.com/', role: '下游零售参考（搜索页直采，风控敏感）', needLogin: true, cookieCount: 0, isReady: false, hasExtractor: true },
];

const SORTS: { key: SortKey; label: string }[] = [
  { key: 'price-asc', label: '价格从低到高' },
  { key: 'price-desc', label: '价格从高到低' },
  { key: 'sales', label: '销量优先' },
  { key: 'default', label: '原始顺序' },
];

// ── 货源 / 售价参考的挑选规则（docs/37 G0-1、G0-2）─────────────────────────
//
// 红线：**货源只能来自 1688**。淘宝、京东是零售渠道，它们的价格是售价参考，
// 不是进货成本。以前拿「组内最低价」当货源，等于允许拿零售价当进价 —— 会算出假利润。

/** 可以拿来当售价参考的渠道（能上架、费率有口径） */
const RETAIL_FOR_MEDIAN = ['taobao', 'jd'];
/** 聚合比价站：只能看市场行情，不参与价差计算 */
const AGGREGATOR_PLATFORMS = ['gwdang', 'manmanbuy'];

function medianOf(nums: number[]): number | null {
  const arr = nums.filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : Number(((arr[mid - 1] + arr[mid]) / 2).toFixed(2));
}

/**
 * 从一组商品里挑「货源」与「售价参考」。
 *
 * - 货源：1688 条目里可比价最低的那条（没有 1688 就是 null，不许拿零售当货源）
 * - 售价参考：淘宝/京东可比价的**中位数**，平台取中位数那一条（不再是「最贵那条 + 写死淘宝」）
 * - 比价站：单独作为「市场参考」，不参与价差
 */
function pickSourceAndRetail(items: ShapedItem[]) {
  const priced = items.filter((x) => typeof x.comparablePrice === 'number' && Number.isFinite(x.comparablePrice));
  const sources = priced
    .filter((x) => x.platform === '1688')
    .sort((a, b) => (a.comparablePrice as number) - (b.comparablePrice as number));
  const source = sources[0] || null;

  const rest = priced.filter((x) => x !== source);
  const sellable = rest.filter((x) => RETAIL_FOR_MEDIAN.includes(x.platform));
  const aggregates = rest.filter((x) => AGGREGATOR_PLATFORMS.includes(x.platform));
  const others = rest.filter((x) => !RETAIL_FOR_MEDIAN.includes(x.platform) && !AGGREGATOR_PLATFORMS.includes(x.platform));

  const prices = sellable.map((x) => x.comparablePrice as number).sort((a, b) => a - b);
  const median = medianOf(prices);
  // 平台取「中位数那一条」，保证带过去的售价和平台是同一个商品
  const medianItem =
    median == null
      ? null
      : sellable.reduce<ShapedItem | null>((best, it) => {
          const d = Math.abs((it.comparablePrice as number) - median);
          const bd = best == null ? Infinity : Math.abs((best.comparablePrice as number) - median);
          return d < bd ? it : best;
        }, null);

  return {
    source,
    sellable,
    aggregates,
    others,
    median,
    medianItem,
    min: prices.length ? prices[0] : null,
    max: prices.length ? prices[prices.length - 1] : null,
  };
}

function fmtTime(iso?: string) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { hour12: false });
}

/** 一行商品：图 + 标题 + 价格段 + 标签 */
function shareText(item: ShapedItem): string {
  const bits = [priceText(item)];
  if (item.mall) bits.push(item.mall);
  if (item.signals && item.signals.length) bits.push(item.signals.join(' '));
  return `${item.title}
${bits.join(' · ')}
${item.url || ''}`;
}

const THUMB = 96;

function ItemRow({
  item,
  index,
  watched,
  onToggleWatch,
  onOpenInApp,
  onCopy,
  onZoom,
  onFindSource,
  groupMedian,
}: {
  item: ShapedItem;
  index: number;
  /** 同款组内可比价中位数：用来判异常价（跨组不比较） */
  groupMedian?: number | null;
  /** 是否已加入关注清单（V2 迭代 1） */
  watched: boolean;
  onToggleWatch: (item: ShapedItem) => void;
  onOpenInApp: (item: ShapedItem) => void;
  onCopy: (item: ShapedItem) => void;
  onZoom: (src: string) => void;
  onFindSource: (item: ShapedItem) => void;
}) {
  const tiers = tierTexts(item);
  const meta = [moqText(item), shippingText(item), salesText(item)].filter(Boolean);
  const unit = unitPrice(item);
  const abnormal = abnormalPrice(item, groupMedian ?? null);
  // 价格弹卡（#10）：点价格看原文 + 采集信息，每个数字都能追溯
  const [priceOpen, setPriceOpen] = useState(false);

  return (
    <div
      style={{
        display: 'flex', gap: 12, padding: '12px 14px', borderTop: index ? '1px solid #f2f3f5' : 'none',
        alignItems: 'flex-start',
      }}
    >
      <span style={{ width: 22, color: '#b8b9c6', fontSize: 12, textAlign: 'right', paddingTop: 36, flexShrink: 0 }}>
        {index + 1}
      </span>

      {item.image ? (
        <img
          src={item.image}
          alt=""
          referrerPolicy="no-referrer"
          title="点击放大看图"
          onClick={() => onZoom(item.image as string)}
          style={{
            width: THUMB, height: THUMB, objectFit: 'contain', borderRadius: 8,
            border: '1px solid #eee', background: '#fff', flexShrink: 0, cursor: 'zoom-in',
          }}
        />
      ) : (
        <div
          title="该来源本次未采集图片"
          style={{
            width: THUMB, height: THUMB, borderRadius: 8, background: '#f6f6f8',
            border: '1px dashed #e2e2e8', display: 'flex', alignItems: 'center',
            justifyContent: 'center', flexShrink: 0,
          }}
        >
          <ImageOff size={20} color="#c2c2cc" />
        </div>
      )}

      <div style={{ flex: 1, minWidth: 0 }}>
        <a
          href={item.url || undefined}
          target="_blank"
          rel="noreferrer"
          style={{ color: '#1b1b26', textDecoration: 'none', fontSize: 13.5, lineHeight: 1.5, display: 'block' }}
        >
          {item.title}
        </a>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 5, alignItems: 'center' }}>
          {item.mall && <span style={{ fontSize: 11.5, color: '#8a8b9c' }}>{item.mall}</span>}
          {meta.length > 0 && <span style={{ fontSize: 11.5, color: '#8a8b9c' }}>{meta.join(' · ')}</span>}
          {item.signals.map((s) => (
            <span key={s} style={{ fontSize: 11, color: '#c2410c', background: '#fff3e8', border: '1px solid #ffe0c7', borderRadius: 999, padding: '1px 7px' }}>
              {s}
            </span>
          ))}
        </div>

        {tiers.length > 0 && (
          <div style={{ marginTop: 6, fontSize: 11.5, color: '#6b6c80', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ color: '#8a8b9c' }}>{priceKindLabel(item)}</span>
            {tiers.map((t, i) => (
              <span key={i} style={{ background: '#f5f6fa', borderRadius: 4, padding: '1px 6px' }}>{t}</span>
            ))}
          </div>
        )}
      </div>

      <div style={{ textAlign: 'right', flexShrink: 0, minWidth: 92, position: 'relative' }}>
        <button
          onClick={() => setPriceOpen((v) => !v)}
          title="点开看原文价格和采集时间（每个数字都能追溯）"
          style={{
            background: 'none', border: 'none', padding: 0, cursor: 'pointer',
            fontSize: 16, fontWeight: 700, lineHeight: 1.2,
            color: item.sortPrice === null ? '#a0a1ad' : '#e0305c',
            textDecoration: 'underline dotted rgba(224,48,92,.5)',
          }}
        >
          {priceText(item)}
        </button>
        {priceOpen && (
          <div
            style={{
              position: 'absolute', right: 0, top: '100%', zIndex: 30, marginTop: 4, width: 268, textAlign: 'left',
              background: '#fff', border: '1px solid #e6e7ee', borderRadius: 10, boxShadow: '0 8px 24px rgba(20,20,40,.12)', padding: '10px 12px',
            }}
          >
            <div style={{ fontSize: 12, color: '#6b6c80', marginBottom: 4 }}>页面原文</div>
            <div className="num" style={{ fontSize: 13, color: '#1b1b26', wordBreak: 'break-all' }}>{item.priceRaw || '（没抓到原文）'}</div>
            <div style={{ fontSize: 11.5, color: '#8a8b9c', marginTop: 6, lineHeight: 1.8 }}>
              <div>口径：{priceKindLabel(item)}{item.priceBasis ? `（${item.priceBasis}）` : ''}</div>
              {item.shipping && <div>运费：{item.shipping.included ? '含运费' : `¥${item.shipping.value}`}</div>}
              {item.moq && <div>起批：{moqText(item)}</div>}
              {item.signals?.length > 0 && <div>条件：{item.signals.join(' · ')}</div>}
              {typeof (item as { observedAt?: string }).observedAt === 'string' && (
                <div>采集于：{String((item as { observedAt?: string }).observedAt).slice(0, 16).replace('T', ' ')}</div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              {item.url && (
                <a href={item.url} target="_blank" rel="noreferrer" style={{ fontSize: 11.5, color: '#4b3fd0' }}>
                  打开原页面
                </a>
              )}
              <button
                onClick={() => {
                  void navigator.clipboard?.writeText(String(item.priceRaw || ''));
                  setPriceOpen(false);
                }}
                style={{ marginLeft: 'auto', background: 'none', border: 'none', padding: 0, fontSize: 11.5, color: '#8a8b9c', cursor: 'pointer' }}
              >
                复制原文
              </button>
            </div>
          </div>
        )}
        {listPriceText(item) && (
          <div style={{ fontSize: 11.5, color: '#b8b9c6', textDecoration: 'line-through' }}>{listPriceText(item)}</div>
        )}
        {lowLabel(item) && (
          <div style={{ marginTop: 3 }}>
            <span style={{ fontSize: 10.5, color: '#fff', background: '#e0305c', borderRadius: 999, padding: '1px 7px' }}>
              {lowLabel(item)}
            </span>
          </div>
        )}
        {unit && (
          <div
            title={`按 ${unit.basis} 折算${unit.confidence < 1 ? '（标题里有多个规格数字，仅供参考）' : ''}`}
            style={{ marginTop: 3, fontSize: 11, color: unit.confidence >= 1 ? '#4b3fd0' : '#a0a1ad' }}
          >
            ≈ {unit.text}
          </div>
        )}
        {abnormal && (
          <div style={{ marginTop: 3 }}>
            <span
              title={abnormal === 'too-low' ? '低于 0.5 元，通常是占位价' : '高于同组中位价 20 倍，疑似标错'}
              style={{ fontSize: 10.5, color: '#a13a1c', background: '#fdeee8', border: '1px solid #f6cbb8', borderRadius: 999, padding: '1px 7px' }}
            >
              异常价
            </span>
          </div>
        )}
        <div className="row-actions" style={{ marginTop: 6 }}>
          {window.electronAPI?.watch && (
            <button
              type="button"
              className={`btn icon ${watched ? 'is-watched' : ''}`.trim()}
              onClick={() => onToggleWatch(item)}
              title={watched ? '已关注（点击取消）' : '加入关注清单'}
              aria-label={watched ? '已关注，点击取消' : '加入关注清单'}
              style={watched ? { color: '#eab308' } : undefined}
            >
              {watched ? <Star size={14} fill="#eab308" color="#eab308" /> : <StarOff size={14} />}
            </button>
          )}
          <MenuButton
            label="更多操作"
            actions={[
              {
                key: 'open',
                label: '内置视窗看',
                icon: <ArrowUpRight size={12} />,
                hint: '带登录态',
                disabled: !item.url,
                onSelect: () => onOpenInApp(item),
              },
              {
                key: 'source',
                label: '找 1688 货源',
                icon: <Search size={12} />,
                hint: item.platform === '1688' ? '它本身就是货源' : '改写关键词',
                // 1688 自己就是货源，给它「找货源」没有意义
                disabled: !window.electronAPI?.sourceQuery || item.platform === '1688',
                onSelect: () => onFindSource(item),
              },
              { key: 'copy', label: '复制标题价格链接', icon: <Copy size={12} />, onSelect: () => onCopy(item) },
              {
                key: 'openlink',
                label: '在系统浏览器打开',
                icon: <ExternalLink size={12} />,
                disabled: !item.url,
                onSelect: () => item.url && window.open(item.url, '_blank', 'noreferrer'),
              },
            ]}
          />
        </div>
      </div>
    </div>
  );
}

export function PlatformsPage({ notify }: { notify: (msg: string) => void }) {
  const [platformsList, setPlatformsList] = useState<PlatformCard[]>(fallbackPlatforms);
  const [isDesktop, setIsDesktop] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState(false);

  // 会话恢复：从别的页回来时把关键词/平台/结果原样恢复（V3.2-1）
  const initialSession = loadSearchSession();
  const [selected, setSelected] = useState<string[]>(initialSession?.selected?.length ? initialSession.selected : [...FETCHABLE_PLATFORMS]);
  const [keyword, setKeyword] = useState(initialSession?.keyword || '');
  const [running, setRunning] = useState(false);
  /** 搜索序号：连按两次时只采用最新一次的结果（V3.2-2） */
  const reqSeq = useRef(0);
  // 队列状态：排队中/执行中，用于告诉用户「不用再点，等它自己开始」
  const [queue, setQueue] = useState<{ active: boolean; keyword?: string; elapsedSeconds?: number } | null>(null);
  const [batch, setBatch] = useState<BatchResult | null>(initialSession?.batch || null);

  // ── 找货源配对视图（iter46）──
  // 锚点 = 那条零售商品。有锚点就不是「一次普通搜索」，而是「给这一件找货源」。
  const [sourceAnchor, setSourceAnchor] = useState<SourceAnchor | null>(null);
  const [sourceRank, setSourceRank] = useState<Awaited<ReturnType<NonNullable<NonNullable<typeof window.electronAPI>['sourceRank']>>> | null>(null);
  const [sourceFail, setSourceFail] = useState<{ platform: string; reason: string } | null>(null);
  const [rankLoading, setRankLoading] = useState(false);
  /** 上一次参与打分的 1688 候选：人工判定后要原样重算一次，不用再花配额 */
  const [sourceItems, setSourceItems] = useState<any[]>([]);

  // 默认按价格从低到高：用户第一眼要看的就是便宜的
  const [sortKey, setSortKey] = useState<SortKey>(initialSession?.sortKey || 'price-asc');
  const [pricedOnly, setPricedOnly] = useState(Boolean(initialSession?.pricedOnly));
  const [withImageOnly, setWithImageOnly] = useState(Boolean(initialSession?.withImageOnly));
  const [lowOnly, setLowOnly] = useState(Boolean(initialSession?.lowOnly));
  // 每平台显示条数：默认 10（全平台混排会被最低价那家垄断）
  const [topN, setTopN] = useState(initialSession?.topN ?? 10);

  const [zoomImage, setZoomImage] = useState<string | null>(null);

  // ── 结果区视图（V2 迭代 2 §5.2）：分组 / 平铺，记住上次选择 ──
  const [view, setView] = useState<'group' | 'flat' | 'source'>(() =>
  initialSession?.view === 'flat' || initialSession?.view === 'group' || initialSession?.view === 'source'
    ? initialSession.view
    : localStorage.getItem('wfq.search.view') === 'flat'
      ? 'flat'
      : 'group'
);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set(initialSession?.collapsed || []));

  // 从今日页的「热门商品 / 热点词」跳过来时，把改写好的查询词填进去。
  // 刻意不自动发起搜索：一次搜索要花配额，填好让人自己按回车。
  useEffect(() => {
    const pending = takePendingQuery();
    if (pending) setKeyword(pending);
  }, []);

  /**
   * 从今日页「找货源」过来：锚点 + 查询词都在，直接进配对视图并搜一次。
   *
   * 这里**自动发起搜索**是合理的（用户点了「找货源」，意图明确），
   * 和「点热词只填词不搜」不一样。
   */
  useEffect(() => {
    const pending = takePendingSource();
    if (!pending) return;
    setKeyword(pending.query);
    setSelected(['1688']);
    setSourceAnchor(pending.anchor);
    setSourceFail(null);
    setSourceRank(null);
    void runSourceSearch(pending.anchor, pending.query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 会话持久化：任一相关状态变化就写一次（内存 + sessionStorage）
  useEffect(() => {
    saveSearchSession({
      keyword,
      selected,
      batch,
      sortKey,
      pricedOnly,
      withImageOnly,
      lowOnly,
      topN,
      view,
      collapsed: [...collapsed],
      savedAt: Date.now(),
    });
  }, [keyword, selected, batch, sortKey, pricedOnly, withImageOnly, lowOnly, topN, view, collapsed]);

  const switchView = useCallback((next: 'group' | 'flat' | 'source') => {
    setView(next);
    localStorage.setItem('wfq.search.view', next);
  }, []);

  const toggleGroup = useCallback((key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // ── 关注清单（V2 迭代 1）：结果行直接加关注，顶部一条汇总 ──
  const [watchKeys, setWatchKeys] = useState<Set<string>>(new Set());
  const [lastRefreshAt, setLastRefreshAt] = useState<string | null>(() => localStorage.getItem('wfq.watch.lastRefresh'));

  const reloadWatch = useCallback(async () => {
    const api = window.electronAPI?.watch;
    if (!api) return;
    try {
      const list = await api.list();
      setWatchKeys(new Set(list.items.map((it) => `${it.platform}:${it.itemId}`)));
    } catch {
      /* 关注功能不可用时不打断主流程 */
    }
  }, []);

  useEffect(() => {
    void reloadWatch();
  }, [reloadWatch]);

  const handleToggleWatch = useCallback(
    async (item: ShapedItem) => {
      const api = window.electronAPI?.watch;
      if (!api) {
        notify('关注需要在桌面客户端里用');
        return;
      }
      const key = `${item.platform}:${item.itemId}`;
      try {
        if (watchKeys.has(key)) {
          await api.remove(key);
          notify('已取消关注');
        } else {
          await api.add({
            platform: item.platform,
            itemId: item.itemId,
            title: item.title,
            url: item.url || '',
            image: item.image || '',
            imageHash: item.imageHash || null,
            keyword,
          });
          notify('已关注：' + item.title.slice(0, 18));
        }
        await reloadWatch();
      } catch (e) {
        notify(errorLine(e));
      }
    },
    [watchKeys, keyword, notify, reloadWatch]
  );

  /**
   * 去比价：把这次查价的上下文整包带过去。
   * 组头按钮、页头按钮都走这一个函数 —— 之前只更新了页头那个，组头只带关键词，
   * 所以从历史快照点「去比价」还是退化成了重新搜。
   */
  const goCompare = useCallback(() => {
    try {
      if (keyword.trim()) localStorage.setItem('wfq.compare.keyword', keyword.trim());
      localStorage.setItem(
        'wfq.compare.carry',
        JSON.stringify({
          keyword: keyword.trim(),
          platforms: selected,
          historyId: batch?.historyId || null,
          fromSnapshot: Boolean(batch?.historyId),
          at: Date.now(),
        })
      );
    } catch {
      /* 忽略 */
    }
    window.location.hash = 'compare';
  }, [keyword, selected, batch]);



  // 放大图支持 Esc 关闭
  useEffect(() => {
    if (!zoomImage) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setZoomImage(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomImage]);

  const handleOpenInApp = useCallback(
    async (item: ShapedItem) => {
      if (!item.url) return;
      if (!window.electronAPI?.openInApp) {
        window.open(item.url, '_blank', 'noreferrer');
        return;
      }
      const res = await window.electronAPI.openInApp(item.platform, item.url);
      notify(res.message);
    },
    [notify]
  );

  const handleCopy = useCallback(
    async (item: ShapedItem) => {
      const text = shareText(item);
      if (window.electronAPI?.copyText) {
        const res = await window.electronAPI.copyText(text);
        notify(res.ok ? '已复制：标题 + 价格 + 链接' : '复制失败');
        return;
      }
      try {
        await navigator.clipboard.writeText(text);
        notify('已复制：标题 + 价格 + 链接');
      } catch {
        notify('复制失败，请手动选择文本');
      }
    },
    [notify]
  );

  const [history, setHistory] = useState<SearchHistoryEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyKeyword, setHistoryKeyword] = useState('');
  const [solving, setSolving] = useState(false);
  const [fingerprint, setFingerprint] = useState<{
    platformId: string; probe: Record<string, unknown>; issues: string[];
    chromium?: string; source?: string; durationMs?: number;
  } | null>(null);

  const loadStatus = useCallback(async () => {
    if (!window.electronAPI?.getAllPlatforms) return;
    setIsDesktop(true);
    setLoadingStatus(true);
    try {
      // hasExtractor 来自核心层，决定能不能参与搜索；Cookie/登录态来自会话。
      const [rows, meta] = await Promise.all([
        window.electronAPI.getAllPlatforms(),
        window.electronAPI.platformList ? window.electronAPI.platformList() : Promise.resolve([]),
      ]);
      const extractorIds = new Set(
        (Array.isArray(meta) ? meta : []).filter((m) => m.hasExtractor).map((m) => m.id)
      );
      if (Array.isArray(rows) && rows.length) {
        setPlatformsList(
          rows.map((r) => ({
            ...r,
            // 核心层没给出 meta 时，退回到本地已知清单
            hasExtractor: extractorIds.size
              ? extractorIds.has(r.id)
              : FETCHABLE_PLATFORMS.includes(r.id as never),
          }))
        );
      }
    } catch {
      /* 保留 fallback */
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  const loadHistory = useCallback(async () => {
    if (!window.electronAPI?.history) return;
    try {
      const rows = await window.electronAPI.history.list({ limit: 30, keyword: historyKeyword.trim() });
      setHistory(Array.isArray(rows) ? rows : []);
    } catch {
      setHistory([]);
    }
  }, [historyKeyword]);

  useEffect(() => { void loadHistory(); }, [loadHistory]);

  useEffect(() => {
    if (!running) { setQueue(null); return; }
    let alive = true;
    const tick = async () => {
      if (!alive || !window.electronAPI?.queueState) return;
      try {
        const q = await window.electronAPI.queueState();
        if (alive) setQueue(q);
      } catch { /* ignore */ }
    };
    void tick();
    const timer = setInterval(tick, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, [running]);

  const toggleSelected = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const handleOpen = async (platformId: string) => {
    if (!window.electronAPI?.openPlatformWindow) {
      notify('仅桌面客户端支持');
      return;
    }
    const res = await window.electronAPI.openPlatformWindow(platformId);
    notify(res.message);
  };


  const handleGoVerify = async (platform: string, verifyUrl?: string | null) => {
    if (!verifyUrl || !window.electronAPI?.navigatePlatform) {
      notify('无法定位验证地址，请点【打开内置视窗】');
      return;
    }
    const res = await window.electronAPI.navigatePlatform(platform, verifyUrl);
    notify(res.message);
  };

  const handleSolveSlider = async (platform: string) => {
    if (!window.electronAPI?.solveSlider) return;
    setSolving(true);
    try {
      const res = await window.electronAPI.solveSlider(platform);
      notify(res.message);
    } finally {
      setSolving(false);
    }
  };

  /** 回看某次搜索的完整结果 */
  const handleOpenHistory = async (entry: SearchHistoryEntry) => {
    if (!window.electronAPI?.history) return;
    try {
      const payload = await window.electronAPI.history.get(entry.id);
      // 回看的这份就是历史快照：把 id 挂上，去比价时才能「按快照打开」而不是重新搜
      setBatch({ ...payload, historyId: entry.id });
      setKeyword(entry.keyword);
      setHistoryOpen(false);
      notify(`已回看：${entry.keyword}（${entry.totalCount} 条）`);
    } catch (err: any) {
      notify(errorLine(err));
    }
  };

  /** 一键重搜：沿用当时的平台与关键词 */
  const handleRefetch = async (entry: SearchHistoryEntry) => {
    setKeyword(entry.keyword);
    setSelected(entry.platforms.filter((p) => FETCHABLE_PLATFORMS.includes(p as never)));
    setHistoryOpen(false);
    if (!window.electronAPI?.searchPlatforms) return;
    setRunning(true);
    setBatch(null);
    try {
      const api = entry.mode === 'lowest' ? window.electronAPI.searchLowest : window.electronAPI.searchPlatforms;
      const res = await api!(entry.platforms, entry.keyword, entry.mode === 'lowest' ? 30 : 15);
      setBatch(res);
      notify(`已重搜：${entry.keyword}`);
      void loadHistory();
    } catch (err: any) {
      notify(`重搜失败：${err.message}`);
    } finally {
      setRunning(false);
    }
  };

  const handleDeleteHistory = async (entry: SearchHistoryEntry) => {
    if (!window.electronAPI?.history) return;
    await window.electronAPI.history.remove(entry.id);
    notify('已删除该条历史');
    void loadHistory();
  };

  const handleFetch = async (mode: 'all' | 'lowest' = 'all') => {
    const kw = keyword.trim();
    if (!kw) { notify('请先输入关键词'); return; }
    if (!selected.length) { notify('请至少勾选一个平台'); return; }

    const api = mode === 'lowest' ? window.electronAPI?.searchLowest : window.electronAPI?.searchPlatforms;
    if (!api) { notify('只有桌面客户端能搜索'); return; }

    // 每次搜索编号；晚回来的旧结果直接丢弃（V3.2-2）
    reqSeq.current += 1;
    const myReq = reqSeq.current;

    setRunning(true);
    setBatch(null);
    setSameItemGroups(null); // 立刻清空上一轮的分组，避免闪一下旧结果（V3.2-3）
    try {
      const res = await api(selected, kw, mode === 'lowest' ? 30 : 15);
      if (myReq !== reqSeq.current) return; // 有更新的搜索了，这次结果作废
      setBatch(res);
      const okCount = res.results.filter((r) => r.ok).length;
      const total = res.summary?.totalCount ?? 0;
      notify(
        mode === 'lowest'
          ? `历史新低：${okCount}/${res.results.length} 平台成功，筛出 ${total} 条`
          : `搜索完成：${okCount}/${res.results.length} 平台成功，共 ${total} 条`
      );
      void loadHistory();
    } catch (err: any) {
      if (myReq === reqSeq.current) notify(errorLine(err));
    } finally {
      if (myReq === reqSeq.current) setRunning(false);
    }
  };

  /**
   * 人工判定：这条 1688 货源是不是锚点那件零售商品的货源。
   *
   * 写进 matches.json（source = 1688，target = 零售），然后**就地重算一次**——
   * 下一次同一对再出现时直接命中，不再让机器猜，也不用重复判断。
   * 重算用的是刚才那批候选（图指纹有缓存），不花 1688 配额。
   */
  const handleJudgeSource = useCallback(
    async (anchorItem: SourceAnchor, row: { itemId: string; title: string }, same: boolean) => {
      const api = window.electronAPI;
      if (!api?.saveMatches) {
        notify('只有桌面客户端能记录核对结果');
        return;
      }
      try {
        await api.saveMatches([
          {
            sourcePlatform: '1688',
            sourceItemId: row.itemId,
            targetPlatform: anchorItem.platform,
            targetItemId: anchorItem.itemId,
            status: same ? 'confirmed' : 'rejected',
            reason: same ? '找货源：是同款' : '找货源：不是同款',
            title: row.title,
            targetTitle: anchorItem.title,
          },
        ] as never);
        notify(same ? '已记为同款（下次遇到同一对直接命中）' : '已记为不是同款（下次不再推荐）');
        if (api.sourceRank && sourceItems.length) {
          const ranked = await api.sourceRank(
            { platform: anchorItem.platform, itemId: anchorItem.itemId, title: anchorItem.title, price: anchorItem.price, image: anchorItem.image },
            sourceItems
          );
          setSourceRank(ranked);
        }
      } catch (err: any) {
        notify(errorLine(err));
      }
    },
    [notify, sourceItems]
  );

  /**
   * 找货源的核心动作：只用 1688 搜一次，然后拿结果和**锚点**配对打分。
   *
   * 和普通搜索的区别：普通搜索是「一批商品里谁和谁同款」；
   * 找货源是「这一件，在 1688 上有没有货源、差价多少」——所以必须有锚点。
   */
  const runSourceSearch = useCallback(
    async (anchorItem: SourceAnchor, kw: string) => {
      const api = window.electronAPI;
      if (!api?.searchPlatforms) return;
      reqSeq.current += 1;
      const myReq = reqSeq.current;
      setRankLoading(true);
      setRunning(true);
      setBatch(null);
      setSameItemGroups(null);
      setSourceFail(null);
      try {
        const res = await api.searchPlatforms(['1688'], kw, 20);
        if (myReq !== reqSeq.current) return;
        setBatch(res);
        const row = res.results.find((r) => r.platform === '1688') || res.results[0];
        const shaped = (row?.shaped || []) as any[];

        if (!shaped.length) {
          // 没拿到货源时不能说「找不到同款」——要说清是哪个原因（配额/验证/异常）
          setSourceFail({
            platform: row?.name || '1688 批发',
            reason: row?.guard && row.guard !== 'passed'
              ? row.message || row.guard
              : row?.message || '没有返回结果',
          });
          setSourceRank(null);
          return;
        }

        setSourceItems(shaped);
        if (!api.sourceRank) { setSourceRank(null); return; }
        const ranked = await api.sourceRank(
          { platform: anchorItem.platform, itemId: anchorItem.itemId, title: anchorItem.title, price: anchorItem.price },
          shaped
        );
        if (myReq !== reqSeq.current) return;
        setSourceRank(ranked);
      } catch (err: any) {
        if (myReq === reqSeq.current) notify(errorLine(err));
      } finally {
        if (myReq === reqSeq.current) {
          setRankLoading(false);
          setRunning(false);
        }
      }
    },
    [notify]
  );

  /**
   * 找货源：把这一行的零售标题改写成 1688 该搜什么，然后只用 1688 搜一次。
   *
   * 为什么不用原标题搜：1688 标题是工厂话、零售标题是营销话（docs/38 §4.4），
   * 所以走 keyword.cjs 的改写（品牌+品类+规格），和 CLI 的 auto_source 同一套规则。
   */
  const handleFindSource = async (item: ShapedItem) => {
    if (!window.electronAPI?.sourceQuery) { notify('找货源需要在桌面客户端里用'); return; }
    let q;
    try {
      q = await window.electronAPI.sourceQuery(item.title);
    } catch (err: any) {
      notify(errorLine(err));
      return;
    }
    const kw = (q?.query || '').trim();
    if (!kw) { notify('没能从这条标题里提炼出查询词'); return; }

    const anchorItem: SourceAnchor = {
      platform: item.platform,
      itemId: item.itemId,
      title: item.title,
      price: item.comparablePrice ?? item.sortPrice ?? null,
      mall: item.mall || undefined,
      image: item.image || undefined,
      url: item.url || undefined,
    };
    setKeyword(kw);
    setSelected(['1688']);
    setSourceAnchor(anchorItem);
    await runSourceSearch(anchorItem, kw);
  };

  const visibleResults = useMemo(() => {
    if (!batch) return [];
    const filter = { pricedOnly, withImageOnly, lowOnly };
    const priceSort = sortKey === 'price-asc' || sortKey === 'price-desc';
    const byComparable = (a: ShapedItem, b: ShapedItem) => {
      const av = typeof a.comparablePrice === 'number' ? a.comparablePrice : Number.POSITIVE_INFINITY;
      const bv = typeof b.comparablePrice === 'number' ? b.comparablePrice : Number.POSITIVE_INFINITY;
      return sortKey === 'price-desc' ? bv - av : av - bv;
    };
    return batch.results.map((row) => {
      const sorted = sortItems(filterItems(row.shaped || [], filter), sortKey);
      const filtered = priceSort ? [...sorted].sort(byComparable) : sorted;
      const shown = topN > 0 ? filtered.slice(0, topN) : filtered;
      return {
        ...row,
        shown,
        // 被筛掉/截断的总数，界面上要说清楚
        filteredOut: (row.shaped?.length || 0) - shown.length,
      };
    });
  }, [batch, sortKey, pricedOnly, withImageOnly, lowOnly, topN]);

  // ── 同款分组（V2 迭代 3）：分组在桌面端算（grouping.cjs），这里只拿结果 ──
  const [sameItemGroups, setSameItemGroups] = useState<Array<{
    key: string;
    items: ShapedItem[];
    confidence: number;
    /** 算法给的待确认对数（缺主图证据 / 有冲突） */
    needsReview: number;
    /** 组内缺主图指纹的条数（另一个信息，别混进「待确认」） */
    missingImage: number;
    title: string;
    platformCount: number;
    spread: number | null;
    extrasCount: number;
    solo: boolean;
  }> | null>(null);
  // 看图核对（待确认组）
  const [inspect, setInspect] = useState<{ title: string; items: ShapedItem[] } | null>(null);

  /**
   * 看图核对时直接判定（V3.2 #8）：写 matches.json，关闭弹窗后组头立刻更新
   * 货源优先取 1688 那条（红线：货源只能来自 1688），没有就取第一条
   */
  const handleJudge = useCallback(
    async (item: ShapedItem, same: boolean) => {
      const group = inspect?.items || [];
      const source = group.find((x) => x.platform === '1688') || group[0];
      if (!source || source === item) return;
      const api = window.electronAPI?.saveMatches;
      if (!api) {
        notify('只有桌面客户端能记录核对结果');
        return;
      }
      try {
        await api([
          {
            sourcePlatform: source.platform,
            sourceItemId: source.itemId,
            targetPlatform: item.platform,
            targetItemId: item.itemId,
            status: same ? 'confirmed' : 'rejected',
            reason: same ? '看图核对：是同款' : '看图核对：不是同款',
            title: source.title,
            targetTitle: item.title,
          },
        ] as never);
        notify(same ? '已记为同款（写进核对库）' : '已记为不是同款（下次不再并进这组）');
      } catch (e) {
        notify(errorLine(e));
      }
    },
    [inspect, notify]
  );

  // 近 30 天位置：groupKey → 文案
  const [positions, setPositions] = useState<Record<string, { label: string; tone: 'low' | 'mid' | 'high' | 'unknown' }>>({});

  useEffect(() => {
    if (!batch || view !== 'group') return;
    const all = batch.results.filter((r) => r.ok).flatMap((r) => r.shaped || []);
    if (!all.length) {
      setSameItemGroups([]);
      return;
    }
    const payload = all.map((it) => ({
      platform: it.platform,
      itemId: it.itemId,
      title: it.title,
      price: typeof it.comparablePrice === 'number' ? it.comparablePrice : null,
      imageHash: it.imageHash || null,
    }));
    let alive = true;
    void (async () => {
      try {
        const res = await window.electronAPI?.group?.suggest?.(payload);
        if (!alive) return;
        if (!res || !res.ok) {
          setSameItemGroups([]); // 桌面端没有这个方法（旧版本）→ 退回按平台分组
          return;
        }
        const byKey = new Map(all.map((it) => [`${it.platform}:${it.itemId}`, it]));
        const groups = (res.groups || []).map((g: any, i: number) => {
          const items = (g.members || [])
            .map((m: any) => byKey.get(`${m.platform}:${m.itemId}`))
            .filter(Boolean) as ShapedItem[];
          const decisions = (g.members || []).slice(1).map((m: any) => {
            const d = g.decisionByHead?.[`${m.platform}:${m.itemId}`];
            return d;
          });
          void decisions;
          return {
            key: `S${i + 1}`,
            items,
            confidence: typeof g.confidence === 'number' ? g.confidence : 0.5,
            needsReview: 0,
            missingImage: 0,
            title: g.head?.title || items[0]?.title || '同款组',
            platformCount: typeof g.platformCount === 'number' ? g.platformCount : new Set(items.map((x) => x.platform)).size,
            spread: typeof g.spread === 'number' ? g.spread : null,
            extrasCount: Array.isArray(g.extras) ? g.extras.length : 0,
            solo: Boolean(g.solo),
          };
        });
        setSameItemGroups(groups);

        // 近 30 天位置：只算组头那个商品（组内最低价那个更有意义，但先用组头，逻辑单一）
        const nextPositions: Record<string, { label: string; tone: 'low' | 'mid' | 'high' | 'unknown' }> = {};
        await Promise.all(
          groups.map(async (g) => {
            const head = g.items[0];
            if (!head) return;
            try {
              const res = await window.electronAPI?.history?.series?.(head.platform, head.itemId);
              const st = (res?.stats || {}) as Record<string, unknown>;
              const days = typeof st.days === 'number' ? st.days : 0;
              const min = typeof st.min === 'number' ? st.min : null;
              const max = typeof st.max === 'number' ? st.max : null;
              const cur = typeof head.comparablePrice === 'number' ? head.comparablePrice : null;
              if (days < 7 || min == null || max == null || cur == null || max <= min) {
                nextPositions[g.key] = { label: '数据不足', tone: 'unknown' };
                return;
              }
              const ratio = (cur - min) / (max - min);
              nextPositions[g.key] =
                ratio <= 0.25
                  ? { label: '低位', tone: 'low' }
                  : ratio >= 0.75
                    ? { label: '高位', tone: 'high' }
                    : { label: '中位', tone: 'mid' };
            } catch {
              nextPositions[g.key] = { label: '数据不足', tone: 'unknown' };
            }
          })
        );
        setPositions(nextPositions);
      } catch {
        if (alive) setSameItemGroups([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, [batch, view]);

  const summary = batch?.summary;

  // 2026-12 改版：还没搜出结果时是「搜索引擎式」居中首页；有结果 / 配对视图 / 搜索中时，搜索区收成顶部一条
  const landing = !batch && !sourceAnchor && !running;

  return (
    <div
      className={landing ? (historyOpen ? 'search-page is-landing history-expanded' : 'search-page is-landing') : 'search-page'}
      style={landing ? { padding: '12px 28px 8px' } : { padding: '24px 32px' }}
    >
      {!landing && (
      <PageHeading
        eyebrow="SEARCH"
        title="查价"
        description="勾平台、输关键词、回车即搜。价格拆成三种口径：可比价参与最低价，到手价单独显示，区间价不参与。"
        action={
          // V3.2 #7：一屏一个主按钮 —— 主按钮是搜索，这里只留状态
          <Badge tone={isDesktop ? 'green' : 'amber'}>{isDesktop ? '桌面客户端' : 'Web 预览'}</Badge>
        }
      />
      )}

      {landing && (
        <div className="search-hero-head">
          <div className="search-hero-mark" aria-hidden="true">望</div>
          <h1 className="search-hero-title">望风起</h1>
          <p className="search-hero-sub">输入商品关键词，一次查清货源和各平台价格</p>
        </div>
      )}

      {/* ── 搜索控制（主操作区，给足空间） ── */}
      <div
        className={landing ? 'card search-panel landing' : 'card search-panel'}
        style={{
          padding: '22px 24px', marginBottom: 16,
          background: 'linear-gradient(135deg,#faf9ff 0%,#ffffff 55%)',
          border: '1px solid #e8e4ff',
        }}
      >
        {!landing && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
          <Play size={16} color="#7d6bf5" />
          <strong style={{ fontSize: 15.5 }}>发起一次搜索</strong>
          <span style={{ fontSize: 12, color: '#9a9bab' }}>选平台 → 输关键词 → 回车或点按钮</span>
        </div>
        )}

        {/* 第一行：关键词（最大） + 主按钮 */}
        <div className="search-bar" style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 14, flexWrap: 'wrap' }}>
          {landing && <Search className="search-bar-icon" size={19} aria-hidden="true" />}
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleFetch()}
            placeholder={landing ? '例如：饮水机抽水器 / 保温杯 / 冲锋衣' : '输入商品关键词，例如：饮水机抽水器 / 保温杯 / 冲锋衣'}
            aria-label="商品关键词"
            className="input search-bar-input"
            style={{
              flex: 1, minWidth: 280, padding: '13px 16px', borderRadius: 10,
              border: '1.5px solid #dcd6ff', fontSize: 15, background: '#fff',
              boxShadow: '0 1px 2px rgba(125,107,245,0.06)',
            }}
          />
          <button
            className="button primary search-bar-go"
            onClick={() => void handleFetch('all')}
            disabled={running}
            style={{ padding: '12px 26px', fontSize: 14.5, borderRadius: 10, whiteSpace: 'nowrap' }}
          >
            {running ? <RefreshCw size={16} className="spin" /> : <Play size={16} />}
            {running
              ? queue?.active && (queue.elapsedSeconds ?? 0) < 1
                ? '任务排队中…'
                : `搜索中…（${queue?.elapsedSeconds ?? 0}s）`
              : '开始搜索'}
          </button>
          <button
            className="button secondary search-bar-low"
            onClick={() => void handleFetch('lowest')}
            disabled={running}
            title="只保留带历史新低信号的商品（30/60/180天低价、再降价、历史最低）"
            style={{ padding: '12px 18px', fontSize: 13.5, borderRadius: 10, whiteSpace: 'nowrap' }}
          >
            <ArrowDownRight size={15} /> 只看历史新低
          </button>
        </div>

        {/* 第二行：平台勾选 */}
        <div className="search-platforms" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {!landing && <span style={{ fontSize: 12.5, color: '#6b6c80' }}>平台</span>}
          {FETCHABLE_PLATFORMS.map((id) => {
            const on = selected.includes(id);
            const meta = platformsList.find((p) => p.id === id);
            return (
              <label
                key={id}
                className={on ? 'platform-chip on' : 'platform-chip'}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6,
                  padding: '7px 14px', borderRadius: 999, cursor: 'pointer',
                  fontSize: 13.5, userSelect: 'none',
                  border: `1.5px solid ${on ? '#7d6bf5' : '#e4e4ec'}`,
                  background: on ? '#f3f1ff' : '#fff',
                  color: on ? '#4b3fd0' : '#6b6c80',
                  fontWeight: on ? 600 : 400,
                }}
              >
                <input type="checkbox" checked={on} onChange={() => toggleSelected(id)} style={{ accentColor: '#7d6bf5', margin: 0 }} />
                {meta?.name || id}
              </label>
            );
          })}
          <button
            type="button"
            className="button ghost small platform-all"
            onClick={() => setSelected(selected.length === FETCHABLE_PLATFORMS.length ? [] : [...FETCHABLE_PLATFORMS])}
          >
            {selected.length === FETCHABLE_PLATFORMS.length ? '全不选' : '全选'}
          </button>
          {!landing && (
          <span style={{ fontSize: 11.5, color: '#b8b9c6' }}>
            已选 {selected.length} 个 · 不同平台并发，同平台自动排队
          </span>
          )}
        </div>

        {/* 落地态：「只看历史新低」放在平台下面一行（仍是原来的按钮，点了就按历史新低搜） */}
        {landing && (
          <div className="search-low-row">
            <button
              type="button"
              className="search-low-link"
              onClick={() => void handleFetch('lowest')}
              disabled={running}
              title="只保留带历史新低信号的商品（30/60/180天低价、再降价、历史最低）"
            >
              <ArrowDownRight size={14} /> 只看历史新低
            </button>
          </div>
        )}
      </div>

      {/* ── 搜索历史 ── */}
      <div className={landing ? 'card search-history landing' : 'card search-history'} style={{ padding: 0, marginBottom: 18, overflow: 'hidden' }}>
        <button
          type="button"
          className="search-history-toggle"
          onClick={() => setHistoryOpen((v) => !v)}
          style={{
            width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '13px 18px', background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <History size={16} color="#6b6c80" />
            <strong style={{ fontSize: 14.5 }}>最近搜索</strong>
            <span style={{ fontSize: 12, color: '#9a9bab' }}>
              {history.length ? `${history.length} 条记录` : '还没有记录'}
            </span>
          </div>
          <span style={{ fontSize: 12, color: '#7d6bf5' }}>{historyOpen ? '收起' : '展开'}</span>
        </button>

        {historyOpen && (
          <div style={{ borderTop: '1px solid #f2f3f5', padding: '12px 18px' }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 10 }}>
              <input
                value={historyKeyword}
                onChange={(e) => setHistoryKeyword(e.target.value)}
                placeholder="按关键词筛选历史"
                style={{ flex: 1, padding: '6px 10px', borderRadius: 6, border: '1px solid #e0e0e8', fontSize: 13 }}
              />
              <button className="button secondary small" onClick={() => void loadHistory()}>
                <RefreshCw size={13} /> 刷新
              </button>
            </div>

            {history.length === 0 ? (
              <p style={{ fontSize: 13, color: '#a0a1ad', margin: '8px 0' }}>
                跑一次搜索就会自动记录，之后可以在这里回看或重搜。
              </p>
            ) : (
              <div className="search-history-list" style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
                {history.map((h) => (
                  <div
                    key={h.id}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px',
                      border: '1px solid #f0f0f5', borderRadius: 8, background: '#fcfcfe',
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13.5, color: '#1b1b26', display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong style={{ fontWeight: 600 }}>{h.keyword}</strong>
                        {h.mode === 'lowest' && (
                          <span style={{ fontSize: 10.5, color: '#fff', background: '#e0305c', borderRadius: 999, padding: '1px 6px' }}>
                            历史新低
                          </span>
                        )}
                        <span style={{ fontSize: 11.5, color: '#9a9bab' }}>{h.totalCount} 条</span>
                        {h.okPlatforms != null && h.platformCount != null && h.okPlatforms < h.platformCount && (
                          <span style={{ fontSize: 11.5, color: '#c2410c' }}>{h.okPlatforms}/{h.platformCount} 平台成功</span>
                        )}
                      </div>
                      <div style={{ fontSize: 11.5, color: '#9a9bab', marginTop: 2 }}>
                        {new Date(h.observedAt).toLocaleString('zh-CN', { hour12: false })} · {(h.platforms || []).join(' / ')}
                      </div>
                    </div>
                    <button className="button secondary small" onClick={() => void handleOpenHistory(h)}>回看</button>
                    <button className="button secondary small" onClick={() => void handleRefetch(h)} disabled={running}>
                      <RotateCw size={12} /> 重搜
                    </button>
                    <button
                      className="button ghost small"
                      onClick={() => void handleDeleteHistory(h)}
                      title="删除这条历史"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── 找货源配对视图（iter46）──
          从「今日」或结果行进来时，锚点记在这里：上面是那件零售商品，
          下面是 1688 货源按「疑似同款 / 同类可替代 / 否掉」分档，并算出差价。 */}
      {sourceAnchor && (
        <div className="card" style={{ padding: '14px 16px', marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
            <Search size={14} color="#7d6bf5" />
            <strong style={{ fontSize: 13 }}>给这一件找货源</strong>
            <span style={{ fontSize: 11.5, color: '#8a8b9c' }}>
              查询「{keyword}」· 只搜 1688 · 未核同款，差价只是粗算
            </span>
            <span style={{ flex: 1 }} />
            <button
              className="button ghost small"
              style={{ fontSize: 11.5 }}
              onClick={() => {
                setSourceAnchor(null);
                setSourceRank(null);
                setSourceFail(null);
              }}
            >
              退出配对视图
            </button>
          </div>

          {/* 锚点卡 */}
          <div style={{ display: 'flex', gap: 10, padding: '10px 12px', background: '#faf9ff', border: '1px solid #e8e4ff', borderRadius: 10 }}>
            {sourceAnchor.image ? (
              <img
                src={sourceAnchor.image}
                alt=""
                style={{ width: 54, height: 54, borderRadius: 8, objectFit: 'cover', flexShrink: 0 }}
              />
            ) : (
              <div style={{ width: 54, height: 54, borderRadius: 8, background: '#eeeef5', flexShrink: 0 }} />
            )}
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12.5, marginBottom: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {sourceAnchor.title}
              </div>
              <div style={{ fontSize: 11.5, color: '#6b6c80' }}>
                <Platform name={sourceAnchor.platform} compact />
                {sourceAnchor.mall ? ` · ${sourceAnchor.mall}` : ''}
                {sourceAnchor.price != null ? ` · 零售 ¥${sourceAnchor.price}` : ' · 零售价未知'}
              </div>
            </div>
          </div>

          {/* 没拿到货源：说清原因，不冒充「找不到同款」 */}
          {sourceFail && (
            <div style={{ marginTop: 10, padding: '10px 12px', background: '#fff8ec', border: '1px solid #f3d9a8', borderRadius: 10, fontSize: 12.5 }}>
              <strong>{sourceFail.platform} 没拿到货源</strong>
              <div style={{ color: '#8a5a00', marginTop: 3 }}>{sourceFail.reason}</div>
              <div style={{ color: '#8a8b9c', marginTop: 3 }}>
                这不是「1688 上没有这件货」，只是这次没取到。配额恢复或验证过了之后点下面的按钮重试。
              </div>
              <button
                className="button small"
                style={{ marginTop: 8 }}
                onClick={() => void runSourceSearch(sourceAnchor, keyword)}
                disabled={running}
              >
                <RefreshCw size={12} className={running ? 'spin' : ''} /> 重试
              </button>
            </div>
          )}

          {rankLoading && !sourceFail && (
            <div style={{ marginTop: 10, fontSize: 12.5, color: '#8a8b9c' }}>正在和锚点逐条比对…</div>
          )}

          {/* 配对结果 */}
          {sourceRank && !sourceFail && (
            <>
              <div style={{ marginTop: 10, fontSize: 12, color: '#6b6c80' }}>
                货源 {sourceRank.counts.likely + sourceRank.counts.comparable + sourceRank.counts.weak + sourceRank.counts.rejected} 条：
                {sourceRank.counts.confirmed > 0 && (
                  <>你确认过 <strong>{sourceRank.counts.confirmed}</strong> · </>
                )}
                疑似同款 <strong>{sourceRank.counts.likely}</strong> · 同类可替代 <strong>{sourceRank.counts.comparable}</strong> ·
                否掉 <strong>{sourceRank.counts.rejected}</strong>
                {sourceRank.counts.likely === 0 && (
                  <span style={{ color: '#8a8b9c' }}>（没有图证据时不敢判「同款」，最多到「可替代」）</span>
                )}
              </div>

              {sourceRank.items.length ? (
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, marginTop: 6 }}>
                  <thead>
                    <tr style={{ color: '#8a8b9c', fontSize: 11.5, textAlign: 'left' }}>
                      <th style={{ padding: '6px 4px', fontWeight: 500 }}>货源</th>
                      <th style={{ padding: '6px 4px', fontWeight: 500, width: 84 }}>货源价</th>
                      <th style={{ padding: '6px 4px', fontWeight: 500, width: 100 }}>差价 / 倍数</th>
                      <th style={{ padding: '6px 4px', fontWeight: 500, width: 64 }}>相似</th>
                      <th style={{ padding: '6px 4px', fontWeight: 500, width: 92 }}>档位</th>
                      <th style={{ padding: '6px 4px', fontWeight: 500, width: 44 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {sourceRank.items.map((r) => {
                      const gap =
                        sourceAnchor.price != null && r.price != null
                          ? Number((sourceAnchor.price - r.price).toFixed(2))
                          : null;
                      return (
                        <tr key={`${r.platform}-${r.itemId}`} style={{ borderTop: '1px solid #f2f3f5' }}>
                          <td style={{ padding: '7px 4px', maxWidth: 380 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                              {r.image ? (
                                <img
                                  src={r.image}
                                  alt=""
                                  loading="lazy"
                                  onError={(e) => {
                                    e.currentTarget.style.visibility = 'hidden';
                                  }}
                                  style={{ width: 30, height: 30, borderRadius: 6, objectFit: 'cover', flexShrink: 0, background: '#f4f4f8' }}
                                />
                              ) : (
                                <div style={{ width: 30, height: 30, borderRadius: 6, background: '#f4f4f8', flexShrink: 0 }} />
                              )}
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</span>
                            </div>
                          </td>
                          <td style={{ padding: '7px 4px' }} className="num">
                            {r.price == null ? '—' : `¥${r.price}`}
                          </td>
                          <td style={{ padding: '7px 4px' }}>
                            {gap == null ? (
                              <span style={{ color: '#a0a1ad' }}>—</span>
                            ) : (
                              <>
                                <div style={{ color: gap > 0 ? '#1f7a4d' : '#a13a1c' }}>
                                  {gap > 0 ? `+¥${gap}` : `−¥${Math.abs(gap)}`}
                                </div>
                                {r.priceMultiple != null && (
                                  <div style={{ fontSize: 11, color: '#8a8b9c' }}>{r.priceMultiple} 倍</div>
                                )}
                              </>
                            )}
                          </td>
                          <td style={{ padding: '7px 4px', color: '#6b6c80' }}>{Math.round(r.titleSim * 100)}%</td>
                          <td style={{ padding: '7px 4px' }}>
                            {r.tier === 'confirmed' ? (
                              <Badge tone="green">你确认过</Badge>
                            ) : r.tier === 'likely' ? (
                              <Badge tone="green">疑似同款</Badge>
                            ) : (
                              <Badge tone="purple">可替代</Badge>
                            )}
                            {r.sameImage ? (
                              <div style={{ fontSize: 10.5, color: '#1f7a4d' }}>同一张主图</div>
                            ) : r.imageSim != null ? (
                              <div style={{ fontSize: 10.5, color: '#8a8b9c' }}>图 {Math.round(r.imageSim * 100)}%</div>
                            ) : r.needsImageCheck ? (
                              <div style={{ fontSize: 10.5, color: '#a0a1ad' }}>缺图证据</div>
                            ) : null}
                          </td>
                          <td style={{ padding: '7px 4px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <button
                              className="button ghost small"
                              style={{ fontSize: 11, padding: '2px 6px' }}
                              onClick={() => void handleJudgeSource(sourceAnchor, r, true)}
                              title="确认这条就是它的货源（写进核对库，下次直接命中）"
                            >
                              是同款
                            </button>
                            <button
                              className="button ghost small"
                              style={{ fontSize: 11, padding: '2px 6px', marginLeft: 4 }}
                              onClick={() => void handleJudgeSource(sourceAnchor, r, false)}
                              title="不是同一件（下次不再推荐）"
                            >
                              不是
                            </button>
                            <button
                              className="button ghost small"
                              style={{ fontSize: 11.5, marginLeft: 4 }}
                              onClick={() => window.electronAPI?.openInApp?.('1688', r.url)}
                              title="在 1688 内置视窗打开这条货源"
                            >
                              <ArrowUpRight size={12} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <div style={{ marginTop: 8, fontSize: 12.5, color: '#6b6c80' }}>
                  这次 1688 回来的 {sourceRank.counts.weak + sourceRank.counts.rejected} 条里没有能当货源的。
                  {sourceRank.rejected.length > 0 && ' 被否掉的：'}
                  {sourceRank.rejected.slice(0, 3).map((r, i) => (
                    <div key={i} style={{ fontSize: 11.5, color: '#a13a1c', marginTop: 3 }}>
                      「{r.title.slice(0, 24)}」← {r.conflicts.join('；')}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── 结果 ── */}
      {batch && (
        <>
          {/* 结论条：配对视图下隐藏（那边有锚点自己的「货源 N 条 / 差价」，两套结论并排会互相打架） */}
          {!sourceAnchor && (
          <div
            className="card"
            style={{
              padding: '16px 20px', marginBottom: 14,
              background: 'linear-gradient(120deg,#f7f5ff 0%,#fff7f8 100%)',
              border: '1px solid #ece9fb',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 18, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontSize: 11.5, color: '#8a8b9c' }}>货源中位</div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: '#1b1b26' }}>
                    {summary?.sourceMedian != null ? `¥${summary.sourceMedian}` : '—'}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11.5, color: '#8a8b9c' }}>零售中位</div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: '#1b1b26' }}>
                    {summary?.retailMedian != null ? `¥${summary.retailMedian}` : '—'}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11.5, color: '#8a8b9c' }}>粗算价差</div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: summary?.multiple ? '#e0305c' : '#a0a1ad' }}>
                    {summary?.multiple ? `${summary.multiple}×` : '—'}
                  </div>
                </div>
                <div style={{ fontSize: 12.5, color: '#5c5d70', maxWidth: 320, lineHeight: 1.6 }}>
                  {conclusionText(summary)}
                </div>
              </div>
              <div style={{ fontSize: 11.5, color: '#9a9bab', textAlign: 'right', lineHeight: 1.7 }}>
                <div>{batch.keyword} · {summary?.totalCount ?? 0} 条 · {batch.durationMs ? Math.round(batch.durationMs / 1000) + 's' : '串行'}</div>
                <div>页面抓取值 {fmtTime(batch.observedAt)}，未核同款，非利润</div>
              </div>
            </div>
          </div>

          )}

          {/* 排序筛选 */}
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
            <SlidersHorizontal size={14} color="#8a8b9c" />
            <select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as SortKey)}
              style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #e0e0e8', fontSize: 13 }}
            >
              {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
            <label style={{ fontSize: 12.5, color: '#6b6c80', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input type="checkbox" checked={pricedOnly} onChange={(e) => setPricedOnly(e.target.checked)} /> 只看有价格的
            </label>
            <label style={{ fontSize: 12.5, color: '#6b6c80', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input type="checkbox" checked={withImageOnly} onChange={(e) => setWithImageOnly(e.target.checked)} /> 只看有图的
            </label>
            <label style={{ fontSize: 12.5, color: '#e0305c', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input type="checkbox" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} /> 只看历史新低
            </label>
            {view === 'flat' && (
            <label style={{ fontSize: 12.5, color: '#6b6c80', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              每平台前
              <select
                value={topN}
                onChange={(e) => setTopN(Number(e.target.value))}
                style={{ padding: '3px 8px', borderRadius: 6, border: '1px solid #e0e0e8', fontSize: 12.5 }}
              >
                {[5, 10, 20, 0].map((n) => (
                  <option key={n} value={n}>{n === 0 ? '全部' : `${n} 条`}</option>
                ))}
              </select>
            </label>
            )}
            {view === 'group' && (
              <span style={{ fontSize: 11.5, color: '#a0a1ad' }}>同款视图展示全部结果（不按平台截断）</span>
            )}
          </div>

          {/* 部分平台失败：结果顶部固定一条，避免「同款视图里看不到失败」（V3.2-4） */}
          {(() => {
            const failed = (batch?.results || []).filter((r) => !r.ok);
            if (!failed.length) return null;
            return (
              <div
                className="card"
                style={{
                  padding: '9px 12px', marginBottom: 10, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap',
                  background: '#fff8e6', border: '1px solid #f2e0b0', color: '#8a5a00', fontSize: 12.5,
                }}
              >
                <ShieldAlert size={14} />
                <span style={{ flex: 1, minWidth: 200 }}>
                  {failed.length} 个平台没拉到：{failed.map((r) => `${r.name || r.platform}（${r.guard || '失败'}）`).join('、')}
                </span>
                {failed.slice(0, 2).map((r) => (
                  <button
                    key={r.platform}
                    className="btn xs secondary"
                    style={{ background: '#fff' }}
                    onClick={() => void handleGoVerify(r.platform, r.verifyUrl)}
                  >
                    处理 {r.name || r.platform}
                  </button>
                ))}
              </div>
            );
          })()}

          {view === 'group' && sameItemGroups && sameItemGroups.length > 0 && sameItemGroups.every((g) => g.platformCount <= 1) && (
            <div className="card" style={{ padding: '9px 12px', marginBottom: 10, fontSize: 12.5, color: '#6b6c80', background: '#faf9ff', border: '1px solid #e8e4ff' }}>
              这次搜索里<strong>没有跨平台同款</strong>：各平台卖的是不同品类（比如 1688 是床上桌、淘宝是边几）。
              换个更具体的型号词（带品牌/容量/尺寸）更容易比出价差。
            </div>
          )}

          {/* 结果区工具条：视图切换（记住选择） */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '4px 0 10px', flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontSize: 12.5, color: '#8a8b9c' }}>
              {visibleResults.filter((r) => r.ok).length} 个平台 · {visibleResults.reduce((n, r) => n + r.shown.length, 0)} 条
              {view === 'source'
                ? ' · 货源→零售（1688 便宜 / 别的平台能卖）'
                : view === 'group'
                ? sameItemGroups && sameItemGroups.length
                  ? (() => {
                      const multi = sameItemGroups.filter((g) => g.platformCount > 1).length;
                      const solo = sameItemGroups.length - multi;
                      return ` · 跨平台 ${multi} 组 · 单平台 ${solo} 组`;
                    })()
                  : ' · 按平台分组（桌面端未返回分组建议，已降级）'
                : ' · 平铺'}
            </span>
            <div className="segmented" style={{ margin: 0 }} role="tablist" aria-label="结果视图">
              {([['group', '分组'], ['source', '货源→零售'], ['flat', '平铺']] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={view === k}
                  className={`segmented-item ${view === k ? 'active' : ''}`}
                  onClick={() => switchView(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* 分组结果卡（§5.2 / §4 迭代3）：有同款分组就用同款组，否则退回按平台 */}
          {view === 'group'
            ? (() => {
                const filter = { pricedOnly, withImageOnly, lowOnly };

                // 1) 同款分组（桌面端算好）
                if (sameItemGroups && sameItemGroups.length) {
                  const groupedKeys = new Set<string>();
                  const cards: ReactElement[] = [];
                  sameItemGroups.forEach((g) => {
                    const items = sortItems(filterItems(g.items, filter), sortKey);
                    items.forEach((it) => groupedKeys.add(`${it.platform}:${it.itemId}`));
                    if (!items.length) return;
                    const platforms = [...new Set(items.map((it) => it.platform))];
                    const { minComparable, minSource } = summarizeGroup(items);
                    cards.push(
                      <GroupCard
                        key={g.key}
                        model={{
                          key: g.key,
                          name: g.title.length > 26 ? g.title.slice(0, 26) + '…' : g.title,
                          platform: platforms[0],
                          platformExtra: Math.max(0, platforms.length - 1),
                          count: items.length,
                          minComparable,
                          minSource,
                          ok: true,
                          kind: 'same-item',
                          confidence: g.confidence,
                          // V3.2 #9：待确认用分组算法给的数，缺主图单独显示「缺图 N」
                          needsReview: typeof g.needsReview === 'number' ? g.needsReview : 0,
                          missingImage: items.filter((it) => !it.imageHash).length,
                          position: positions[g.key] || null,
                          platformCount: g.platformCount,
                          spread: g.spread,
                          extrasCount: g.extrasCount,
                          solo: g.solo,
                        }}
                        collapsed={collapsed.has(g.key)}
                        onToggle={() => toggleGroup(g.key)}
                        onCompare={goCompare}
                        onInspect={() => setInspect({ title: g.title, items })}
                        onCost={(() => {
                          const picked = pickSourceAndRetail(items);
                          // 有 1688 → 一件代发；没有供货渠道但有零售价 → 按自备货带过去，件数留空让人填
                          const fallbackRetail = items
                            .filter((x) => typeof x.comparablePrice === 'number' && x.platform !== '1688')
                            .sort((a, b) => (a.comparablePrice as number) - (b.comparablePrice as number))[0];
                          if (!picked.source && !fallbackRetail) return undefined;
                          return () => {
                            const useDropship = Boolean(picked.source);
                            const source = useDropship ? picked.source! : fallbackRetail!;
                            try {
                              localStorage.setItem(
                                'wfq.cost.carry',
                                JSON.stringify({
                                  title: g.title,
                                  // 平台跟着售价参考那条走，不再写死淘宝
                                  platform: picked.medianItem?.platform || 'taobao',
                                  source: {
                                    price: source.comparablePrice ?? null,
                                    platform: source.platform,
                                    channel: useDropship ? '1688' : 'retail',
                                    mode: useDropship ? 'dropship' : 'stock',
                                    shipping:
                                      source.shipping ? (source.shipping.included ? 0 : source.shipping.value) : undefined,
                                  },
                                  mode: useDropship ? 'dropship' : 'stock',
                                  // 没有供货渠道：测算页要提示「可以切自备货或手填直供价」
                                  noSupplyChannel: !useDropship,
                                  // 1688 商品的 offerId：测算页用它读代发口径（代发价/包邮/重量尺寸）
                                  dropshipOfferId: useDropship ? source.itemId : undefined,
                                  listPrice: picked.median,
                                  // 全网最低零售价（竞品），测算页据此判断还有没有空间
                                  marketLow: (() => {
                                    const rest = items.filter((x) => typeof x.comparablePrice === 'number' && x !== source);
                                    if (!rest.length) return null;
                                    const low = rest.reduce((best, x) => ((x.comparablePrice as number) < (best.comparablePrice as number) ? x : best), rest[0]);
                                    return { price: low.comparablePrice, platform: low.platform };
                                  })(),
                                  itemIds: items.map((x) => `${x.platform}:${x.itemId}`),
                                  at: Date.now(),
                                })
                              );
                            } catch {
                              /* 忽略 */
                            }
                            window.location.hash = 'costing';
                          };
                        })()}
                        costDisabledReason={undefined}
                      >
                        {items.map((item, i) => (
                          <ItemRow
                            key={`${item.platform}-${item.itemId}`}
                            item={item}
                            index={i}
                            groupMedian={comparableMedian(items)}
                            watched={watchKeys.has(`${item.platform}:${item.itemId}`)}
                            onToggleWatch={handleToggleWatch}
                            onOpenInApp={handleOpenInApp}
                            onCopy={handleCopy}
                            onZoom={setZoomImage}
                            onFindSource={handleFindSource}
                          />
                        ))}
                      </GroupCard>
                    );
                  });

                  // 2) 未归组：没被任何同款组收走的商品（§4 迭代3 第 4 条）
                  const leftovers = sortItems(
                    filterItems(
                      batch!.results
                        .filter((r) => r.ok)
                        .flatMap((r) => r.shaped || [])
                        .filter((it) => !groupedKeys.has(`${it.platform}:${it.itemId}`)),
                      filter
                    ),
                    sortKey
                  );
                  if (leftovers.length) {
                    const { minComparable, minSource } = summarizeGroup(leftovers);
                    cards.push(
                      <GroupCard
                        key="__ungrouped"
                        model={{
                          key: '__ungrouped',
                          name: '未归组',
                          platform: leftovers[0].platform,
                          count: leftovers.length,
                          minComparable,
                          minSource,
                          ok: true,
                          kind: 'same-item',
                          confidence: 0,
                        }}
                        collapsed={collapsed.has('__ungrouped')}
                        onToggle={() => toggleGroup('__ungrouped')}
                        onCompare={goCompare}
                      >
                        {leftovers.map((item, i) => (
                          <ItemRow
                            key={`${item.platform}-${item.itemId}`}
                            item={item}
                            index={i}
                            groupMedian={comparableMedian(leftovers)}
                            watched={watchKeys.has(`${item.platform}:${item.itemId}`)}
                            onToggleWatch={handleToggleWatch}
                            onOpenInApp={handleOpenInApp}
                            onCopy={handleCopy}
                            onZoom={setZoomImage}
                            onFindSource={handleFindSource}
                          />
                        ))}
                      </GroupCard>
                    );
                  }
                  return <>{cards}</>;
                }

                // 3) 退化：按平台分组（桌面端还没有 group:suggest 时）
                return visibleResults.map((row) => {
                  const key = row.platform;
                  const { minComparable, minSource } = summarizeGroup(row.shown);
                  return (
                    <GroupCard
                      key={key}
                      model={{
                        key,
                        name: row.name || row.platform,
                        platform: row.platform,
                        count: row.shaped?.length || 0,
                        minComparable,
                        minSource,
                        durationMs: row.durationMs,
                        ok: row.ok,
                        kind: 'platform',
                      }}
                      collapsed={collapsed.has(key)}
                      onToggle={() => toggleGroup(key)}
                      onCompare={goCompare}
                      errorSlot={
                        <div style={{ padding: '14px 16px' }}>
                          <p style={{ margin: '0 0 10px', fontSize: 13, color: '#c62828' }}>{row.message}</p>
                          {(row.needsVerification || row.needsLogin || row.guard === 'verification') && (
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                              <ShieldAlert size={14} color="#b26a00" />
                              <span style={{ fontSize: 12.5, color: '#7a4b00' }}>需要你在内置视窗里手动处理一次</span>
                              <button className="button primary small" onClick={() => void handleGoVerify(row.platform, row.verifyUrl)}>
                                <ArrowRight size={13} /> 去验证
                              </button>
                              <button className="button secondary small" onClick={() => void handleSolveSlider(row.platform)} disabled={solving}>
                                <RefreshCw size={13} className={solving ? 'spin' : ''} /> 尝试拖滑块
                              </button>
                            </div>
                          )}
                        </div>
                      }
                    >
                      {row.shown.length === 0 ? (
                        <div style={{ padding: '20px 16px', textAlign: 'center', color: '#a0a1ad', fontSize: 13 }}>
                          当前筛选条件下没有商品
                        </div>
                      ) : (
                        row.shown.map((item, i) => (
                          <ItemRow
                            key={`${item.platform}-${item.itemId}`}
                            item={item}
                            index={i}
                            groupMedian={comparableMedian(row.shown)}
                            watched={watchKeys.has(`${item.platform}:${item.itemId}`)}
                            onToggleWatch={handleToggleWatch}
                            onOpenInApp={handleOpenInApp}
                            onCopy={handleCopy}
                            onZoom={setZoomImage}
                            onFindSource={handleFindSource}
                          />
                        ))
                      )}
                    </GroupCard>
                  );
                });
              })()
            : view === 'source'
              ? (() => {
                  // 货源 → 零售：只关心「一个平台便宜、另一个平台能卖」的组
                  const groups = sameItemGroups || [];
                  const picked = groups
                    .map((g) => {
                      const r = pickSourceAndRetail(g.items);
                      // 红线：没有 1688 货源就不算「货源→零售」；售价参考必须有淘宝/京东的中位数
                      if (!r.source || r.median == null || !r.medianItem) return null;
                      const sourcePrice = r.source.comparablePrice as number;
                      // 价差给区间：最低零售价 → 中位数（不再只拿「最贵那条」当卖价）
                      const lowSpread = r.min != null ? Number((r.min / sourcePrice).toFixed(2)) : null;
                      // 全网最低零售价（竞品）：所有渠道里最便宜的那个（含比价站）
                      const allRest = g.items.filter(
                        (x) => x !== r.source && typeof x.comparablePrice === 'number' && Number.isFinite(x.comparablePrice)
                      );
                      const lowest = allRest.length
                        ? allRest.reduce((best, x) => ((x.comparablePrice as number) < (best.comparablePrice as number) ? x : best), allRest[0])
                        : null;
                      const midSpread = Number((r.median / sourcePrice).toFixed(2));
                      return {
                        key: g.key,
                        source: r.source,
                        sellable: r.sellable,
                        aggregates: r.aggregates,
                        others: r.others,
                        median: r.median,
                        medianItem: r.medianItem,
                        lowSpread,
                        midSpread,
                        lowest,
                        confidence: g.confidence,
                        title: g.title,
                      };
                    })
                    .filter(Boolean) as Array<{
                      key: string;
                      source: ShapedItem;
                      sellable: ShapedItem[];
                      aggregates: ShapedItem[];
                      others: ShapedItem[];
                      median: number;
                      medianItem: ShapedItem;
                      lowSpread: number | null;
                      midSpread: number;
                      lowest: ShapedItem | null;
                      confidence: number;
                      title: string;
                    }>;

                  if (!picked.length) {
                    return (
                      <div className="card" style={{ padding: '18px 20px', fontSize: 12.5, color: '#6b6c80', lineHeight: 2 }}>
                        <div style={{ fontWeight: 600, color: '#1b1b26', marginBottom: 4 }}>这一批里没有「1688 便宜、别的平台能卖」的配对</div>
                        <div>原因通常是：1688 和其它平台卖的不是同一个东西（品类相同但型号不同），或者老快照没有主图指纹只能靠标题。</div>
                        <div style={{ marginTop: 6 }}>
                          建议：① 搜更具体的型号词（带品牌/容量/尺寸）② 有主图指纹的新数据更容易配对上 ③ 也可以去
                          <a href="#compare" style={{ color: '#4b3fd0', margin: '0 4px' }}>比价页</a>
                          手工标一个货源核对。
                        </div>
                      </div>
                    );
                  }

                  return picked
                    .sort((a, b) => b.midSpread - a.midSpread)
                    .map((row) => (
                      <div key={row.key} className="card" style={{ padding: 12, marginBottom: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
                          <strong style={{ fontSize: 13.5, maxWidth: 430, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {row.title}
                          </strong>
                          <span
                            title={`售价按${row.medianItem.platform === 'jd' ? '京东' : '淘宝'}中位数 ¥${row.median.toFixed(2)} 计算；区间下限是这批里最低的零售价`}
                            style={{ fontSize: 11, fontWeight: 700, color: '#a13a1c', background: '#fdeee8', border: '1px solid #f6cbb8', borderRadius: 999, padding: '0 7px' }}
                          >
                            价差 {row.lowSpread != null && row.lowSpread !== row.midSpread ? `${row.lowSpread}–${row.midSpread}×` : `${row.midSpread}×`}
                          </span>
                          <span style={{ fontSize: 11, color: '#8a8b9c' }}>可信 {Math.round((row.confidence || 0) * 100)}%</span>
                          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                            <button
                              className="btn xs secondary"
                              onClick={() => {
                                try {
                                  localStorage.setItem(
                                    'wfq.cost.carry',
                                    JSON.stringify({
                                      title: row.title,
                                      // 平台跟着中位数那条走，不再写死淘宝
                                      platform: row.medianItem.platform,
                                      source: {
                                        price: row.source.comparablePrice,
                                        platform: row.source.platform,
                                        shipping: row.source.shipping ? (row.source.shipping.included ? 0 : row.source.shipping.value) : undefined,
                                      },
                                      // 售价用中位数，不用最贵那条
                                      listPrice: row.median,
                                      at: Date.now(),
                                    })
                                  );
                                } catch {
                                  /* 忽略 */
                                }
                                window.location.hash = 'costing';
                              }}
                            >
                              去测算
                            </button>
                            <button className="btn xs ghost" onClick={goCompare}>
                              去比价核对
                            </button>
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: 10, alignItems: 'stretch', flexWrap: 'wrap' }}>
                          <div style={{ flex: '0 0 260px', background: '#f2fbf6', border: '1px solid #cdeadd', borderRadius: 10, padding: 9 }}>
                            <div style={{ fontSize: 11, color: '#127a45', fontWeight: 600, marginBottom: 4 }}>货源 · 1688 代发价</div>
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                              <Platform name={row.source.platform} compact />
                              <strong className="num" style={{ fontSize: 16 }}>¥{row.source.comparablePrice?.toFixed(2)}</strong>
                            </div>
                            <div style={{ fontSize: 11.5, color: '#6b6c80', marginTop: 3, maxHeight: 32, overflow: 'hidden' }}>{row.source.title}</div>
                          </div>

                          <div style={{ flex: 1, minWidth: 260 }}>
                            <div style={{ fontSize: 11, color: '#a13a1c', fontWeight: 600, marginBottom: 4 }}>
                              售价参考 · 淘宝/京东中位数 ¥{row.median.toFixed(2)}
                            </div>
                            {row.sellable.map((r) => {
                              const p = r.comparablePrice as number;
                              const sp = Number((p / ((row.source.comparablePrice as number) || 1)).toFixed(2));
                              const isMedian = r === row.medianItem;
                              return (
                                <div key={`${r.platform}:${r.itemId}`} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '2px 0', fontSize: 12.5, fontWeight: isMedian ? 600 : 400 }}>
                                  <Platform name={r.platform} compact />
                                  <strong className="num">¥{p.toFixed(2)}</strong>
                                  <span style={{ color: sp >= 2 ? '#127a45' : '#8a8b9c' }}>×{sp}</span>
                                  {isMedian && <span style={{ fontSize: 10.5, color: '#4b3fd0', background: '#f0eeff', borderRadius: 999, padding: '0 6px' }}>算这个</span>}
                                  <span style={{ color: '#a0a1ad', fontSize: 11.5, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</span>
                                </div>
                              );
                            })}

                            {row.lowest && (
                              <div style={{ marginTop: 4, fontSize: 11.5, color: '#6b6c80' }}>
                                全网最低零售价（竞品）：
                                <strong className="num" style={{ color: '#1b1b26', marginLeft: 4 }}>
                                  ¥{(row.lowest.comparablePrice as number).toFixed(2)}
                                </strong>
                                <span style={{ marginLeft: 4 }}>（{row.lowest.platform === 'gwdang' ? '购物党' : row.lowest.platform === 'manmanbuy' ? '慢慢买' : row.lowest.platform}）</span>
                                {(row.lowest.comparablePrice as number) <= (row.source.comparablePrice as number) && (
                                  <span style={{ marginLeft: 6, color: '#b3261e' }}>已经比货源价还低，这单没得做</span>
                                )}
                              </div>
                            )}

                            {(row.others.length > 0 || row.aggregates.length > 0) && (
                              <div style={{ marginTop: 5, paddingTop: 5, borderTop: '1px dashed #f0f0f6', fontSize: 11.5, color: '#8a8b9c' }}>
                                {row.others.length > 0 && (
                                  <div>其它渠道（手动填价，不参与中位数）：{row.others.map((o) => `${o.platform === 'pdd' ? '拼多多' : o.platform === 'douyin' ? '抖音' : o.platform} ¥${(o.comparablePrice as number).toFixed(2)}`).join(' · ')}</div>
                                )}
                                {row.aggregates.length > 0 && (
                                  <div title="购物党/慢慢买是聚合比价站，价格来自别处，不能当售价参考">
                                    市场参考（比价站，不算价差）：{row.aggregates.map((o) => `${o.platform === 'gwdang' ? '购物党' : o.platform === 'manmanbuy' ? '慢慢买' : o.platform} ¥${(o.comparablePrice as number).toFixed(2)}`).join(' · ')}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ));
                })()
            : (() => {
                const flat = visibleResults.filter((r) => r.ok).flatMap((r) => r.shown);
                // 平铺时也要有参照：按平台各算一次中位价（以前传 null，异常价标记等于失效）
                const medianByPlatform = new Map<string, number | null>();
                for (const r of visibleResults) {
                  if (!r.ok) continue;
                  medianByPlatform.set(r.platform, comparableMedian(r.shown));
                }
                return (
                  <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
                    {flat.length === 0 ? (
                      <div style={{ padding: '22px 16px', textAlign: 'center', color: '#a0a1ad', fontSize: 13 }}>
                        当前筛选条件下没有商品
                      </div>
                    ) : (
                      flat.map((item, i) => (
                        <ItemRow
                          key={`${item.platform}-${item.itemId}`}
                          item={item}
                          index={i}
                          groupMedian={medianByPlatform.get(item.platform) ?? null}
                          onFindSource={handleFindSource}
                          watched={watchKeys.has(`${item.platform}:${item.itemId}`)}
                          onToggleWatch={handleToggleWatch}
                          onOpenInApp={handleOpenInApp}
                          onCopy={handleCopy}
                          onZoom={setZoomImage}
                        />
                      ))
                    )}
                  </div>
                );
              })()}
        </>
      )}

      {!batch && !landing && (
        <Notice tone="info">
          勾选平台后输入关键词即可并发搜索。不同平台各有独立会话，互不影响；
          <strong>同一平台若还没过最小间隔，会自动排队等待（最多 45 秒），无需你再点一次</strong>。
          排队期间不能提交新查询。
        </Notice>
      )}

      {running && (
        <Notice tone="amber">
          任务执行中{queue?.keyword ? `：${queue.keyword}` : ''}（已 {queue?.elapsedSeconds ?? 0} 秒）。
          被限流的平台会自动排队，**不需要重复点击**；排队期间提交新查询会被拒绝。
        </Notice>
      )}

      {/* 待确认组：并排看主图核对（标题一样≠同款） */}
      {inspect && (
        <GroupInspect
          title={inspect.title}
          items={inspect.items}
          onClose={() => setInspect(null)}
          watchedKeys={watchKeys}
          onToggleWatch={handleToggleWatch}
          onOpenInApp={handleOpenInApp}
          onJudge={handleJudge}
        />
      )}

      {/* 点缩略图放大看图：1688 主图在 96px 下看不清细节 */}
      {zoomImage && (
        <div
          onClick={() => setZoomImage(null)}
          style={{
            position: 'fixed', inset: 0, zIndex: 400, background: 'rgba(16,16,24,0.72)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 32, cursor: 'zoom-out',
          }}
        >
          <img
            src={zoomImage}
            alt=""
            referrerPolicy="no-referrer"
            style={{ maxWidth: '88vw', maxHeight: '86vh', borderRadius: 12, background: '#fff', boxShadow: '0 18px 60px rgba(0,0,0,0.4)' }}
          />
        </div>
      )}
    </div>
  );
}
