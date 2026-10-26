// 京东 (jd.com) 提取逻辑
//
// 结构要点（实测）：
//   - 卡片类名是 CSS Modules 哈希（_card_1y1ag_92），不能依赖类名
//   - 稳定锚点：[data-sku]（30 个），sku 就是商品 id
//   - **商品链接全部指向 chat.jd.com（客服）**，没有 item.jd.com 链接，
//     所以 url 自己拼：https://item.jd.com/<sku>.html
//   - 卡片文本形如：
//       广告                        ← 广告位
//       苏泊尔（SUPOR）保温杯316L...
//       自带茶滤 |近7日热销商品
//       ¥
//       80
//       .
//       91
//       到手价
//       ¥89.9
//       京东秒杀 券满1享9折
//       已售10万+
//       苏泊尔水具京东自营旗舰店
//     价格同样被拆成多行，统一压平后再交给下游解析
module.exports = {
  platform: 'jd',
  name: '京东',
  guardKeyword: true,
  // 先开首页再跳搜索页会拿到未渲染的空壳，必须直接进搜索页
  skipHome: true,
  verificationMarkers: [
    'passport.jd.com',
    'plogin',
    '验证码',
    '安全验证',
    'punish',
  ],
  loginMarkers: ['passport.jd.com', 'plogin.m.jd.com'],
  settleTimeoutMs: 18000,
  searchUrl: (keyword) =>
    `https://search.jd.com/Search?keyword=${encodeURIComponent(keyword)}&enc=utf-8`,

  extractScript: `
    (() => {
      const href = location.href || '';
      const title = document.title || '';
      if (/passport|plogin/.test(href) || /登录|验证/.test(title)) {
        return JSON.stringify({ verification: true, count: 0, items: [] });
      }

      const nodes = [...document.querySelectorAll('[data-sku]')];
      const seen = new Set();
      const items = [];

      /** 往上找到"包含价格、又不过大"的卡片容器 */
      const findCard = (el) => {
        let box = el;
        for (let i = 0; i < 6 && box.parentElement; i++) {
          const text = box.innerText || '';
          if (/[¥￥]/.test(text) && text.length > 40 && text.length < 1500) return box;
          box = box.parentElement;
        }
        return el.parentElement;
      };


      /**
       * 逐行读价格。DOM 会把价格拆成「¥ / 15 / .8」多行，
       * 而整段压平会把「3.01」和后面的「2人付款」粘成 3.012。
       * 所以按行处理：遇到 ¥ 行就往下收集纯数字行，拼到像完整价格为止。
       */
      const readPrices = (lines) => {
        const nums = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i].replace(/\\s+/g, '');
          const same = l.match(/^[¥￥](\\d+(?:\\.\\d+)?)$/);
          if (same) { nums.push(same[1]); continue; }
          if (l === '¥' || l === '￥') {
            let acc = '';
            for (let j = i + 1; j < lines.length && j <= i + 4; j++) {
              const t = lines[j].replace(/\\s+/g, '');
              if (!/^\\d*\\.?\\d+$/.test(t)) break;
              acc += t;
              if (/^\\d+\\.\\d{1,2}$/.test(acc)) break;
            }
            if (acc) nums.push(acc);
          }
        }
        return nums;
      };

      const lines = (text) =>
        String(text || '').split('\\n').map((s) => s.trim()).filter(Boolean);

      for (const el of nodes) {
        const sku = String(el.getAttribute('data-sku') || '').trim();
        if (!/^\\d{6,}$/.test(sku)) continue;
        if (seen.has(sku)) continue;

        const card = findCard(el);
        if (!card) continue;
        const rows = lines(card.innerText || '');
        const joined = rows.join(' ');

        // 标题：跳过「广告」「自营」等标记行，取第一行像标题的
        const titleRow = rows.find(
          (l) => l.length >= 8 && !/^(广告|自营|新品|秒杀|直播)$/.test(l) && !/^[¥￥]/.test(l) && !/^\\d+(\\.\\d+)?$/.test(l)
        );
        if (!titleRow) continue;

        // 价格：逐行读；同时跳过「已减￥3.87」这类优惠额行
        const priceLines = rows.filter((r) => !/已减|立减|直减|满减|用券|返现|赠送/.test(r));
        const prices = readPrices(priceLines);
        if (!prices.length) continue;

        const price_text = '¥' + prices[0];
        const list_price_text = prices.length > 1 ? '¥' + prices[1] : '';

        // 销量：「已售10万+」
        const salesMatch = joined.match(/已售\\s*[\\d.]+\\s*万?\\+?/) || joined.match(/[\\d.]+万\\+?人付款/);
        // 促销标签：「京东秒杀」「到手价」「政府补贴价」
        const promo = ['京东秒杀', '到手价', '政府补贴价', '百亿补贴', '新人价', '包邮'].filter((w) =>
          joined.includes(w)
        );
        const price_signal = [salesMatch ? salesMatch[0] : '', ...promo].filter(Boolean).join(' ');

        // 店铺：最后一行常见「XX京东自营旗舰店」
        const shopLine = [...rows].reverse().find((l) => /旗舰店|专营店|专卖店|自营店|京东自营/.test(l));

        const img = card.querySelector('img');
        let image_url = '';
        if (img) {
          image_url =
            img.getAttribute('data-lazy-img') ||
            img.getAttribute('data-src') ||
            img.getAttribute('src') ||
            img.currentSrc ||
            '';
          if (image_url.indexOf('//') === 0) image_url = 'https:' + image_url;
        }

        seen.add(sku);
        items.push({
          id: sku,
          title: titleRow.slice(0, 200),
          url: 'https://item.jd.com/' + sku + '.html',
          price_text,
          list_price_text,
          price_signal,
          mall: (shopLine || '').slice(0, 40),
          image_url,
          text: joined.slice(0, 200),
        });
      }

      return JSON.stringify({ count: items.length, items });
    })()
  `,
};
