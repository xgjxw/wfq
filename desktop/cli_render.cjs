/**

 * CLI 渲染层（只负责把 core 的结构化结果画出来）

 *

 * 约定：

 *   - 结果写 stdout，进度/提示写 stderr（管道不脏）

 *   - 中文按 East Asian Width 计算宽度，表格不会错位

 *   - 颜色只在 TTY 且未设 NO_COLOR 时启用

 *   - 支持 --format text|table|md|json

 */

'use strict';



// ───────────────────────── 宽度与颜色 ─────────────────────────



/** 全角/宽字符（中日韩）占两列 */

function charWidth(ch) {

  const code = ch.codePointAt(0);

  // 常见宽字符区间

  if (

    (code >= 0x1100 && code <= 0x115f) ||

    (code >= 0x2e80 && code <= 0xa4cf) ||

    (code >= 0xac00 && code <= 0xd7a3) ||

    (code >= 0xf900 && code <= 0xfaff) ||

    (code >= 0xfe30 && code <= 0xfe6f) ||

    (code >= 0xff00 && code <= 0xff60) ||

    (code >= 0xffe0 && code <= 0xffe6) ||

    (code >= 0x1f300 && code <= 0x1f64f) ||

    (code >= 0x1f900 && code <= 0x1f9ff) ||

    (code >= 0x20000 && code <= 0x3fffd)

  ) {

    return 2;

  }

  return 1;

}



function textWidth(text) {

  let width = 0;

  for (const ch of String(text == null ? '' : text)) width += charWidth(ch);

  return width;

}



/** 按显示宽度截断，末尾补省略号 */

function truncate(text, maxWidth) {

  const value = String(text == null ? '' : text);

  if (textWidth(value) <= maxWidth) return value;

  let out = '';

  let width = 0;

  for (const ch of value) {

    const w = charWidth(ch);

    if (width + w > maxWidth - 1) break;

    out += ch;

    width += w;

  }

  return out + '…';

}



/** 按显示宽度左右补齐 */

function pad(text, width, align = 'left') {

  const value = String(text == null ? '' : text);

  const gap = Math.max(0, width - textWidth(value));

  return align === 'right' ? ' '.repeat(gap) + value : value + ' '.repeat(gap);

}



const COLOR_CODES = {

  reset: '\u001b[0m',

  dim: '\u001b[2m',

  bold: '\u001b[1m',

  red: '\u001b[31m',

  green: '\u001b[32m',

  yellow: '\u001b[33m',

  blue: '\u001b[36m',

  magenta: '\u001b[35m',

  grey: '\u001b[90m',

};



function makePainter(enabled) {

  const paint = (code, text) => (enabled ? `${COLOR_CODES[code]}${text}${COLOR_CODES.reset}` : String(text));

  return {

    enabled,

    bold: (t) => paint('bold', t),

    dim: (t) => paint('dim', t),

    grey: (t) => paint('grey', t),

    red: (t) => paint('red', t),

    green: (t) => paint('green', t),

    yellow: (t) => paint('yellow', t),

    blue: (t) => paint('blue', t),

    magenta: (t) => paint('magenta', t),

  };

}



/**

 * 精简 URL：1688 的详情链接带一大串跟踪参数，Markdown 里会把表格撑爆。

 * 只保留能定位商品的最小形态。

 */

function shortUrl(url) {

  const value = String(url || '');

  const m = value.match(/detail\.1688\.com\/offer\/(\d+)/);

  if (m) return `https://detail.1688.com/offer/${m[1]}.html`;

  if (value.length <= 110) return value;

  return value.split('?')[0];

}



// ───────────────────────── 单元格格式化 ─────────────────────────



function money(value) {

  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';

  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(2);

  return '¥' + fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');

}



function priceCell(item) {

  const { price } = item;

  if (!price || typeof price.value !== 'number') return '价格未知';

  if (price.kind === 'ranged' && typeof price.high === 'number') {

    return `${money(price.value)}~${money(price.high).replace('¥', '')}`;

  }

  return money(price.value);

}



function kindLabel(item) {

  const map = {

    tiered: '阶梯价',

    ranged: '区间价',

    fixed: '',

    unknown: '',

  };

  return map[item.priceKind] || '';

}



function moqCell(item) {

  if (!item.moq || !item.moq.minQty) return '—';

  return `${item.moq.minQty}${item.moq.unit || ''}起`;

}



function shippingCell(item) {

  if (!item.shipping) return '—';

  if (item.shipping.included) return '包邮';

  return money(item.shipping.value);

}



function salesCell(item) {

  if (!item.sales || !item.sales.count) return '—';

  const n = item.sales.count;

  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万+`;

  return `${n}+`;

}



function tierLine(item) {

  if (!item.tiers || item.tiers.length < 2) return '';

  return item.tiers

    .map((t) => {

      if (t.maxQty) return `${t.minQty}~${t.maxQty}${t.unit || ''} ${money(t.price)}`;

      return `≥${t.minQty}${t.unit || ''} ${money(t.price)}`;

    })

    .join('  ·  ');

}



function signalsCell(item) {

  return (item.signals || []).join(' ');

}



/** 历史新低标签：优先显示它，因为这是筛选后最关心的信息 */

function lowCell(item) {

  const low = item.historicalLow;

  return low && low.isLow ? low.label : '';

}



// ───────────────────────── 表格 ─────────────────────────



/** 通用表格：列宽按显示宽度计算 */

function renderTable(columns, rows, painter) {

  const widths = columns.map((col) => {

    const headWidth = textWidth(col.title);

    const bodyWidth = Math.max(0, ...rows.map((r) => textWidth(r[col.key] == null ? '' : r[col.key])));

    return Math.min(Math.max(headWidth, bodyWidth), col.maxWidth || 60);

  });



  const line = (cells, align) =>

    columns

      .map((col, i) => pad(truncate(cells[i] == null ? '' : cells[i], widths[i]), widths[i], align || col.align))

      .join('  ')

      .trimEnd();



  const out = [];

  out.push(painter.grey(line(columns.map((c) => c.title))));

  out.push(painter.grey(widths.map((w) => '─'.repeat(w)).join('  ')));

  for (const row of rows) {

    out.push(line(columns.map((c) => row[c.key])));

  }

  return out.join('\n');

}



// ───────────────────────── 结论区 ─────────────────────────



function conclusionLines(payload, painter) {

  const { summary, keyword, observedAt } = payload;

  const lines = [];



  const stamp = observedAt ? new Date(observedAt).toLocaleString('zh-CN', { hour12: false }) : '';

  const shown = summary ? summary.totalCount : 0;

  const fetched = summary && summary.fetchedCount ? summary.fetchedCount : shown;

  const countText = fetched > shown ? `${shown} 条（共抓 ${fetched}）` : `${shown} 条`;

  lines.push(

    `${painter.bold(keyword || '')}  ·  ${payload.platforms.length} 个平台  ·  ${countText}  ·  ${

      payload.durationMs ? Math.round(payload.durationMs / 1000) + 's' : '串行'

    }`

  );

  if (stamp) lines.push(painter.grey(`ⓘ 页面抓取值 ${stamp}，未核同款，非利润`));

  if (payload.mode === 'lowest') {

    lines.push(painter.green('ⓘ 只列带历史新低信号的商品（30/60/180天低价、再降价、历史最低）'));

  }

  if (payload.view && (payload.view.top || (payload.view.sort && payload.view.sort !== 'default'))) {

    const bits = [];

    if (payload.view.top) bits.push(`每平台前 ${payload.view.top} 条`);

    if (payload.view.sort && payload.view.sort !== 'default') {

      bits.push({ 'price-asc': '价格从低到高', 'price-desc': '价格从高到低', sales: '销量优先' }[payload.view.sort] || payload.view.sort);

    }

    lines.push(painter.grey(`ⓘ ${bits.join('，')}（各平台分别排序，不混排）`));

  }



  if (summary && (summary.sourceMedian !== null || summary.retailMedian !== null)) {

    lines.push('');

    const parts = [];

    if (summary.sourceMedian !== null) parts.push(`货源中位 ${painter.bold(money(summary.sourceMedian))}`);

    if (summary.retailMedian !== null) parts.push(`零售中位 ${painter.bold(money(summary.retailMedian))}`);

    if (summary.multiple !== null) parts.push(`粗算价差 ${painter.yellow(summary.multiple + '×')}`);

    lines.push('  ' + parts.join('   '));



    const range = (id) => {

      const s = summary.perPlatform[id];

      if (!s || s.min === null) return '—';

      return `${money(s.min)}~${money(s.max)}`;

    };

    const sourceId = Object.keys(summary.perPlatform).find((id) => id === '1688');

    const retailIds = Object.keys(summary.perPlatform).filter((id) => id !== '1688');

    if (sourceId && retailIds.length) {

      lines.push(

        painter.grey(`  货源区间 ${range(sourceId)}    零售区间 ${retailIds.map(range).join(' / ')}`)

      );

    }

  }



  return lines;

}



// ───────────────────────── 主渲染 ─────────────────────────



function renderText(payload, painter, opts = {}) {

  const showLinks = opts.showLinks !== false;

  const out = conclusionLines(payload, painter);



  for (const row of payload.results) {

    out.push('');

    const shown = (row.shaped || row.items || []).length;

    const head = `${row.name || row.platform}  ·  ${row.ok ? shown + ' 条' : '失败'}`;

    out.push(painter.bold(head));

    if (!row.ok) {

      out.push(painter.red('  ' + (row.message || row.guard || '未知原因')));

      continue;

    }



    const items = row.shaped || [];

    const columns = [

      { key: 'idx', title: '#', align: 'right', maxWidth: 3 },

      { key: 'price', title: '价格', align: 'right', maxWidth: 14 },

      { key: 'low', title: '新低', maxWidth: 12 },

      { key: 'moq', title: '起批', align: 'right', maxWidth: 8 },

      { key: 'ship', title: '运费', align: 'right', maxWidth: 8 },

      { key: 'sales', title: '销量', align: 'right', maxWidth: 8 },

      { key: 'mall', title: '商城', maxWidth: 16 },

      { key: 'title', title: '标题', maxWidth: 38 },

      { key: 'url', title: '链接', maxWidth: 34 },

    ];

    const rows = items.map((item, i) => ({

      idx: String(i + 1),

      price: priceCell(item),

      low: lowCell(item) || '—',

      moq: moqCell(item),

      ship: shippingCell(item),

      sales: salesCell(item),

      mall: item.mall || '—',

      title: item.title,

      url: shortUrl(item.url).replace(/^https?:\/\//, ''),

    }));

    out.push(renderTable(columns, rows, painter));



    // 阶梯价单独一行，不挤进表格

    for (const [i, item] of items.entries()) {

      const line = tierLine(item);

      if (line) out.push(painter.grey(`  ${pad(String(i + 1), 2, 'right')}  ${kindLabel(item)}  ${line}`));

    }



    // 完整链接：表格里放不下，单独列出来方便复制/点开

    if (showLinks) {

      const withUrl = items.filter((it) => it.url);

      if (withUrl.length) {

        out.push(painter.grey('  链接：'));

        for (const [i, item] of items.entries()) {

          if (!item.url) continue;

          out.push(painter.grey(`  ${pad(String(i + 1), 2, 'right')}  ${shortUrl(item.url)}`));

        }

      }

    }

  }



  return out.join('\n');

}



function renderMarkdown(payload) {

  const out = [];

  const { summary } = payload;

  out.push(`## ${payload.keyword}`);

  out.push('');

  if (payload.observedAt) {

    out.push(`> 页面抓取值 ${new Date(payload.observedAt).toLocaleString('zh-CN', { hour12: false })}，未核同款，非利润。`);

    out.push('');

  }

  if (summary && summary.multiple !== null) {

    out.push(

      `货源中位 **${money(summary.sourceMedian)}** · 零售中位 **${money(summary.retailMedian)}** · 粗算价差 **${summary.multiple}×**`

    );

    out.push('');

  }



  for (const row of payload.results) {

    out.push(`### ${row.name || row.platform}（${row.ok ? row.items.length + ' 条' : '失败'}）`);

    out.push('');

    if (!row.ok) {

      out.push(`> ${row.message || row.guard}`);

      out.push('');

      continue;

    }

    out.push('| # | 价格 | 新低 | 起批 | 运费 | 销量 | 商城 | 标题 |');

    out.push('|---|---|---|---|---|---|---|---|');

    for (const [i, item] of (row.shaped || []).entries()) {

      const title = String(item.title || '').replace(/\|/g, '\\|').slice(0, 60);

      out.push(

        `| ${i + 1} | ${priceCell(item)} | ${lowCell(item) || '—'} | ${moqCell(item)} | ${shippingCell(item)} | ${

          salesCell(item)

        } | ${item.mall || '—'} | [${title}](${shortUrl(item.url)}) |`

      );

    }

    out.push('');

  }

  return out.join('\n');

}



/**

 * 分享格式：只留「价格 + 标题 + 链接」，可以直接贴到微信/飞书。

 */

function renderShare(payload) {

  const out = [];

  out.push(`# ${payload.keyword}` + (payload.observedAt ? `（${new Date(payload.observedAt).toLocaleString('zh-CN', { hour12: false })} 抓取）` : ''));

  for (const row of payload.results) {

    if (!row.ok) continue;

    const items = row.shaped || [];

    if (!items.length) continue;

    out.push('');

    out.push(`## ${row.name || row.platform}（${items.length} 条）`);

    for (const [i, item] of items.entries()) {

      const meta = [item.mall, (item.signals || []).join(' ')].filter(Boolean).join(' · ');

      out.push(`${i + 1}. ${priceCell(item)}  ${item.title}`);

      if (meta) out.push(`   ${meta}`);

      out.push(`   ${shortUrl(item.url)}`);

    }

  }

  out.push('');

  out.push('— 数据为页面抓取值，未核同款，非利润承诺');

  return out.join('\n');


}



function renderJson(payload) {

  return JSON.stringify(payload, null, 2);

}



/**

 * @param {object} payload core.fetchMany 的返回值

 * @param {{format?:string, color?:boolean}} opts

 */

function render(payload, opts = {}) {

  const format = opts.format || 'text';

  const painter = makePainter(opts.color !== false);



  if (format === 'json') return renderJson(payload);

  if (format === 'md') return renderMarkdown(payload);

  if (format === 'share') return renderShare(payload);

  if (format === 'table') {

    // table：只要表格，不要结论块

    const cloned = { ...payload, summary: null, view: null };

    return renderText(cloned, painter, opts);

  }

  return renderText(payload, painter, opts);

}



module.exports = {

  render,

  shortUrl,

  renderTable,

  renderText,

  renderMarkdown,

  renderShare,

  renderJson,

  textWidth,

  truncate,

  pad,

  money,

  priceCell,

  moqCell,

  shippingCell,

  salesCell,

  tierLine,

  makePainter,

};

