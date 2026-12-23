/**
 * 前端数据契约
 *
 * 只保留两个页面用到的东西：平台工作台 + 运行日志。
 * 商品价格等结构由桌面核心（desktop/price_parse.cjs + core.cjs）解析后下发，
 * 这里**只做类型声明，不重复解析逻辑**。
 */

/**
 * 页面（减法后）：
 *   search   查价
 *   settings 设置
 */
export type Page = 'search' | 'settings';

/** 旧地址 → 新地址（书签和 CLI 文档里的老链接不能 404） */
export const LEGACY_HASH: Record<string, Page> = {
  platforms: 'search',
  logs: 'settings',
  today: 'search',
  watch: 'search',
  costing: 'search',
  promo: 'search',
  compare: 'search',
};

// ───────────────────────── 平台与会话 ─────────────────────────

export interface ElectronPlatformStatus {
  id: string;
  name: string;
  homeUrl: string;
  role: string;
  needLogin: boolean;
  cookieCount: number;
  isReady: boolean;
  loggedIn?: boolean | null;
  loginHits?: string[];
  loginLabel?: string;
}

// ───────────────────────── 结构化商品 ─────────────────────────

export type PriceKind = 'fixed' | 'ranged' | 'tiered' | 'unknown';

export interface ShapedPrice {
  value: number | null;
  high: number | null;
  list: number | null;
  kind: PriceKind;
}

export interface PriceTier {
  minQty: number | null;
  maxQty: number | null;
  unit: string | null;
  price: number;
}

export interface ShapedItem {
  platform: string;
  itemId: string;
  title: string;
  url: string | null;
  image: string | null;
  mall: string | null;
  price: ShapedPrice;
  priceKind: PriceKind;
  tiers: PriceTier[];
  moq: { minQty: number; unit: string | null } | null;
  shipping: { value: number; included: boolean } | null;
  sales: { count: number; text: string } | null;
  signals: string[];
  /** 历史新低信号（30/60/180 天低价、再降价、历史最低…） */
  historicalLow?: { isLow: boolean; kind: string | null; label: string | null; days: number | null };
  priceRaw: string;
  sortPrice: number | null;

  // ── V2 价格口径（docs/32 §3.1）──
  /** plain=可比价 conditional=到手价 range=区间价 unknown=未知 */
  priceBasis?: 'plain' | 'conditional' | 'range' | 'unknown';
  /** 没有附加条件的成交价，只有它参与最低价 */
  comparablePrice?: number | null;
  /** 带条件的价（新人价/限时价/券后…） */
  finalPrice?: number | null;
  listPrice?: number | null;
  conditions?: string[];
  listPriceRaw?: string | null;
  imageHash?: string | null;
}

/** 关注项（V2 迭代 1） */
export interface WatchItem {
  key: string;
  platform: string;
  itemId: string;
  title: string;
  url: string;
  image: string;
  imageHash: string | null;
  keyword: string;
  addedAt: string;
  groupId: string | null;
  note: string;
}

export interface WatchList {
  count: number;
  overLimit: boolean;
  softLimit: number;
  items: WatchItem[];
}

export interface WatchEstimate {
  groups: number;
  items: number;
  refreshable: number;
  missingKeyword: number;
  requests: number;
  estMs: number;
  platforms: Array<{ platform: string; requests: number; items: number; remaining: number | null; enough: boolean | null }>;
}

export interface WatchRefreshResult {
  startedAt: string;
  finishedAt: string;
  groups: number;
  requests: number;
  items: number;
  updated: number;
  missing: number;
  stoppedPlatforms: Record<string, { reason: string; text: string }>;
}

export interface AppSettings {
  schemaVersion: number;
  /** 测算用的默认收货地（只影响运费估算） */
  cost?: { defaultProvince: string };
  dailyRefresh: {
    enabled: boolean;
    windowStart: string;
    windowEnd: string;
    lastRunAt: string | null;
  };
}

export interface PricePoint {
  observedAt: string;
  source: string;
  inResults: boolean;
  priceBasis: string;
  comparablePrice: number | null;
  finalPrice: number | null;
  listPrice: number | null;
  conditions: string[];
  priceRaw: string | null;
  url: string | null;
}

export interface PlatformStat {
  name: string;
  ok: boolean;
  guard: string | null;
  count: number;
  priced: number;
  min: number | null;
  max: number | null;
  median: number | null;
}

export interface BatchSummary {
  perPlatform: Record<string, PlatformStat>;
  sourceMedian: number | null;
  retailMedian: number | null;
  multiple: number | null;
  pricedCount: number;
  totalCount: number;
  lowCount?: number;
  droppedCount?: Record<string, number>;
}

// ───────────────────────── 拉取结果 ─────────────────────────

export interface ElectronSearchResult {
  ok: boolean;
  platform: string;
  name?: string;
  keyword?: string;
  message?: string;
  guard?: string;
  needsVerification?: boolean;
  needsLogin?: boolean;
  verifyUrl?: string | null;
  retryAfterSeconds?: number;
  durationMs?: number;
  total?: number;
  finalUrl?: string;
  /** 结构化后的商品（core 下发） */
  shaped?: ShapedItem[];
  /** 兼容字段：原始 item，界面只在没有 shaped 时兜底 */
  items?: Array<{
    id: string;
    title: string;
    url: string;
    price_text: string;
    list_price_text?: string;
    price_signal?: string;
    mall?: string;
    image_url?: string;
  }>;
}

export interface BatchResult {
  keyword: string;
  platforms: string[];
  mode?: string;
  durationMs: number | null;
  observedAt?: string;
  results: ElectronSearchResult[];
  summary?: BatchSummary;
  view?: { sort?: string; top?: number };
  /** 这次拉取在 searches/ 里的记录 id（比价页可以复用它，不重新拉列表） */
  historyId?: string | null;
}

// ───────────────────────── 智能比价 ─────────────────────────
//
// 结构与 desktop/compare.cjs 的输出一一对应，界面不重算任何价格。

/** 货源渠道（docs/37 G0-3） */
export type SourceChannel = '1688' | 'tmall-gongxiao' | 'douyin-gongxiao' | 'direct' | 'retail';

export interface MarkedSource {
  platform: string;
  itemId: string;
  title?: string;
  url?: string;
  image?: string;
  channel: SourceChannel;
  mode: BusinessMode;
  note?: string;
  markedAt?: string;
}

/** 业务模式：一件代发 / 自己囤货发货 */
export type BusinessMode = 'dropship' | 'stock';

/** 费率明细项：每一笔都要能说清来源（docs/37 G0-4） */
export interface FeeRatePart {
  name: string;
  rate: number | null;
  source?: string;
  verifiedAt?: string;
  note?: string;
}

/** v2：费率是对象，不再是裸数字；verified=false 表示没有一手来源 */
export interface FeeRate {
  rate: number | null;
  verified: boolean;
  parts: FeeRatePart[];
  migratedFrom?: number;
  migratedNote?: string;
}

export interface CompareAssumptions {
  mode?: BusinessMode;
  feeRates: Record<string, FeeRate>;
  packaging: number;
  afterSalesRate: number;
  shippingPerUnit: number;
  targetContribution: number;
}

export interface CompareCost {
  purchase: number;
  shipping: number;
  packaging: number;
  afterSales: number;
  total: number;
  shippingKnown: boolean;
  /** 核算时用的售后计提率（0.07 = 7%） */
  afterSalesRate?: number;
  mode?: BusinessMode;
}

export interface CompareSource {
  platform: string;
  itemId: string;
  offerId?: string;
  title: string;
  url: string | null;
  image?: string | null;
  price: number;
  specName?: string;
  stock?: number | null;
  moq?: number | null;
  shipping?: number | null;
  priceSource?: 'detail-sku' | 'list-approx';
}

/** P25 / 中位 / P75 三档 */
export interface PriceBand {
  n: number;
  low: number;
  high: number;
  p25: number;
  median: number;
  p75: number;
  spread: number | null;
}

export interface PlanScenario {
  label: string;
  price: number;
  fee: number;
  contribution: number;
}

export interface ComparePlan {
  platform: string;
  band: PriceBand;
  feeRate: number;
  scenarios: { conservative: PlanScenario; neutral: PlanScenario; optimistic: PlanScenario };
  listPrice: number;
  medianPrice: number;
  fee: number;
  contribution: number;
  conservativeContribution: number;
  neutralContribution: number;
  optimisticContribution: number;
  breakeven: number;
  targetPrice: number;
  verdict: 'recommended' | 'possible' | 'no_margin';
  note: string;
}

export interface CompareRetail {
  platform: string;
  itemId: string;
  title: string;
  price: number;
  url?: string | null;
  mall?: string | null;
  listPrice?: number | null;
  matchLevel?: 'strong' | 'weak';
}

/** 人工核对台的候选条目（带缩略图） */
export interface CompareCandidate {
  platform: string;
  itemId: string;
  title: string;
  url?: string | null;
  image?: string | null;
  mall?: string | null;
  /** 阿里图床图片唯一 id：卖家复用同一张主图时相同 */
  imageId?: string | null;
  /** dHash 图片指纹（十六进制），用于算相似度 */
  imageHash?: string | null;
  /** 经由哪个聚合站发现（购物党/慢慢买），真实平台已还原 */
  via?: string | null;
  /** 真实平台是从打开落地链接学到的（而非抓取时识别） */
  platformLearned?: boolean;
  /** 还原后的真实商品链接 */
  realUrl?: string | null;
  /** 货源侧：最低/最高 SKU 价与各档明细 */
  priceLow?: number;
  priceHigh?: number;
  specs?: Array<{ specName: string; price: number; stock?: number | null; moq?: number | null; shipping?: number | null }>;
  /** 零售侧：列表价 */
  price?: number | null;
  listPrice?: number | null;
}

export interface CompareCandidates {
  sources: CompareCandidate[];
  retails: CompareCandidate[];
}

/** 对比项核算结果：零售平台=listing（算贡献），批发平台=peer（只报价差） */
export interface ConfirmedTarget {
  /** listing=可上架零售渠道；peer=批发同行；reference=聚合站展示价 */
  kind: 'listing' | 'peer' | 'reference';
  platform: string;
  itemId: string;
  title: string;
  price: number;
  listPrice: number | null;
  url?: string | null;
  image?: string | null;
  mall?: string | null;
  // listing 才有
  feeRate?: number;
  fee?: number;
  contribution?: number;
  breakeven?: number;
  targetPrice?: number;
  verdict: string;
  // peer 才有
  gap?: number;
  gapPct?: number | null;
  costTotal?: number;
  note?: string;
}

export interface ConfirmedGroup {
  groupId: string;
  sourceKey: string;
  title: string;
  level: 'confirmed';
  reasons: string[];
  sources: CompareSource[];
  cost: CompareCost;
  targets: ConfirmedTarget[];
  plans: ConfirmedTarget[];
  best: ConfirmedTarget | null;
  cheapestPeer: ConfirmedTarget | null;
}

export interface CompareGroup {
  groupId: string;
  title: string;
  /** confirmed 只能来自人工确认，规则永远不会产生它 */
  level: 'confirmed' | 'strong' | 'weak' | 'conflict';
  reasons: string[];
  sources: CompareSource[];
  retails: CompareRetail[];
  cost: CompareCost | null;
  plans: ComparePlan[];
  best: ComparePlan | null;
}

export interface ComparePlatformStatus {
  platform: string;
  ok: boolean;
  count: number;
  error: string | null;
  guard: string | null;
  needsVerification: boolean;
  retryAfterSeconds: number | null;
  role: 'source' | 'retail';
}

export interface CompareReport {
  keyword: string;
  observedAt: string;
  assumptions: CompareAssumptions;
  groups: CompareGroup[];
  summary: {
    groupCount: number;
    strongCount: number;
    conflictCount: number;
    recommendedCount: number;
    possibleCount: number;
    conservativePositiveCount?: number;
    sourceCount: number;
    retailCount: number;
    sourceMedian: number | null;
    retailMedian: number | null;
  };
  caveats: string[];
  platformStatus?: ComparePlatformStatus[];
  sourceCount?: number;
  retailCount?: number;
  timing?: { listMs: number; detailMs: number; totalMs: number; detailCount: number; detailCached: number };
  /** 来自哪条搜索历史（非空表示没重新拉列表） */
  fromHistory?: string | null;
  /** 人工核对台用的全量候选 */
  candidates?: CompareCandidates;
  manualStats?: { total: number; confirmed: number; rejected: number; path: string };
  platforms?: string[];
}

/** 第一步：只收集候选，不比价 */
export interface CollectResult {
  keyword: string;
  observedAt: string;
  platforms: string[];
  fromHistory: string | null;
  candidates: CompareCandidates;
  platformStatus: ComparePlatformStatus[];
  markedSources: Array<{ platform: string; itemId: string; title: string; note?: string }>;
  manualStats: { total: number; confirmed: number; rejected: number; path: string };
  sourceStats: { total: number; path: string };
  timing: { listMs: number; detailMs: number; totalMs: number; detailCount: number; detailCached: number };
  quota?: QuotaSnapshot;
}

/** 各平台本小时剩余配额 */
export type QuotaSnapshot = Record<
  string,
  { search?: QuotaRow; detail?: QuotaRow }
>;

export interface QuotaRow {
  used: number;
  limit: number;
  baseLimit?: number;
  degraded?: boolean;
  degradedForSeconds?: number;
  remaining: number;
  resetInSeconds: number;
}

export type QuotaKind = 'search' | 'detail';

export interface QuotaLimits {
  defaults: Record<string, Record<QuotaKind, number>>;
  overrides: Record<string, Partial<Record<QuotaKind, number>>>;
  effective: Record<string, Record<QuotaKind, number>>;
  min: number;
  max: number;
  backgroundShare: number;
}

/** 第二步：只按人工确认的配对核算 */
export interface ConfirmedReport {
  keyword: string;
  observedAt: string;
  assumptions: CompareAssumptions;
  groups: ConfirmedGroup[];
  summary: {
    groupCount: number;
    targetCount: number;
    recommendedCount: number;
    conservativePositiveCount: number;
    possibleCount: number;
    sourceCount: number;
    retailCount: number;
    peerCount: number;
  };
  caveats: string[];
  candidates?: CompareCandidates;
  platformStatus?: ComparePlatformStatus[];
  manualStats?: { total: number; confirmed: number; rejected: number };
  sourceStats?: { total: number; path: string };
  imageHashStats?: { total: number; hashed: number };
  /** 各平台本小时剩余配额 */
  quota?: QuotaSnapshot;
  timing?: { listMs: number; detailMs: number; totalMs: number; detailCount: number; detailCached: number } | null;
  orphanSources?: number;
  awaitingTargets?: number;
  fromHistory?: string | null;
}

// ───────────────────────── 日志 ─────────────────────────

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** 一条搜索历史（轻量元信息） */
export interface SearchHistoryEntry {
  id: string;
  keyword: string;
  platforms: string[];
  mode: string;
  observedAt: string;
  durationMs: number | null;
  totalCount: number;
  lowCount?: number;
  okPlatforms?: number;
  platformCount?: number;
}

export interface LogEntry {
  ts: string;
  level: LogLevel;
  scope: string;
  platform: string | null;
  action: string;
  message: string;
  detail: unknown;
  durationMs: number | null;
}

export interface LogFilter {
  level?: string;
  scope?: string;
  platform?: string;
  limit?: number;
}

// ───────────────────────── 平台展示元数据 ─────────────────────────

export const platforms: Record<string, { label: string; short: string; color: string; bg: string }> = {
  '1688': { label: '1688', short: '1688', color: '#d96a23', bg: '#fff0e3' },
  gwdang: { label: '购物党', short: '党', color: '#e03024', bg: '#ffeceb' },
  manmanbuy: { label: '慢慢买', short: '慢', color: '#397fc6', bg: '#eaf3ff' },
  taobao: { label: '淘宝', short: '淘', color: '#ed642b', bg: '#fff0e8' },
  jd: { label: '京东', short: '京', color: '#dc4e58', bg: '#fff0f1' },
  pdd: { label: '拼多多', short: '拼', color: '#e02e24', bg: '#ffeceb' },
  douyin: { label: '抖店', short: '抖', color: '#161823', bg: '#efeff3' },
  other: { label: '其他', short: '?', color: '#7a7a8c', bg: '#f2f2f6' },
};

/** 有提取器、可拉取的平台（与 desktop/extractors 保持一致） */
export const FETCHABLE_PLATFORMS = ['1688', 'taobao', 'jd', 'gwdang', 'manmanbuy'] as const;

/**
 * 真实零售渠道：可以在上面开店卖货 → 才能算「上架价 / 佣金 / 单件贡献」
 */
export const RETAIL_PLATFORMS = ['taobao', 'jd', 'pdd', 'douyin'] as const;

/** 第三方比价站：自己不卖货，展示的是别人家的价格 → 只作市场参考 */
export const AGGREGATOR_PLATFORMS = ['gwdang', 'manmanbuy'] as const;

/** 批发渠道：别人的进货价 → 只作价差对照 */
export const WHOLESALE_PLATFORMS = ['1688'] as const;

export type PlatformKind = 'retail' | 'wholesale' | 'aggregator' | 'unknown';

export function platformKind(id: string): PlatformKind {
  if ((RETAIL_PLATFORMS as readonly string[]).includes(id)) return 'retail';
  if ((WHOLESALE_PLATFORMS as readonly string[]).includes(id)) return 'wholesale';
  if ((AGGREGATOR_PLATFORMS as readonly string[]).includes(id)) return 'aggregator';
  return 'unknown';
}

// ───────────────────────── Electron 桥 ─────────────────────────

/** 前端热更新：当前生效版本与配置 */
export type FrontendUpdateStatus = {
  configured: boolean;
  source: string;
  autoCheck: boolean;
  configPath: string;
  dev: boolean;
  local: { version: string | null; builtAt: string; bundle: string | null; dir: string } | null;
  hot: { version: string | null; builtAt: string; bundle: string | null; dir: string } | null;
};

/** 前端热更新：一次检查的结果 */
export type FrontendUpdateCheck = {
  configured: boolean;
  source: string;
  available: boolean;
  message: string;
  local: { version: string | null; builtAt: string; bundle: string | null; dir: string } | null;
  remote: {
    version: string | null;
    builtAt: string | null;
    commit: string;
    bundle: string;
    notes: string;
    size: number | null;
  } | null;
  hotActive?: boolean;
};

/** 热门商品监听（iter43）：一条监听到的在售商品 */
export interface HotItem {
  key: string;
  platform: string;
  itemId: string;
  title: string;
  image: string;
  mall: string;
  url: string;
  /** 服务层补的：去 1688 该怎么搜（品牌/品类/规格改写后，不是原标题整段） */
  sourceQuery?: string;
  sourceNoun?: string | null;
  sourceBrand?: string | null;
  price: number | null;
  listPrice: number | null;
  handPrice: number | null;
  discount: number | null;
  priceLow: number | null;
  seenCount: number;
  keywordHits: number;
  reviewCount: number | null;
  historicalLow: boolean;
  signals: string[];
  listedAt: string;
  firstSeenAt: string;
  lastSeenAt: string;
  isNew: boolean;
  hotScore: number;
}

/** 自动提炼的热点词 */
export interface HotTerm {
  term: string;
  kind: 'dict' | 'suffix';
  docFreq: number;
  score: number;
  categories: string[];
  examples: string[];
}

export interface HotReport {
  generatedAt: string;
  windowDays: number;
  totals: { items: number; recent: number; newInWindow: number; rounds: number };
  hot: HotItem[];
  terms: HotTerm[];
  attributes: Array<{ term: string; docFreq: number }>;
}

export interface HotRoundSummary {
  at: string;
  requests: number;
  newItems: number;
  priceDrops: number;
  ok: number;
  stopped: string | null;
  message?: string;
  error?: string;
  keywords: string[];
}


declare global {
  interface Window {
    electronAPI?: {
      isElectron: boolean;
      /** 一件代发口径：读 7 天缓存（不联网、不花配额） */
      dropshipGet?: (offerId: string) => Promise<{
        ok: boolean;
        message?: string;
        ageDays?: number;
        stale?: boolean;
        record?: {
          offerId: string;
          fetchedAt: string;
          title?: string;
          offerUrl?: string;
          priceLow?: number | null;
          priceHigh?: number | null;
          moq?: number | null;
          skus?: Array<{ spec: string; price: number; promoPrice?: number | null; stock?: number | null }>;
          dropship?: Record<string, unknown> | null;
        };
      }>;
      /** 代发口径：强制刷新（花一次 1688 详情配额） */
      dropshipRefresh?: (offerId: string) => Promise<{ ok: boolean; message?: string; guard?: string; record?: unknown }>;
      openUrl?: (platform: string, url: string) => Promise<unknown>;
      getAllPlatforms: () => Promise<ElectronPlatformStatus[]>;
      getPlatformStatus: (platformId: string) => Promise<ElectronPlatformStatus>;
      platformList?: () => Promise<
        Array<{
          id: string;
          name: string;
          role: string;
          homeUrl: string;
          needLogin: boolean;
          hasExtractor: boolean;
          loginSignals: string[];
        }>
      >;
      loginState?: () => Promise<
        Array<{
          id: string;
          name: string;
          cookieCount: number;
          loggedIn: boolean | null;
          loginHits: string[];
          loginLabel: string;
        }>
      >;
      openPlatformWindow: (platformId: string) => Promise<{ ok: boolean; message: string }>;
      navigatePlatform?: (platformId: string, url: string) => Promise<{ ok: boolean; message: string }>;
      platformFingerprint?: (platformId?: string) => Promise<{
        ok: boolean;
        message?: string;
        source?: string;
        probe?: Record<string, unknown>;
        issues?: string[];
        chromium?: string;
        durationMs?: number;
      }>;
      solveSlider?: (platformId: string) => Promise<{ ok: boolean; message: string; after?: string }>;
      openInApp?: (platformId: string, url: string) => Promise<{
        ok: boolean;
        message: string;
        /** 聚合站链接落地后解析出的真实平台 */
        resolved?: { platform: string; itemId: string; finalUrl: string } | null;
      }>;
      saveMatches?: (pairs: unknown[]) => Promise<{ saved: number; skipped: number; keys: string[] }>;
      listMatches?: () => Promise<{ store: Record<string, unknown>; stats: { total: number; confirmed: number; rejected: number; path: string } }>;
      removeMatch?: (pair: unknown) => Promise<{ removed: boolean; key: string }>;
      exportCompare?: (opts?: { outDir?: string }) => Promise<{
        ok: boolean;
        markdown?: string;
        xlsx?: string;
        message?: string;
      }>;
      listSources?: () => Promise<{ items: Array<{ platform: string; itemId: string; title: string; url?: string }>; stats: { total: number; path: string } }>;
      collect?: (opts: {
        keyword?: string;
        platforms?: string[];
        limit?: number;
        detailTop?: number;
        historyId?: string | null;
      }) => Promise<CollectResult>;
      compareConfirmed?: (opts: {
        keyword?: string;
        candidates?: CompareCandidates;
        assumptions?: Partial<CompareAssumptions>;
        mode?: BusinessMode;
        historyId?: string | null;
        platformStatus?: ComparePlatformStatus[];
        timing?: CompareReport['timing'];
      }) => Promise<ConfirmedReport>;
      markSource?: (
        item: CompareCandidate,
        note?: string,
        opts?: { mode?: BusinessMode; channel?: SourceChannel }
      ) => Promise<{ ok: boolean; key: string; reason?: string; code?: string; store?: Record<string, MarkedSource> }>;
      unmarkSource?: (platform: string, itemId: string) => Promise<{ removed: boolean; removedPairs: number }>;
      compare?: (opts: {
        keyword?: string;
        platforms?: string[];
        limit?: number;
        detailTop?: number;
        assumptions?: Partial<CompareAssumptions>;
        historyId?: string | null;
        mode?: BusinessMode;
      }) => Promise<CompareReport>;
      compareProgress?: () => Promise<{ phase?: string; message?: string; at?: number } | null>;
      appInfo?: () => Promise<{
        startedAt: number;
        uptimeSeconds: number;
        distMtime: number | null;
        dev: boolean;
      }>;
      relaunchApp?: (page?: string) => Promise<{ ok: boolean }>;
      updates?: {
        status: () => Promise<FrontendUpdateStatus>;
        check: () => Promise<FrontendUpdateCheck>;
        apply: () => Promise<{ ok: boolean; message: string; reloadRequired?: boolean }>;
        rollback: () => Promise<{ ok: boolean; message: string }>;
        setSource: (source: string) => Promise<{ ok: boolean; source: string }>;
        onAvailable: (cb: (info: FrontendUpdateCheck) => void) => () => void;
        onStage: (cb: (payload: { stage: string; detail?: Record<string, unknown> }) => void) => () => void;
      };
      copyText?: (text: string) => Promise<{ ok: boolean; length?: number }>;
      searchPlatform: (platformId: string, keyword: string, limit: number) => Promise<ElectronSearchResult>;
      searchPlatforms?: (
        platforms: string[],
        keyword: string,
        limit: number
      ) => Promise<BatchResult>;
      searchLowest?: (
        platforms: string[],
        keyword: string,
        limit: number
      ) => Promise<BatchResult>;
      setView?: (sort: string, top: number) => Promise<{ ok: boolean }>;
      searchState?: (platformId: string) => Promise<{
        lastAt: number;
        needsVerification: boolean;
        verifyUrl: string | null;
        elapsedSeconds: number | null;
      }>;
      queueState?: () => Promise<{
        active: boolean;
        kind?: string;
        keyword?: string;
        platforms?: string[];
        startedAt?: string;
        elapsedSeconds?: number;
      }>;
      history?: {
        list: (opts?: { limit?: number; keyword?: string }) => Promise<SearchHistoryEntry[]>;
        get: (id: string) => Promise<BatchResult>;
        remove: (id: string) => Promise<{ ok: boolean; id: string }>;
        /** V2：价格曲线数据 */
        series?: (platform: string, itemId: string) => Promise<{ points: PricePoint[]; stats: Record<string, number | string | null> }>;
      };
      backup?: {
        export: () => Promise<{ ok: boolean; canceled?: boolean; file?: string; files?: number; bytes?: number; error?: string }>;
        import: (opts?: { confirm?: boolean }) => Promise<{ ok: boolean; canceled?: boolean; needConfirm?: boolean; file?: string; restored?: number; safetyBackup?: string | null; skipped?: string[]; error?: string }>;
        onRestored?: (cb: (p: { restored: number; safetyBackup: string | null }) => void) => () => void;
      };
      promo?: {
        rules: () => Promise<{ rules: unknown[]; events: unknown[]; path: string; copied?: boolean; error?: string }>;
        saveRules: (payload: { rules: unknown[]; events: unknown[] }) => Promise<{ ok: boolean; saved?: unknown }>;
        estimate: (price: number | null, platform: string, at?: string) => Promise<{ ok: boolean; active?: unknown[]; result?: Record<string, unknown>; error?: string }>;
        hike: (platform: string, itemId: string, promoAt?: string) => Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }>;
        score: (input: Record<string, unknown>) => Promise<{ ok: boolean; result?: Record<string, unknown> }>;
      };
      cost?: {
        assumptions: () => Promise<Record<string, unknown>>;
        setAssumptions: (patch: { global?: Record<string, number>; byPlatform?: Record<string, Record<string, number>> }) => Promise<Record<string, unknown>>;
        compute: (
          source: { price: number | null; shipping?: number | null; dropshipOfferId?: string },
          listPrice: number | null,
          platform: string,
          mode?: 'dropship' | 'stock',
          marketLow?: { price: number | null; platform?: string | null } | null
        ) => Promise<{ ok: boolean; error?: string; result?: Record<string, unknown> }>;
      };
      group?: {
        suggest: (items: Array<{ platform: string; itemId: string; title: string; price?: number | null; imageHash?: string | null }>) => Promise<{
          ok: boolean;
          error?: string;
          groups: Array<{
            head: { platform: string; itemId: string; title: string };
            members: Array<{ platform: string; itemId: string; title: string; price?: number | null }>;
            confidence: number;
            basis: string;
          }>;
        }>;
        pair: (a: unknown, b: unknown) => Promise<{ ok: boolean; decision?: unknown; error?: string }>;
      };
      settings?: {
        get: () => Promise<AppSettings>;
        update: (patch: {
          cost?: { defaultProvince?: string };
          dailyRefresh?: Partial<AppSettings['dailyRefresh']>;
          watchSchedule?: { enabled?: boolean; times?: string[]; lastRuns?: Record<string, string> };
          watch?: { lastRefreshAt?: string | null };
        }) => Promise<AppSettings>;
      };
      appVersion?: () => Promise<string>;
      schedule?: {
        /** 下一个自动刷新时间点（ISO），关闭时为 null */
        next: () => Promise<{ ok: boolean; next: string | null; enabled: boolean; times: string[] }>;
      };
      /** 锚点 + 1688 候选 → 分档与差价（疑似同款/可替代/否掉 + 价格倍数） */
      sourceRank?: (
        anchor: { platform?: string; itemId?: string; title?: string; price?: number | null; image?: string | null },
        items: unknown[]
      ) => Promise<{
        tier: 'confirmed' | 'likely' | 'comparable' | 'none';
        /** 有没有算到主图证据 */
        imageEvidence?: boolean;
        items: Array<{
          platform: string;
          itemId: string;
          title: string;
          price: number | null;
          url: string;
          image: string;
          tier: 'confirmed' | 'likely' | 'comparable' | 'weak' | 'rejected';
          /** 这一条是不是你以前确认/打回过的 */
          manuallyConfirmed?: boolean;
          titleSim: number;
          score: number;
          confidence: number;
          basis: string;
          conflicts: string[];
          reasons: string[];
          needsImageCheck: boolean;
          /** 主图 dHash 相似度（两边都有指纹时才有） */
          imageSim?: number | null;
          /** 同一张主图（阿里图床 imageId 相等）：比 dHash 可靠 */
          sameImage?: boolean;
          priceMultiple: number | null;
        }>;
        counts: { confirmed: number; likely: number; comparable: number; weak: number; rejected: number };
        rejected: Array<{ title: string; conflicts: string[] }>;
      }>;
      /** 找货源：把零售标题改写成 1688 该搜什么（品牌+品类+规格，和 CLI 同一套规则） */
      sourceQuery?: (title: string) => Promise<{ query: string; noun: string | null; brand: string | null; alternates: string[] }>;
      hot?: {
        /** 热门商品报告：只读本地状态，不联网、不花配额 */
        report: (opts?: { days?: number; limit?: number; termLimit?: number; onlyLow?: boolean }) => Promise<HotReport>;
        /** 跑一轮监听：走主进程 fetchMany（吃配额、撞验证会停） */
        round: (opts?: { keywords?: string[]; platforms?: string[]; limit?: number; days?: number }) => Promise<HotRoundSummary>;
        onDone?: (cb: (s: HotRoundSummary) => void) => () => void;
      };
      quota?: {
        /** 各平台这一小时的搜索/详情配额（健康提示条用） */
        snapshot: () => Promise<
          Record<
            string,
            Record<
              string,
              {
                used: number;
                limit: number;
                baseLimit?: number;
                /** 刚被人机验证打过 → 上限临时打折（15 → 6），界面要说清原因 */
                degraded?: boolean;
                degradedForSeconds?: number;
                remaining: number;
                resetInSeconds: number;
              }
            >
          >
        >;
        /** 每小时上限：默认值 / 用户改过的项 / 当前生效值 */
        limits?: () => Promise<QuotaLimits>;
        /** null 表示该项恢复默认；校验不过会抛错 */
        setLimits?: (patch: Record<string, Partial<Record<QuotaKind, number | null>>>) => Promise<QuotaLimits>;
        resetLimits?: () => Promise<QuotaLimits>;
      };
      watch?: {
        list: () => Promise<WatchList>;
        add: (item: Partial<WatchItem> & { platform: string; itemId: string }) => Promise<{ item: WatchItem; created: boolean; count: number; overLimit: boolean }>;
        remove: (key: string) => Promise<{ removed: number; count: number }>;
        update: (key: string, patch: Partial<WatchItem>) => Promise<WatchItem | null>;
        estimate: () => Promise<WatchEstimate>;
        refresh: () => Promise<WatchRefreshResult>;
        onProgress?: (cb: (p: { phase?: string; platform?: string; keyword?: string; items?: number }) => void) => () => void;
      };
      logs?: {
        query: (filter: LogFilter) => Promise<LogEntry[]>;
        queryDisk: (filter: LogFilter) => Promise<LogEntry[]>;
        clear: () => Promise<{ ok: boolean; removed: number }>;
        openFolder: () => Promise<{ ok: boolean; path?: string; message?: string }>;
        path: () => Promise<{ dir: string; file: string }>;
        onEntry: (cb: (entry: LogEntry) => void) => () => void;
      };
    };
  }
}
