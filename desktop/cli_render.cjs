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

// 换行符常量：避免在代码里写转义字符
const NL = String.fromCharCode(10);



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



// ───────────────────────── 比价渲染 ─────────────────────────

const CONFIDENCE_LABEL = { strong: 'strong ✓', weak: 'weak ~', conflict: 'conflict ✗' };
const VERDICT_LABEL = { recommended: '★推荐', possible: '可行', no_margin: '没空间' };
const RETAIL = new Set(['taobao', 'jd', 'pdd', 'douyin']);
const SOURCE_PLATFORM = new Set(['1688']);

const PLATFORM_LABEL = {
  '1688': '1688', taobao: '淘宝', jd: '京东', gwdang: '购物党', manmanbuy: '慢慢买', pdd: '拼多多', douyin: '抖店',
};

function platformName(id) {
  return PLATFORM_LABEL[id] || id;
}

function renderCompareText(payload, painter) {
  const out = [];
  const s = payload.summary || {};
  const t = payload.timing || {};
  const secs = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(1) + 's');
  const timeBits = t.totalMs != null
    ? `总耗时 ${secs(t.totalMs)}（列表 ${secs(t.listMs)} + 详情 ${secs(t.detailMs)}${t.detailCached ? `，${t.detailCached} 个命中缓存` : ''}）`
    : payload.durationMs ? `总耗时 ${secs(payload.durationMs)}` : '';
  // 用保守口径报「有空间」，否则会出现「0 组有上架空间」下面却列着勉强可做的方案
  const roomy = s.conservativePositiveCount != null ? s.conservativePositiveCount : s.recommendedCount || 0;
  const strict = s.recommendedCount || 0;
  const modeLabel =
    payload.assumptions && payload.assumptions.mode === 'dropship' ? '一件代发' : '囤货发货';
  out.push(
    `${painter.bold(payload.keyword || '')}  ·  ${modeLabel}  ·  ${s.groupCount || 0} 个同款组  ·  ` +
      `保守口径下 ${roomy} 组有空间` +
      (roomy > strict ? painter.grey(`（其中 ${strict} 组达到目标贡献）`) : '') +
      (timeBits ? `  ·  ${timeBits}` : '')
  );
  if (payload.observedAt) {
    const stamp = new Date(payload.observedAt).toLocaleString('zh-CN', { hour12: false });
    out.push(
      painter.grey(
        payload.fromHistory
          ? `ⓘ 数据来自搜索历史（${stamp}），未重新拉列表；货源详情仍会核对`
          : `ⓘ 页面抓取值 ${stamp}`
      )
    );
  }
  out.push(painter.grey('ⓘ 货源＝1688 详情 SKU 价；零售＝列表价；未核同款，非利润'));

  // 平台状态：有平台失败时必须显式说明，否则「0 个同款组」会被误解成算法不行
  const failed = (payload.platformStatus || []).filter((p) => !p.ok);
  if (failed.length) {
    out.push('');
    out.push(painter.yellow(`⚠ ${failed.length} 个平台没拉到数据，结论会偏：`));
    for (const f of failed) {
      const hint =
        f.guard === 'verification' || f.needsVerification
          ? ' → 需要你在内置视窗里人工过验证，60 秒后再跑'
          : f.guard === 'throttled'
            ? ` → 限频，等 ${f.retryAfterSeconds || 60} 秒`
            : '';
      out.push(painter.yellow(`   ${platformName(f.platform)}：${truncate(f.error || '未知原因', 60)}${hint}`));
    }
  }

  for (const group of payload.groups || []) {
    out.push('');
    const conf = CONFIDENCE_LABEL[group.level] || group.level;
    const head = `组 ${group.groupId.replace('g', '')}  ${truncate(group.title, 40)}      ${conf}`;
    out.push(painter.bold(head));
    if (group.reasons && group.reasons.length) {
      out.push(painter.grey(`  ${group.reasons.slice(0, 2).join(' · ')}`));
    }

    // 货源（可能多档，最多显示 3 档）
    const shownSources = (group.sources || []).slice(0, 3);
    for (const [i, src] of shownSources.entries()) {
      const bits = [`¥${src.price}`];
      if (src.moq != null) bits.push(`起批 ${src.moq} 件`);
      if (src.stock != null) bits.push(`库存 ${fmtCount(src.stock)}`);
      if (src.shipping != null) bits.push(`运费 ¥${src.shipping}`);
      const label = i === 0 ? '  货源' : '       ';
      out.push(`${label}  ${bits.join('   ')}${src.specName ? '   ' + truncate(src.specName, 22) : ''}`);
    }

    if ((group.sources || []).length > 3) {
      out.push(painter.grey(`         …另有 ${group.sources.length - 3} 个档位，最低 ¥${group.sources[0].price}`));
    }

    if (group.cost) {
      const c = group.cost;
      const parts = [`${c.purchase} 采购`];
      if (c.shipping) parts.push(`${c.shipping} 运费`);
      if (c.packaging) parts.push(`${c.packaging} 包装`);
      if (c.afterSales) {
        const rate = c.afterSalesRate != null ? ` ${Math.round(c.afterSalesRate * 1000) / 10}%` : '';
        parts.push(`${c.afterSales} 售后计提${rate}`);
      }
      out.push(
        `  成本   ${parts.join(' + ')} = ¥${c.total}` +
          (c.mode === 'dropship'
            ? painter.grey(
                c.shipping
                  ? '（一件代发：运费按页面标注计，包装与售后未计）'
                  : '（一件代发：运费/包装/售后未计）'
              )
            : c.shipping && !c.shippingKnown
              ? painter.grey('（运费未知，用默认值）')
              : '')
      );
    }

    if (group.level === 'conflict' || !group.plans || !group.plans.length) {
      out.push(painter.grey('  不参与推荐（没有可对照的零售价）'));
      continue;
    }

    const [best, ...rest] = group.plans;

    // 三档情景：保守(P25) / 中性(中位) / 乐观(P75)。判定只认保守档。
    const scenarioLine = (plan) => {
      const c = plan.scenarios.conservative;
      const n = plan.scenarios.neutral;
      const o = plan.scenarios.optimistic;
      const fmt = (sc, tag) =>
        `${tag} ¥${String(sc.price).padEnd(7)} 佣金 ¥${String(sc.fee).padEnd(6)} → 单件贡献 ${sc.contribution >= 0 ? '' : '-'}¥${Math.abs(sc.contribution)}`;
      return [fmt(c, '保守'), fmt(n, '中性'), fmt(o, '乐观')];
    };

    if (best && best.verdict !== 'no_margin') {
      const tag = best.verdict === 'recommended' ? '★ 推荐平台' : '△ 勉强可做';
      const color = best.verdict === 'recommended' ? painter.green : painter.yellow;
      out.push(
        `  ${color(tag)}  ${platformName(best.platform)}   保本价 ¥${best.breakeven}  ·  达目标贡献需 ¥${best.targetPrice}`
      );
      for (const line of scenarioLine(best)) out.push(painter.grey(`      ${line}`));
      if (best.band.spread && best.band.spread >= 2) {
        out.push(
          painter.grey(
            `      ⚠ 该平台价格带 ${best.band.low}~${best.band.high}（P75/P25 = ${best.band.spread}×），档位很杂`
          )
        );
      }
    }

    for (const plan of rest) {
      if (plan.verdict === 'no_margin') {
        out.push(
          painter.grey(
            `     不建议  ${platformName(plan.platform)}  保守 ¥${plan.scenarios.conservative.price} 低于保本 ¥${plan.breakeven}` +
              `（乐观 ¥${plan.scenarios.optimistic.price} 才有 ¥${plan.optimisticContribution}）`
          )
        );
      } else {
        out.push(
          `     备选    ${platformName(plan.platform)}  保守 ¥${plan.scenarios.conservative.price} → 贡献 ¥${plan.conservativeContribution}` +
            painter.grey(`  保本 ¥${plan.breakeven}`)
        );
      }
    }

    // 零售对照：给出三档位置，而不是一串数让人自己猜
    const bandParts = (group.plans || []).map(
      (plan) =>
        `${platformName(plan.platform)} ${plan.band.p25} / ${plan.band.median} / ${plan.band.p75}` +
        `（${plan.band.n} 条）`
    );
    if (bandParts.length) {
      out.push(painter.grey(`  零售分位  ${bandParts.join('  ·  ')}`));
      out.push(painter.grey('            格式：P25 / 中位 / P75'));
    }

    // 有划线原价时单独提示，避免把「到手价」当标价
    const withList = (group.retails || []).filter((r) => r.listPrice && r.listPrice > (r.price || 0));
    if (withList.length) {
      const samples = withList.slice(0, 3).map((r) => `标价 ¥${r.listPrice} → 到手 ¥${r.price}`);
      out.push(painter.grey(`  到手价说明  ${samples.join(' · ')}${withList.length > 3 ? ` 等 ${withList.length} 条` : ''}`));
    }
  }

  if (!(payload.groups || []).length) {
    out.push('');
    const srcCount = payload.sourceCount || 0;
    const rsCount = payload.retailCount || 0;
    if (!srcCount) {
      out.push(painter.yellow('没有货源（1688）数据，无法比价。'));
    } else if (!rsCount) {
      out.push(painter.yellow(`有 ${srcCount} 条货源，但没有零售对照 —— 零售平台可能全部失败。`));
    } else {
      out.push(
        painter.yellow(
          `货源 ${srcCount} 条、零售 ${rsCount} 条，但没有归到同一组。通常是品类跨度大或标题差异过大。`
        )
      );
    }
  }

  out.push('');
  for (const caveat of payload.caveats || []) out.push(painter.grey(`— ${caveat}`));
  return out.join('\n');
}

function fmtCount(n) {
  if (typeof n !== 'number') return '—';
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')} 万`;
  return String(n);
}

function renderCompareTable(payload, painter) {
  const columns = [
    { key: 'idx', title: '组', align: 'right', maxWidth: 3 },
    { key: 'conf', title: '置信度', maxWidth: 10 },
    { key: 'source', title: '货源价', align: 'right', maxWidth: 9 },
    { key: 'cost', title: '成本', align: 'right', maxWidth: 9 },
    { key: 'platform', title: '推荐平台', maxWidth: 8 },
    { key: 'band', title: '零售区间', align: 'right', maxWidth: 15 },
    { key: 'conservative', title: '保守贡献', align: 'right', maxWidth: 10 },
    { key: 'optimistic', title: '乐观贡献', align: 'right', maxWidth: 10 },
    { key: 'alt', title: '备选', maxWidth: 26 },
  ];
  const rows = (payload.groups || []).map((g) => {
    const best = (g.plans || [])[0];
    const rest = (g.plans || []).slice(1).filter((p) => p.verdict !== 'no_margin');
    return {
      idx: g.groupId.replace('g', ''),
      conf: g.level,
      source: `¥${g.sources[0].price}`,
      cost: g.cost ? `¥${g.cost.total}` : '—',
      platform: best && best.verdict !== 'no_margin' ? platformName(best.platform) : '—',
      band: best ? `${best.band.p25}~${best.band.p75}` : '—',
      conservative: best ? `¥${best.conservativeContribution}` : '—',
      optimistic: best ? `¥${best.optimisticContribution}` : '—',
      alt:
        rest
          .filter((p) => p.verdict !== 'no_margin')
          .map((p) => `${platformName(p.platform)} 保守 ¥${p.conservativeContribution}`)
          .join(' · ') || '—',
    };
  });
  return renderTable(columns, rows, painter);
}

function renderCompareShare(payload) {
  const out = [];
  out.push(`# ${payload.keyword} 比价` + (payload.observedAt ? `（${new Date(payload.observedAt).toLocaleString('zh-CN', { hour12: false })}）` : ''));
  out.push('');
  let index = 0;
  for (const group of payload.groups || []) {
    if (group.level === 'conflict') continue;
    const best = (group.plans || [])[0];
    if (!best || best.verdict === 'no_margin') continue;
    index += 1;
    out.push(`## ${index}. ${group.title}  ★ 推荐上架`);
    const src = group.sources[0];
    out.push(`货源：1688 ¥${src.price}` + (src.moq != null ? `（起批 ${src.moq} 件` : '（') +
      (src.stock != null ? `，库存 ${fmtCount(src.stock)}` : '') + (src.shipping != null ? `，运费 ¥${src.shipping}）` : '）'));
    if (group.cost) {
      out.push(`到手成本：¥${group.cost.total}（含包装 ${group.cost.packaging}、售后计提 ${group.cost.afterSales}）`);
    }
    out.push(
      `推荐平台：${platformName(best.platform)}（佣金 ${(best.feeRate * 100).toFixed(0)}%）` +
        `  保守 ¥${best.scenarios.conservative.price} → 单件贡献 ¥${best.conservativeContribution}` +
        `  · 乐观 ¥${best.scenarios.optimistic.price} → ¥${best.optimisticContribution}`
    );
    out.push(`保本价 ¥${best.breakeven}，达目标贡献需 ¥${best.targetPrice}`);
    const bands = (group.plans || []).map(
      (p) => `${platformName(p.platform)} ${p.band.p25}/${p.band.median}/${p.band.p75}`
    );
    if (bands.length) out.push('零售分位（P25/中位/P75）：' + bands.join('  ·  '));
    out.push('结论：有价差，可小批量试卖（未核同款）');
    out.push('');
  }
  if (!index) {
    out.push('这批没有可推荐的上架方案。');
    out.push('');
  }
  out.push('— 货源价来自 1688 详情 SKU；零售价为列表页值；佣金为假设值，非实际费率');
  return out.join('\n');
}

/**
 * 人工确认后的核算结果（三步流程的第 3 步）
 * 与旧版 compare 的渲染区分：这里每个货源组带 targets（三分：listing/peer/reference）
 */
function renderConfirmedText(payload, painter) {
  const out = [];
  const s = payload.summary || {};
  const modeLabel = payload.assumptions && payload.assumptions.mode === 'dropship' ? '一件代发' : '囤货发货';
  out.push(
    `${payload.keyword ? painter.bold(payload.keyword) + '  ·  ' : ''}${modeLabel}  ·  ${s.groupCount || 0} 个货源组  ·  ` +
      `${s.targetCount || 0} 个对比项  ·  保守口径下 ${s.conservativePositiveCount || 0} 组有空间`
  );
  if (payload.observedAt) {
    out.push(painter.grey(`ⓘ ${payload.fromHistory ? '数据来自搜索历史' : '页面抓取值'} ${new Date(payload.observedAt).toLocaleString('zh-CN', { hour12: false })}`));
  }
  out.push(painter.grey('ⓘ 只统计人工确认过的配对；未核对的商品不参与比价'));

  for (const g of payload.groups || []) {
    out.push('');
    const src = (g.sources || [])[0] || {};
    out.push(painter.bold(`组 ${String(g.groupId || '').replace('g', '')}  ${truncate(g.title, 40)}`));

    for (const [i, sp] of (g.sources || []).slice(0, 3).entries()) {
      const bits = [`¥${sp.price}`];
      if (sp.moq != null) bits.push(`起批 ${sp.moq} 件`);
      if (sp.shipping != null) bits.push(`运费 ¥${sp.shipping}`);
      out.push(`${i === 0 ? '  货源' : '      '}  ${bits.join('   ')}${sp.specName ? '   ' + truncate(sp.specName, 20) : ''}`);
    }

    if (g.cost) {
      const c = g.cost;
      const parts = [`${c.purchase} 采购`];
      if (c.shipping) parts.push(`${c.shipping} 运费`);
      if (c.packaging) parts.push(`${c.packaging} 包装`);
      if (c.afterSales) parts.push(`${c.afterSales} 售后`);
      out.push(`  成本   ${parts.join(' + ')} = ¥${c.total}` + (c.mode === 'dropship' ? painter.grey('（一件代发）') : ''));
    }

    const listings = (g.targets || []).filter((t) => t.kind === 'listing');
    const peers = (g.targets || []).filter((t) => t.kind === 'peer');
    const refs = (g.targets || []).filter((t) => t.kind === 'reference');

    if (!listings.length && !peers.length && !refs.length) {
      out.push(painter.yellow('  ！这个货源还没勾对比项，去人工核对里补上'));
      continue;
    }

    for (const [i, t] of listings.entries()) {
      const tag = t.verdict === 'recommended' ? painter.green('★ 可上架') : t.verdict === 'possible' ? '△ 勉强  ' : painter.grey('不建议  ');
      out.push(
        `  ${tag} ${platformName(t.platform).padEnd(5)} 上架 ¥${t.price}` +
          `   佣金 ${(t.feeRate * 100).toFixed(0)}% ¥${t.fee} → 单件贡献 ${painter.bold('¥' + t.contribution)}` +
          (i === 0 ? painter.grey('  ← 最优') : '')
      );
    }

    for (const t of peers) {
      out.push(
        painter.grey(
          `     批发对照 ${platformName(t.platform)} ¥${t.price}  他比你` +
            `${(t.gap || 0) > 0 ? '贵' : '便宜'} ¥${Math.abs(t.gap || 0)}` +
            (t.gapPct != null ? `（${t.gapPct > 0 ? '+' : ''}${t.gapPct}%）` : '')
        )
      );
    }

    for (const t of refs) {
      out.push(
        painter.grey(
          `     市场参考 ${platformName(t.platform)} ¥${t.price}  （比价站展示价，不是你可在其上开店）`
        )
      );
    }
  }

  if (!(payload.groups || []).length) {
    out.push('');
    out.push(painter.yellow('还没有标货源，或标了但没勾对比项。'));
  }

  out.push('');
  for (const caveat of payload.caveats || []) out.push(painter.grey(`— ${caveat}`));
  return out.join('\n');
}

/**
 * 候选列表（三步流程第 1 步）
 * 目标：让人能看清平台、价格、图片相似度，并拿到 platform:itemId 去 mark / confirm
 */
function renderCandidates(payload, opts = {}) {
  if ((opts.format || 'text') === 'json') return renderJson(payload);
  const painter = makePainter(opts.color !== false);
  return renderCandidatesText(payload, painter);
}

function renderCandidatesText(payload, painter) {
  const out = [];
  const src = (payload.candidates && payload.candidates.sources) || [];
  const failed = (payload.platformStatus || []).filter((p) => !p.ok);
  const hashed = payload.imageHashStats ? payload.imageHashStats.hashed : 0;

  out.push(
    `${painter.bold(payload.keyword || '')}  ·  候选 ${src.length} 个  ·  图片指纹 ${hashed}/${src.length}`
  );
  if (payload.observedAt) {
    out.push(painter.grey(`ⓘ ${payload.fromHistory ? '数据来自搜索历史' : '页面抓取值'} ${new Date(payload.observedAt).toLocaleString('zh-CN', { hour12: false })}`));
  }
  out.push(painter.grey('ⓘ 候选只是候选：标货源用 mark，勾同款用 confirm，没确认过的不参与比价'));

  // 配额：collect 之后最需要知道的就是「还能不能再拉」
  if (payload.quota) {
    const bits = Object.entries(payload.quota)
      .filter(([, q]) => q.search || q.detail)
      .map(([id, q]) => {
        const sq = q.search || {};
        const dq = q.detail || {};
        const tight = (sq.remaining ?? 9) <= 1 || (dq.remaining ?? 9) <= 1;
        const text = `${platformName(id)} 搜${sq.remaining ?? '—'}/${sq.limit ?? '—'} 详${dq.remaining ?? '—'}/${dq.limit ?? '—'}`;
        return tight ? painter.yellow(text) : painter.grey(text);
      });
    if (bits.length) out.push(`ⓘ 本小时剩余配额　${bits.join('　')}`);
  }

  if (failed.length) {
    out.push('');
    out.push(painter.yellow(`⚠ ${failed.length} 个平台没拉到数据：`));
    for (const f of failed) {
      const hint =
        f.guard === 'quota' ? `（配额用完，约 ${Math.ceil((f.retryAfterSeconds || 60) / 60)} 分钟后恢复）`
          : f.guard === 'blank-page' ? '（静默限流，等 10 分钟或人工滑一次）'
            : f.needsVerification ? '（人工过验证，滑完立即生效）'
              : '';
      out.push(painter.yellow(`   ${platformName(f.platform)}：${truncate(f.error || '未知原因', 52)}${hint}`));
    }
  }

  // 按平台分组，组内价格升序
  const byPlatform = new Map();
  for (const c of src) {
    if (!byPlatform.has(c.platform)) byPlatform.set(c.platform, []);
    byPlatform.get(c.platform).push(c);
  }
  const platforms = [...byPlatform.entries()].sort((a, b) => {
    const rank = (p) => (RETAIL.has(p) ? 0 : 1);
    if (rank(a[0]) !== rank(b[0])) return rank(a[0]) - rank(b[0]);
    const min = (list) => Math.min(...list.map((x) => x.priceLow ?? Infinity));
    return min(a[1]) - min(b[1]);
  });

  for (const [platform, list] of platforms) {
    list.sort((a, b) => (a.priceLow ?? Infinity) - (b.priceLow ?? Infinity));
    const kind = RETAIL.has(platform) ? '' : SOURCE_PLATFORM.has(platform) ? '  [批发价]' : '  [比价站展示价]';
    out.push('');
    out.push(painter.bold(`${platformName(platform)} · ${list.length} 个${kind}`));
    for (const c of list.slice(0, 12)) {
      const price = c.priceLow != null && c.priceHigh != null && c.priceLow !== c.priceHigh
        ? `¥${c.priceLow}~${c.priceHigh}`
        : `¥${c.priceLow ?? '—'}`;
      const flags = [];
      if (c.isMarkedSource) flags.push(painter.green('已标货源'));
      if ((c.confirmedTargets || []).length) flags.push(`已勾${c.confirmedTargets.length}`);
      if (c.priceSource === 'list-approx') flags.push('约价');
      out.push(
        `  ${price.padEnd(12)} ${truncate(c.title, 34).padEnd(36)} ${painter.grey(`${c.platform}:${c.itemId}`)}` +
          (flags.length ? '  ' + flags.join(' ') : '')
      );
    }
    if (list.length > 12) out.push(painter.grey(`  …另有 ${list.length - 12} 个`));
  }

  out.push('');
  out.push(painter.grey('标货源：mark --platform 1688 --item-id <id>'));
  out.push(painter.grey('勾同款：confirm --source 1688:<id> --target jd:<id>'));
  out.push(painter.grey('出结果：compare-confirmed'));
  return out.join('\n');
}

function renderJson(payload) {

  return JSON.stringify(payload, null, 2);

}



/**

 * @param {object} payload core.fetchMany 的返回值

 * @param {{format?:string, color?:boolean}} opts

 */

/** 关注清单（wfq watch list） */
function renderWatchList(payload) {
  const items = payload.items || [];
  const lines = [];
  lines.push(`关注 ${payload.count} 个${payload.overLimit ? `（超过建议上限 ${payload.softLimit}，刷新会变慢）` : ''}`);
  lines.push('');
  if (!items.length) {
    lines.push('  （还没有关注）在查价结果里点星标即可加入。');
    return lines.join(NL);
  }
  for (const it of items) {
    lines.push(`  ${it.key}  ${it.title || '(无标题)'}`);
    lines.push(`      关键词 ${it.keyword || '(缺，刷不了)'} · 加入于 ${String(it.addedAt || '').slice(0, 16).replace('T', ' ')}`);
  }
  return lines.join(NL);
}

/** 刷新结果（wfq watch refresh） */
function renderWatchRefresh(payload) {
  const lines = [];
  const secs = Math.round(((new Date(payload.finishedAt) - new Date(payload.startedAt)) || 0) / 1000);
  lines.push(`刷新完成：${payload.groups} 组 / ${payload.requests} 次请求 / 用时 ${secs}s`);
  lines.push(`  命中 ${payload.updated} 个 · 本次未出现 ${payload.missing} 个`);
  const stopped = Object.entries(payload.stoppedPlatforms || {});
  if (stopped.length) {
    lines.push('');
    lines.push('已暂停的平台：');
    for (const [platform, info] of stopped) lines.push(`  ${platformName(platform)}：${info.text}`);
  }
  return lines.join(NL);
}

/** 刷新前估算（wfq watch estimate） */
function renderWatchEstimate(payload) {
  const lines = [];
  const mins = Math.max(1, Math.round((payload.estMs || 0) / 60000));
  lines.push(`关注 ${payload.items} 个（可刷新 ${payload.refreshable} 个）→ ${payload.requests} 次请求，约 ${mins} 分钟`);
  if (payload.missingKeyword) lines.push(`  有 ${payload.missingKeyword} 个关注项缺少关键词，刷新会跳过它们`);
  if ((payload.platforms || []).length) {
    lines.push('');
    for (const p of payload.platforms) {
      const left = p.remaining == null ? '配额未知' : `本小时剩 ${p.remaining} 次`;
      const warn =
        p.enough === false
          ? p.resetInSeconds
            ? `（不够，约 ${Math.max(1, Math.round(p.resetInSeconds / 60))} 分钟后恢复）`
            : '（不够，会被限频）'
          : '';
      lines.push(`  ${platformName(p.platform)}：需要 ${p.requests} 次 · ${left}${warn}`);
    }
  }
  return lines.join(NL);
}

/** 大促候选（wfq promo report） */
function renderPromoReport(payload) {
  const lines = [];
  lines.push(`大促候选 · 生成于 ${String(payload.generatedAt).slice(0, 16).replace('T', ' ')}`);
  lines.push(`规则文件 ${payload.rulesFile}（共 ${payload.rulesCount} 条，当前生效 ${(payload.activeRules || []).length} 条）`);
  if ((payload.activeRules || []).length) {
    lines.push('  生效中：' + payload.activeRules.map((r) => `${r.name}`).join(' · '));
  } else {
    lines.push('  当前没有生效中的规则（到手价 = 可比价）');
  }
  lines.push('');
  if (!(payload.candidates || []).length) {
    lines.push('  （关注清单为空，先 wfq watch add 或在查价页点关注）');
    return lines.join(NL);
  }
  for (const c of payload.candidates) {
    const est = c.estimated == null ? '—' : `¥${c.estimated}`;
    lines.push(`  ${c.score.summary}  ${platformName(c.platform)} ${String(c.title).slice(0, 34)}`);
    lines.push(`      现价 ${c.current == null ? '—' : '¥' + c.current} · 按规则估算到手 ${est} · ${c.days} 天采样`);
    for (const part of c.score.parts) {
      lines.push(`      ${part.label.padEnd(6)} ${String(part.point).padEnd(5)} ×${(part.weight * 100).toFixed(0)}%  ${part.reason}`);
    }
    if ((c.breakdown || []).length) {
      lines.push('      规则明细：' + c.breakdown.map((b) => `${b.rule} -¥${b.cut}`).join('；'));
    }
    if (c.score.missing.length) lines.push('      缺：' + c.score.missing.join('、'));
  }
  lines.push('');
  lines.push('说明：缺项不计分；没有测算过的候选「单件贡献」为 0 分，不会被当成优点。');
  return lines.join(NL);
}

function render(payload, opts = {}) {

  const format = opts.format || 'text';

  const painter = makePainter(opts.color !== false);



  if (format === 'json') return renderJson(payload);

  // V2 关注清单 / 刷新 / 估算
  if (payload && payload.view === 'watch-list') return renderWatchList(payload);
  if (payload && payload.view === 'watch-refresh') return renderWatchRefresh(payload);
  if (payload && payload.view === 'watch-estimate') return renderWatchEstimate(payload);
  if (payload && payload.view === 'promo-report') return renderPromoReport(payload);

  if (format === 'md') return renderMarkdown(payload);

  if (format === 'share') {
    return payload.groups ? renderCompareShare(payload) : renderShare(payload);
  }
  if (payload.groups) {
    const isConfirmed = payload.groups.some((g) => Array.isArray(g.targets));
    if (format === 'table') return isConfirmed ? renderCompareTable(payload, painter) : renderCompareTable(payload, painter);
    return isConfirmed ? renderConfirmedText(payload, painter) : renderCompareText(payload, painter);
  }

  if (format === 'table') {

    // table：只要表格，不要结论块

    const cloned = { ...payload, summary: null, view: null };

    return renderText(cloned, painter, opts);

  }

  return renderText(payload, painter, opts);

}



module.exports = {

  render,

  platformName,

  renderCandidates,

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

