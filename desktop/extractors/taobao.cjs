// 淘宝 (taobao.com) 提取逻辑
//
// 结构要点（实测）：
//   - 商品卡片的类名是 CSS Modules 哈希（doubleCard--gO3Bz6bu），**不能依赖类名**
//   - 稳定锚点：商品链接 a[href*="item.taobao.com/item.htm"]，id 在 query 的 id= 上
//   - 广告位用 click.simba.taobao.com，与自然结果分开，正好可以直接排除
//   - 卡片文本形如：
//       保温杯定制logo水杯刻字...
//       1万+餐具收藏家看过
//       ¥
//       15
//       .8
//       600+人付款
//       浙江 金华 包邮
//       苏伦趣旗舰店
//     价格会被拆成「¥ / 15 / .8」多行，所以价格文本统一压平后再交给下游
module.exports = {
  platform: 'taobao',
  name: '淘宝',
  guardKeyword: true,
  // 先开首页再跳搜索页会拿到未渲染的空壳，必须直接进搜索页
  skipHome: true,
  verificationMarkers: [
    'login.taobao.com',
    'passport',
    'punish',
    '验证码',
    '滑动验证',
    '亲，请稍后再试',
  ],
  loginMarkers: ['login.taobao.com', 'passport'],
  settleTimeoutMs: 18000,
  searchUrl: (keyword) => `https://s.taobao.com/search?q=${encodeURIComponent(keyword)}`,

  extractScript: `
    (() => {
      const href = location.href || '';
      const title = document.title || '';
      if (/login\\.taobao\\.com|passport|punish/.test(href) || /验证|登录/.test(title)) {
        return JSON.stringify({ verification: true, count: 0, items: [] });
      }

      const links = [...document.querySelectorAll('a[href*="item.taobao.com/item.htm"], a[href*="item.tmall.com/item.htm"]')];
      const seen = new Set();
      const items = [];

      /** 从 anchor 往上找到"包含价格"的卡片容器 */
      const findCard = (a) => {
        let box = a;
        for (let i = 0; i < 6 && box.parentElement; i++) {
          box = box.parentElement;
          const text = box.innerText || '';
          if (/[¥￥]/.test(text) && text.length > 30 && text.length < 1200) return box;
        }
        return a.parentElement;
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

      const firstLine = (text) =>
        String(text || '').split('\\n').map((s) => s.trim()).filter(Boolean);

      for (const a of links) {
        const href = a.href || '';
        const m = href.match(/[?&]id=(\\d+)/);
        if (!m) continue;
        const id = m[1];
        if (seen.has(id)) continue;

        const card = findCard(a);
        if (!card) continue;
        const lines = firstLine(card.innerText || '');
        const joined = lines.join(' ');

        // 标题：优先用链接自身文本的第一行
        let title = (firstLine(a.innerText || '')[0] || lines[0] || '').trim();
        if (title.length < 4) continue;

        // 价格：逐行读，避免「3.01」和「2人付款」粘成 3.012
        const prices = readPrices(lines);
        if (!prices.length) continue;

        const price_text = '¥' + prices[0];
        const list_price_text = prices.length > 1 ? '¥' + prices[1] : '';

        // 销量：「600+人付款」「1万+人付款」
        const salesMatch = joined.match(/([\\d.]+\\s*万?\\+?)\\s*人付款/) || joined.match(/已售\\s*([\\d.]+\\s*万?\\+?)/);
        const sales_text = salesMatch ? salesMatch[0] : '';

        // 店铺：最后一行通常是店铺名
        const shopLine = [...lines].reverse().find((l) => /旗舰店|专营店|专卖店|企业店|品牌店|工厂店|店$/.test(l));
        const mall = shopLine || '';

        const img = card.querySelector('img');
        let image_url = '';
        if (img) {
          image_url = img.getAttribute('data-src') || img.getAttribute('src') || img.currentSrc || '';
          if (image_url.indexOf('//') === 0) image_url = 'https:' + image_url;
        }

        seen.add(id);
        items.push({
          id,
          title: title.slice(0, 200),
          url: 'https://item.taobao.com/item.htm?id=' + id,
          price_text,
          list_price_text,
          price_signal: sales_text,
          mall: mall.slice(0, 40),
          image_url,
          text: joined.slice(0, 200),
        });
      }

      return JSON.stringify({ count: items.length, items });
    })()
  `,
};
