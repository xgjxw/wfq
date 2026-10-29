'use strict';

/**
 * 货源标记库
 *
 * 红线（docs/37 G0-3）：**货源要区分渠道和经营方式**。
 *   - 一件代发：货源只能是供货渠道（1688 / 天猫供销 / 抖音供销 / 直供）
 *   - 自备货：可以拿零售平台当进货来源，但必须自己填件数，并且知道风险
 *     （零售价里含对方利润、可能限购、部分类目要品牌授权、可能开不了发票）
 *
 * 以前不分渠道，等于允许把零售价当进价算出一件代发的利润 —— 会算出假利润。
 *
 * 存 data/sources.json：
 *   { "platform:itemId": { platform, itemId, title, url, image,
 *                          channel, mode, note, markedAt } }
 */

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');

const STORE_PATH = path.join(PATHS.DATA, 'sources.json');

/** 进货渠道 */
const CHANNELS = ['1688', 'tmall-gongxiao', 'douyin-gongxiao', 'direct', 'retail'];
/** 供货渠道：能支撑一件代发的（retail 不在里面） */
const SUPPLY_CHANNELS = ['1688', 'tmall-gongxiao', 'douyin-gongxiao', 'direct'];
/** 经营方式 */
const MODES = ['dropship', 'stock'];

const CHANNEL_LABEL = {
  '1688': '1688',
  'tmall-gongxiao': '天猫供销',
  'douyin-gongxiao': '抖音供销',
  direct: '直供（厂家/档口）',
  retail: '零售平台（仅自备货）',
};

function isSupplyChannel(channel) {
  return SUPPLY_CHANNELS.includes(channel);
}

/** 平台 → 默认渠道（1688 是供货；其它平台默认按零售看） */
function defaultChannelOf(platform) {
  return platform === '1688' ? '1688' : 'retail';
}

/** 这条货源能不能用于某个经营方式 */
function eligibleFor(entry, mode) {
  const m = entry && entry.mode ? entry.mode : 'dropship';
  const ch = entry && entry.channel ? entry.channel : defaultChannelOf(entry && entry.platform);
  if (mode === 'dropship') return isSupplyChannel(ch);
  if (mode === 'stock') return true;
  return m === mode;
}

function key(platform, itemId) {
  return `${platform}:${itemId}`;
}

function load() {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
  } catch {
    return {};
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};

  // 老数据没有 channel/mode。按平台补默认值并**保留**（不删）：
  //   1688 → 1688 + 一件代发；其它平台 → 零售 + 自备货
  // 补完落盘一次，之后就不再重复告警。
  let changed = false;
  const normalized = {};
  const legacyRetail = [];
  for (const [k, raw] of Object.entries(data)) {
    let v = raw;
    if (!v || !v.platform) continue;
    if (!v.channel) {
      changed = true;
      v = { ...v, channel: defaultChannelOf(v.platform), mode: v.platform === '1688' ? 'dropship' : 'stock' };
      if (v.channel === 'retail') legacyRetail.push(k);
    }
    if (!v.mode) {
      changed = true;
      v = { ...v, mode: v.channel === 'retail' ? 'stock' : 'dropship' };
    }
    normalized[k] = v;
  }
  if (changed) {
    try {
      if (legacyRetail.length) {
        console.warn(
          `[sources] ${legacyRetail.length} 条零售货源已归为「零售 + 自备货」（一件代发时不会当进货价）：${legacyRetail.slice(0, 5).join(', ')}`
        );
      }
      save(normalized);
    } catch {
      /* 写不进去也照常返回归一后的结果 */
    }
  }
  return normalized;
}

function save(store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

/** 标记为货源（幂等） */
function mark(item, note = '', opts = {}) {
  if (!item || !item.platform || !item.itemId) return { ok: false, reason: '缺少 platform/itemId' };

  const channel = String(opts.channel || item.channel || defaultChannelOf(item.platform));
  const requestedMode = opts.mode || item.mode || null;
  // 零售商品必须**明确**声明按自备货处理：
  // CLI / 脚本不写 mode 就直接拒绝（G0 验收），界面上会带上 mode: stock 并显示风险提示
  if (channel === 'retail' && !requestedMode) {
    return {
      ok: false,
      reason: '零售平台的商品只能按「自备货」标记；请明确 mode: stock 再标一次',
      code: 'need-explicit-mode',
      hint: '一件代发的进货价要来自供货渠道（1688 / 天猫供销 / 抖音供销 / 直供）',
    };
  }
  const mode = requestedMode || (channel === 'retail' ? 'stock' : 'dropship');

  if (!CHANNELS.includes(channel)) {
    return { ok: false, reason: `未知渠道：${channel}`, code: 'bad-channel' };
  }
  if (!MODES.includes(mode)) {
    return { ok: false, reason: `未知经营方式：${mode}`, code: 'bad-mode' };
  }
  // 红线：零售价不能当一件代发的进货价
  if (channel === 'retail' && mode === 'dropship') {
    return {
      ok: false,
      reason: '零售平台的商品只能用于「自备货」；一件代发的进货价要填供货渠道（1688 / 天猫供销 / 抖音供销 / 直供）',
      code: 'retail-cannot-dropship',
      hint: '确实想按自备货算，就带上 mode: stock 再标一次',
    };
  }
  if (mode === 'dropship' && !isSupplyChannel(channel)) {
    return { ok: false, reason: `一件代发的货源必须来自供货渠道（${SUPPLY_CHANNELS.join(' / ')}）`, code: 'not-supply-channel' };
  }
  const store = load();
  const k = key(item.platform, item.itemId);

  // 只给了 platform/itemId 时（CLI 常见），去候选快照里补齐标题/链接/图片，
  // 否则列表里只剩 id，没法核对
  if (!item.title || !item.url) {
    try {
      // 直接读快照文件，不 require core —— 那会形成循环依赖（core → sources），
      // 拿到的模块是半成品，异常还会被静默吞掉，导致标题一直是空
      const raw = fs.readFileSync(path.join(PATHS.DATA, 'candidates-cache.json'), 'utf8');
      const snap = JSON.parse(raw);
      const hit = snap && (snap.candidates.sources || []).find(
        (c) => c.platform === item.platform && String(c.itemId) === String(item.itemId)
      );
      if (hit) {
        item = { ...hit, ...item, title: item.title || hit.title, url: item.url || hit.url, image: item.image || hit.image };
      }
    } catch {
      /* 快照不可用就保持原样 */
    }
  }
  store[k] = {
    platform: item.platform,
    itemId: String(item.itemId),
    title: item.title || store[k]?.title || '',
    url: item.url || store[k]?.url || '',
    image: item.image || store[k]?.image || '',
    channel,
    mode,
    note: String(note || '').trim(),
    markedAt: new Date().toISOString(),
  };
  save(store);
  return { ok: true, key: k, store };
}

/** 取消货源标记。名下的确认配对由调用方用 matches.removeBySource 清理 */
function unmark(platform, itemId) {
  const store = load();
  const k = key(platform, itemId);
  const had = k in store;
  delete store[k];
  save(store);
  return { removed: had, key: k };
}

function list() {
  return Object.values(load());
}

function has(platform, itemId) {
  return key(platform, itemId) in load();
}

/** 按经营方式筛：一件代发时零售货源不参与，调用方要拿 reasons 提示用户 */
function listForMode(mode) {
  const rows = list();
  const usable = [];
  const excluded = [];
  for (const row of rows) {
    if (eligibleFor(row, mode)) usable.push(row);
    else
      excluded.push({
        key: key(row.platform, row.itemId),
        title: row.title,
        platform: row.platform,
        channel: row.channel,
        reason:
          mode === 'dropship'
            ? '零售平台的商品不能当一件代发的进货价（切到自备货可以用）'
            : '这条货源不属于当前经营方式',
      });
  }
  return { usable, excluded };
}

function stats() {
  const rows = list();
  const byChannel = {};
  for (const r of rows) byChannel[r.channel || 'unknown'] = (byChannel[r.channel || 'unknown'] || 0) + 1;
  return { total: rows.length, byChannel, path: STORE_PATH };
}

module.exports = {
  STORE_PATH,
  CHANNELS,
  SUPPLY_CHANNELS,
  MODES,
  CHANNEL_LABEL,
  isSupplyChannel,
  defaultChannelOf,
  eligibleFor,
  key,
  load,
  save,
  mark,
  unmark,
  list,
  listForMode,
  has,
  stats,
};
