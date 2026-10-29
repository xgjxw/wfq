// 1688 (1688.com) 提取逻辑
//
// 1) 搜索 URL：旧路径 /youxuan.html 已失效，会 302 到 selloffer 并丢掉关键词；
//    现在走 /selloffer/offer_search.htm?keywords=<GBK>（1688 与购物党一样用 GBK）。
// 2) 1688 搜索必过滑块（_____tmd_____/punish），过不了就是白屏骨架屏，
//    所以需要长一点的就绪等待，并把白屏单独报出来。
const iconv = require('iconv-lite');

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
  platform: '1688',
  name: '1688 批发',
  guardKeyword: true,
  keywordEncoding: 'gbk',
  settleTimeoutMs: 18000,
  // 1688 的失败形态主要是白屏骨架屏：只认「结果容器出现」才算就绪，
  // 光看正文长度会被骨架屏骗过（V3.1-3）
  requireResultContainer: true,
  verificationMarkers: [
    'passport',
    'login',
    '_____tmd_____',
    'punish',
    'captcha',
    '验证码拦截',
    '请拖动下方滑块',
    '滑块完成验证',
    // 1688 把 punish 流程最后会跳到问卷页，这也属于风控拦截
    'survey.taobao.com',
    'zhiliao',
  ],
  // 需要登录的地址特征：1688 搜索会跳 login.taobao.com / login.1688.com
  loginMarkers: ['login.1688.com', 'login.taobao.com', 'member/jump', 'passport', 'login.taobao'],
  searchUrl: (keyword) =>
    `https://s.1688.com/selloffer/offer_search.htm?keywords=${gbkPercentEncode(keyword)}`,
  gbkPercentEncode,
  extractScript: `
    (() => {
      // 检查是否处于风控/重定向页
      const href = location.href || '';
      if (href.indexOf('passport') !== -1 || href.indexOf('login') !== -1 || href.indexOf('_____tmd_____') !== -1 || href.indexOf('punish') !== -1) {
        return JSON.stringify({ verification: true, count: 0, items: [], message: '1688 触发安全验证或需重新登录' });
      }

      // 1688 常见 offer 卡片选择器
      const cardSelectors = [
        '.space-common-offer',
        '.mo-offer-card',
        '.sm-offer-item',
        'div[data-offer-id]',
        '.mo-offer',
        'div[class*="offer-card"]',
        'div[class*="OfferCard"]',
        'div[class*="common-offer"]'
      ];
      
      let cards = [];
      for (const sel of cardSelectors) {
        const found = [...document.querySelectorAll(sel)];
        if (found.length > cards.length) {
          cards = found;
        }
      }

      // 如果未找到特定 card 类，回退查找所有含 detail.1688.com/offer 的链接容器
      if (!cards.length) {
        const offerLinks = [...document.querySelectorAll('a[href*="detail.1688.com/offer/"]')];
        const containers = new Set();
        for (const a of offerLinks) {
          const box = a.closest('.offer-card, .mo-offer, li, div') || a.parentElement;
          if (box && box.innerText && box.innerText.length > 20) {
            containers.add(box);
          }
        }
        cards = [...containers];
      }

      const seen = new Set();
      const items = [];

      for (const card of cards) {
        // 查找详情链接和 offer_id
        const a = card.querySelector('a[href*="offer/"], a[href*="1688.com"], a');
        if (!a && !card.getAttribute('data-offer-id')) continue;

        const href = a ? (a.href || '') : '';
        let id = card.getAttribute('data-offer-id') || '';
        if (!id && href) {
          const m = href.match(/offer\\/(\\d+)\\.html/) || href.match(/id=(\\d+)/);
          if (m) id = m[1];
        }
        if (!id || seen.has(id)) continue;

        // 标题
        const titleEl = card.querySelector('.title, .mo-offer-title, [class*="title"], a[title]');
        let title = (titleEl ? (titleEl.getAttribute('title') || titleEl.innerText) : (a ? a.innerText : '')).trim();
        title = title.replace(/^(undefined|null)/, '').trim();
        if (!title || title.length < 3) continue;

        // 价格：1688 的价格节点常被拆成多行（¥10 / .8 / 运费3元），先压平空白再交给下游解析，
        // 否则解析只会取到整数部分。
        const priceEl = card.querySelector('.price, .mo-price, [class*="price"], [class*="Price"]');
        const price_text = priceEl ? (priceEl.innerText || '').trim() : '';

        // MOQ 起批量
        const moqEl = card.querySelector('[class*="quantity"], [class*="moq"], [class*="unit"]');
        const moq_text = moqEl ? (moqEl.innerText || '').trim() : '';

        // 店铺/供应商
        const sellerEl = card.querySelector('.company-name, .shop-name, [class*="company"], [class*="seller"]');
        const seller = sellerEl ? (sellerEl.innerText || '').trim() : '1688 供应商';

        // 销量/成交
        const salesEl = card.querySelector('[class*="sale"], [class*="trade"], [class*="booked"]');
        const sales_text = salesEl ? (salesEl.innerText || '').trim() : '';

        // 图片
        const img = card.querySelector('img');
        let image_url = '';
        if (img) {
          image_url = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || '';
        }

        seen.add(id);
        items.push({
          id,
          title: title.slice(0, 200),
          url: href.startsWith('//') ? 'https:' + href : href,
          price_text,
          list_price_text: '',
          price_signal: [moq_text, sales_text].filter(Boolean).join(' · '),
          mall: '1688工厂',
          seller,
          image_url,
          text: (card.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 200)
        });
      }

      return JSON.stringify({ count: items.length, items });
    })()
  `
};
