// 购物党 (gwdang.com) 提取逻辑
//
// 教训一：绝不能对全页做 `a` 兜底。购物党首页「折扣精选」用的是同一套卡片组件，
// 一旦搜索页被重定向到首页，泛化选择器就会把驱蚊喷雾、灰枣当成「保温杯」结果。
// 因此这里严格限定在搜索结果容器内，找不到容器就返回 0 条，由引擎报「结构可能已变化」。
//
// 教训二：搜索词必须用 **GBK** 编码。购物党表单写的是 accept-charset="gbk"，
// 用 UTF-8 百分号编码传 s_product，服务端按 GBK 解码就会变成「淇濇俯鏉？」。
const iconv = require('iconv-lite');

/** 把关键词编码成 GBK 百分号形式，与站点表单保持一致 */
function gbkPercentEncode(text) {
  const bytes = iconv.encode(String(text), 'gbk');
  let out = '';
  for (const b of bytes) {
    const hi = b >> 4;
    const lo = b & 0x0f;
    out +=
      '%' +
      (hi < 10 ? String.fromCharCode(48 + hi) : String.fromCharCode(55 + hi)) +
      (lo < 10 ? String.fromCharCode(48 + lo) : String.fromCharCode(55 + lo));
  }
  return out;
}

module.exports = {
  platform: 'gwdang',
  name: '购物党',
  guardKeyword: true,
  // 地址里带的是 GBK 百分号编码，引擎会用 gbkPercentEncode + encodeURIComponent 两种形式校验
  keywordEncoding: 'gbk',
  // 验证页 / 登录墙 / 拦截页
  verificationMarkers: [
    'verify.html',
    '/slider/',
    '_____tmd_____',
    'punish',
    '登录页面',
    '验证页面',
    '/user/login',
    'from_url=',
    'passport',
  ],
  // 需要登录才能继续的地址特征（用于给出「去登录」提示，而不是笼统报验证）
  loginMarkers: ['/user/login', 'from_url=', 'passport'],
  searchUrl: (keyword) =>
    `https://www.gwdang.com/search?crc64=1&s_product=${gbkPercentEncode(keyword)}`,
  gbkPercentEncode,

  extractScript: `
    (() => {
      // 1) 拦截页判定
      const href = location.href || '';
      const title = document.title || '';
      if (href.indexOf('verify.html') !== -1 || href.indexOf('/slider/') !== -1 ||
          title.indexOf('\\u9a8c\\u8bc1') !== -1 || title.indexOf('\\u767b\\u5f55') !== -1) {
        return JSON.stringify({ verification: true, count: 0, items: [] });
      }

      // 2) 只在搜索结果容器内取样
      const containers = [
        document.querySelector('div.content_list ul.dp-list'),
        document.querySelector('div.content_list'),
        document.querySelector('ul.dp-list'),
        document.querySelector('ul.searchList'),
        document.querySelector('ul.searchListNew')
      ].filter(Boolean);

      if (!containers.length) {
        return JSON.stringify({ count: 0, items: [], reason: 'no-result-container' });
      }

      const root = containers[0];
      const cards = [...root.querySelectorAll('li')].filter(li => li.innerText && li.innerText.trim());
      const seen = new Set();
      const items = [];

      const pickText = (card, sels) => {
        for (const sel of sels) {
          const el = card.querySelector(sel);
          if (el) {
            const t = (el.innerText || '').trim();
            if (t) return t;
          }
        }
        return '';
      };

      const pickTitle = (card, fallbackA) => {
        for (const sel of ['.title', '.desc', '.pro-name', '.name', '[class*="title"]']) {
          const el = card.querySelector(sel);
          if (el) {
            const t = (el.getAttribute('title') || el.innerText || '').trim();
            if (t.length >= 4) return t;
          }
        }
        const img = card.querySelector('img');
        if (img && img.getAttribute('alt')) {
          const alt = img.getAttribute('alt').trim();
          if (alt.length >= 4) return alt;
        }
        if (fallbackA) {
          const t = (fallbackA.getAttribute('title') || fallbackA.innerText || '').trim();
          if (t.length >= 4) return t;
        }
        return '';
      };

      for (const card of cards) {
        if (card.classList.contains('nothing')) continue;

        // 必须是商品详情链接（crc64 或 dp），不接受任何普通链接
        const a = card.querySelector('a[href*="crc64"], a[href*="dp:"], a[href*="dp_"], a[href*="/dp/"]');
        if (!a) continue;

        const link = a.href || '';
        let id = '';
        const m1 = link.match(/dp[:_/](\\d+)/);
        const m2 = link.match(/crc64\\/([a-zA-Z0-9]{6,})/);
        const m3 = link.match(/[?&]id=(\\d+)/);
        if (m1) id = m1[1];
        else if (m2) id = m2[1];
        else if (m3) id = m3[1];
        else {
          const parts = link.match(/[a-zA-Z0-9]{6,}/g);
          id = parts ? parts.join('').slice(-16) : '';
        }
        if (!id || seen.has(id)) continue;

        let title = pickTitle(card, a).replace(/^(undefined|null)/, '').trim();
        if (!title) continue;

        const price_text = pickText(card, ['.curPrice', '#price-1', '.bigRedPrice', '.dsj-price', '.cdj-price', '[class*="curPrice"]', '.price']).trim();
        // 搜索卡片如果连价格都拿不到，基本不是结果卡，直接丢弃
        if (!price_text) continue;

        const list_price_text = pickText(card, ['.orgPrice', 'del', 's']);
        const mall = pickText(card, ['.site-name', '.site-info .site-name', '.mall_tit', '.site-info', '.site']);
        const signals = [...card.querySelectorAll('.promo-list .item, .badge, .tag, .d-tag, .badge-update-time')]
          .map(x => (x.innerText || '').trim())
          .filter(Boolean);

        // 真实平台归属：购物党自己不卖货，卡片上会标「京东/天猫/淘宝/拼多多」
        // 优先读直达链接域名，其次读平台标识文本/图标，最后退回店铺名猜测
        let real_url = '';
        for (const link2 of card.querySelectorAll('a[href]')) {
          const h = link2.href || '';
          if (/item\.jd\.com|item\.m\.jd\.com|u\.jd\.com|item\.taobao\.com|detail\.tmall\.com|detail\.tmall\.hk|mobile\.yangkeduo\.com|haohuo\.jinritemai\.com|detail\.1688\.com/.test(h)) {
            real_url = h;
            break;
          }
        }

        const badgeText = [
          (card.querySelector('.site-ico, .site-icon, .platform, [class*="siteLogo"], [class*="platform"]') || {}).className || '',
          (card.querySelector('.site-ico, .site-icon, .platform, [class*="siteLogo"], [class*="platform"]') || {}).textContent || '',
          ...( [...card.querySelectorAll('img[src*="jd"], img[src*="taobao"], img[src*="tmall"], img[src*="pinduoduo"], img[src*="yangkeduo"]')]
                .map(el => (el.getAttribute('src') || '')) ),
        ].join(' ');

        const iconSrc = [...card.querySelectorAll('img')]
          .map(el => (el.getAttribute('src') || '') + ' ' + (el.getAttribute('class') || ''))
          .join(' ');
        const hint = (badgeText + ' ' + iconSrc + ' ' + (card.innerText || '')).toLowerCase();

        let real_platform = '';
        if (real_url) {
          if (/item\.jd\.com|u\.jd\.com/.test(real_url)) real_platform = 'jd';
          else if (/taobao\.com|tmall\.com|tmall\.hk/.test(real_url)) real_platform = 'taobao';
          else if (/yangkeduo|pinduoduo/.test(real_url)) real_platform = 'pdd';
          else if (/jinritemai/.test(real_url)) real_platform = 'douyin';
          else if (/1688\.com/.test(real_url)) real_platform = '1688';
        }
        if (!real_platform) {
          if (/京东|jd\.com|jd-/.test(hint)) real_platform = 'jd';
          else if (/天猫|淘宝|taobao|tmall/.test(hint)) real_platform = 'taobao';
          else if (/拼多多|pinduoduo|yangkeduo/.test(hint)) real_platform = 'pdd';
          else if (/抖音|jinritemai/.test(hint)) real_platform = 'douyin';
          else if (/1688|阿里巴巴/.test(hint)) real_platform = '1688';
        }

        const img = card.querySelector('img');
        let image_url = '';
        if (img) {
          image_url = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || '';
          if (image_url.indexOf('//') === 0) image_url = 'https:' + image_url;
          // 懒加载占位图不是商品图（实测抓到 gwdang 自己的 loading_280.png）。
          // 留着它界面上就是一排灰圈，比没有图更误导人。
          if (/gwdang\.com\/template\/|\/loading_|spacer|blank\.(?:gif|png)/i.test(image_url)) image_url = '';
        }

        seen.add(id);
        items.push({
          id,
          title: title.slice(0, 200),
          url: link,
          price_text,
          list_price_text,
          price_signal: signals.join(' ').slice(0, 100),
          mall: mall.slice(0, 50),
          image_url,
          real_platform,
          real_url,
          text: (card.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 200)
        });
      }

      return JSON.stringify({ count: items.length, items });
    })()
  `,
};
