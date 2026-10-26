// 慢慢买 (manmanbuy.com) 提取逻辑
module.exports = {
  platform: 'manmanbuy',
  name: '慢慢买',
  guardKeyword: true,
  verificationMarkers: ['verify', 'captcha', '_____tmd_____', 'punish'],
  searchUrl: (keyword) => `https://s.manmanbuy.com/pc/search/result?c=discount&keyword=${encodeURIComponent(keyword)}`,
  extractScript: `
    (() => {
      const anchors = [...document.querySelectorAll('a[href*="discuxiao_"]')];
      const seen = new Set();
      const items = [];
      for (const a of anchors) {
        const m = (a.href || '').match(/discuxiao_(\\d+)/);
        if (!m) continue;
        const id = m[1];
        if (seen.has(id)) continue;
        const box = a.closest('li') || a.parentElement?.parentElement || a.parentElement;
        if (!box) continue;
        const pick = (prefix) => {
          const el = box.querySelector('[class*="' + prefix + '"]');
          return el ? (el.innerText || '').trim() : '';
        };
        const priceEls = [...box.querySelectorAll('a')]
          .map(x => (x.innerText || '').trim())
          .filter(t => /\\u5143/.test(t));
        const title = (a.getAttribute('title') || a.innerText || '').trim().replace(/^undefined/, '');
        if (!title || !priceEls.length) continue;
        const img = box.querySelector('img');
        let image_url = '';
        if (img) {
          image_url = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || '';
        }
        const oldEl = box.querySelector('del') || box.querySelector('s');
        const list_price_text = oldEl ? (oldEl.innerText || '').trim() : '';
        seen.add(id);
        items.push({
          id,
          title: title.slice(0, 200),
          url: a.href,
          price_text: (priceEls[0] || '').trim(),
          list_price_text,
          price_signal: pick('itemTag'),
          listed_at: pick('itemTime'),
          mall: pick('itemMall'),
          image_url,
          text: (box.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 200)
        });
      }
      return JSON.stringify({ count: items.length, items });
    })()
  `
};
