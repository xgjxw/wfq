const { session } = require('electron');

const PLATFORMS = {
  gwdang: {
    id: 'gwdang',
    name: '购物党',
    homeUrl: 'https://www.gwdang.com/',
    role: '公开比价与历史行情（覆盖京东/天猫/拼多多/抖音）',
    needLogin: false,
  },
  manmanbuy: {
    id: 'manmanbuy',
    name: '慢慢买',
    homeUrl: 'https://www.manmanbuy.com/',
    role: '全网折扣与历史价格走势',
    needLogin: false,
  },
  '1688': {
    id: '1688',
    name: '1688 批发',
    homeUrl: 'https://www.1688.com/',
    role: '核心上游工厂/一件代发货源',
    needLogin: true,
  },
  taobao: {
    id: 'taobao',
    name: '淘宝',
    homeUrl: 'https://www.taobao.com/',
    role: '下游零售参考（搜索页直采）',
    needLogin: true,
  },
  jd: {
    id: 'jd',
    name: '京东',
    homeUrl: 'https://www.jd.com/',
    role: '下游零售参考（搜索页直采，风控敏感）',
    needLogin: true,
  },
};

function getSession(platformId) {
  const partitionName = `persist:${platformId}`;
  return session.fromPartition(partitionName, { cache: true });
}

/**
 * 各平台的登录凭证 Cookie。
 *
 * 这些名字对应各站真实登录后下发的凭证：
 *   1688  → __cn_logon__ / cookie2 / lgc / tracknick（阿里 SSO 体系）
 *   淘宝  → cookie2 / _tb_token_ / tracknick / lgc
 *   京东  → thor / pt_key
 *   购物党 → GWD_USER_TOKEN / GWD_ACCESS_TOKEN / plt_uid
 *   慢慢买 → 公开源，不靠登录
 */
const LOGIN_SIGNALS = {
  '1688': { any: ['__cn_logon__', 'cookie2', 'lgc', 'tracknick'], label: '阿里账号' },
  taobao: { any: ['cookie2', 'tracknick', 'lgc'], label: '淘宝账号' },
  jd: { any: ['thor', 'pt_key'], label: '京东账号' },
  gwdang: { any: ['GWD_USER_TOKEN', 'GWD_ACCESS_TOKEN', 'plt_uid'], label: '购物党账号' },
  manmanbuy: { any: [], label: '公开源（无需登录）' },
};

/**
 * 登录态判定：Cookie 存在 ≠ 会话有效，但 Cookie 缺失一定未登录。
 * 返回 loggedIn 为 null 表示该平台不需要登录。
 */
function judgeLogin(platformId, cookieNames) {
  const sig = LOGIN_SIGNALS[platformId];
  if (!sig) return { loggedIn: null, hits: [], label: '' };
  if (!sig.any.length) return { loggedIn: null, hits: [], label: sig.label };
  const hits = sig.any.filter((n) => cookieNames.some((x) => x === n || x.startsWith(n)));
  return { loggedIn: hits.length > 0, hits, label: sig.label };
}

async function getPlatformStatus(platformId) {
  const p = PLATFORMS[platformId];
  if (!p) return null;
  const ses = getSession(platformId);
  try {
    const cookies = await ses.cookies.get({});
    const names = cookies.map((c) => c.name);
    const login = judgeLogin(platformId, names);
    return {
      id: p.id,
      name: p.name,
      homeUrl: p.homeUrl,
      role: p.role,
      needLogin: p.needLogin,
      cookieCount: cookies.length,
      isReady: cookies.length > 0,
      loggedIn: login.loggedIn,
      loginHits: login.hits,
      loginLabel: login.label,
    };
  } catch (err) {
    return {
      id: p.id,
      name: p.name,
      homeUrl: p.homeUrl,
      role: p.role,
      needLogin: p.needLogin,
      cookieCount: 0,
      isReady: false,
      loggedIn: false,
      loginHits: [],
      loginLabel: '',
      error: String(err),
    };
  }
}

async function getAllPlatformStatuses() {
  const list = [];
  for (const id of Object.keys(PLATFORMS)) {
    const st = await getPlatformStatus(id);
    if (st) list.push(st);
  }
  return list;
}

module.exports = {
  PLATFORMS,
  LOGIN_SIGNALS,
  judgeLogin,
  getSession,
  getPlatformStatus,
  getAllPlatformStatuses,
};
