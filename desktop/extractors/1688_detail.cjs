// 1688 商品详情提取（拿「确切价」，不是列表里的约价）
//
// 实测结论（offer 867643422128）：
//   列表页 ¥0.55「起」 = 新人价 / 首件预估到手价，不是商品价
//   详情页 window.context.result.data 里有：
//     mainPrice.fields.finalPriceModel.onHandPrice        新人价
//     mainPrice.fields.finalPriceModel.tradeWithoutPromotion.skuMapOriginal[]
//         [{ specAttrs: '基础款手压抽水泵【op袋装】', price: '1.55', canBookCount: 250171 }]
//     mainPrice.fields.priceModel.currentPrices[]          阶梯价 [{beginAmount, price}]
//     finalPriceModel.tradeWithoutPromotion.offerBeginAmount 起批量
//
// 所以「约价」的解法是：**打开详情页读内嵌 JSON**，不必点开阶梯价弹窗。
// 页面里的规格名常带 HTML 实体（&gt; &lt; &amp;），直接展示会变成「白蓝&gt;450ml」
function decodeEntities(text) {
  return String(text || '')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

module.exports = {
  decodeEntities,
  platform: '1688',
  name: '1688 批发',
  itemUrl: (itemId) => `https://detail.1688.com/offer/${itemId}.html`,
  verificationMarkers: ['passport', 'login', '_____tmd_____', 'punish', '验证码'],

  detailScript: `
    (function(){
      try {
        var href = location.href || '';
        if (/passport|punish|_____tmd_____/.test(href)) {
          return JSON.stringify({ verification: true });
        }

        var d = (((window.context || {}).result || {}).data) || {};
        var mp = ((d.mainPrice || {}).fields) || {};
        var fpm = mp.finalPriceModel || {};
        var tpl = fpm.tradeWithoutPromotion || {};
        var skus = tpl.skuMapOriginal || [];
        var tiers = (mp.priceModel && mp.priceModel.currentPrices) || [];

        var num = function(v){ var n = parseFloat(v); return isFinite(n) ? n : null; };

        var skuList = skus.map(function(s){
          return {
            spec: decodeEntities(String(s.specAttrs || '')).trim(),
            price: num(s.price),
            promoPrice: num(s.discountPrice),
            stock: typeof s.canBookCount === 'number' ? s.canBookCount : null
          };
        }).filter(function(s){ return s.spec && s.price !== null; });

        var prices = skuList.map(function(s){ return s.price; });
        var product = d.product || {};
        var title = '';
        try {
          title = (d.productTitle && JSON.stringify(d.productTitle).match(/"title":"([^"]+)"/) || [])[1] || '';
        } catch (e) {}
        if (!title) title = (document.title || '').replace(/\\s*-\\s*阿里巴巴.*$/, '').trim();

        var shop = '';
        try {
          var sn = d.shopNavigation || {};
          shop = (sn.fields && sn.fields.companyName) || '';
        } catch (e) {}

        return JSON.stringify({
          ok: true,
          platform: '1688',
          offerId: (href.match(/offer\\/(\\d+)/) || [])[1] || '',
          title: title,
          shop: shop,
          // 诱导价：新人价 / 首件到手价，只能当参考
          attractionPrice: num(fpm.onHandPrice),
          attractionLabel: fpm.onHandPriceTypeText || '',
          // 真实价格
          skus: skuList,
          priceLow: prices.length ? Math.min.apply(null, prices) : null,
          priceHigh: prices.length ? Math.max.apply(null, prices) : null,
          tiers: tiers.map(function(t){ return { beginAmount: t.beginAmount, price: num(t.price) }; })
                        .filter(function(t){ return t.price !== null; }),
          moq: typeof tpl.offerBeginAmount === 'number' ? tpl.offerBeginAmount : null,
          stockTotal: skuList.reduce(function(n, s){ return n + (s.stock || 0); }, 0)
        });
      } catch (e) {
        return JSON.stringify({ ok: false, error: String(e) });
      }
    })()
  `,
};
