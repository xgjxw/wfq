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
//
// 一件代发字段（2026-10-29 三个真实商品探测，见 docs/36 附录、dropship_fields.test.cjs）：
//   Root.fields.dataJson.offerSign.isConsignMarketOffer   是否支持代发
//   Root.fields.dataJson.offerModelSign.hasFreightTemplate 有没有运费模板
//   mainPrice.fields.finalPriceModel.tradeWithoutPromotion.skuMapOriginal[].price  代发结算价（=SKU 价）
//   shippingServices.fields.freightInfo.{freeDeliverFee,marketingFreePostage,
//     deliveryFee.name,subTemplateId,location,unitWeight,logisticsText,targetLocation}
//   shippingServices.fields.buyerProtectionModel[].serviceName   退货包运费 / 7天无理由
//   productPackInfo.fields.unitWeight（kg）、pieceWeightScale.pieceWeightScaleInfo[].{weight(g),length,width,height}
//
// 注意：**打包费在页面里没有**（只出现在结算页）；具体运费要选收货地才算得出。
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
      // 注入到页面里的脚本是**独立作用域**：模块里的 decodeEntities 在页面里不存在，
      // 引用它会直接 ReferenceError，被内层 catch 吞成 {ok:false} ——
      // 这就是「详情抓取从上线起一直失败、一直在用列表约价」的原因（2026-10-29 实测确认）。
      var decodeEntities = function(text){
        return String(text || '')
          .replace(/&gt;/g, '>')
          .replace(/&lt;/g, '<')
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&nbsp;/g, ' ');
      };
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

        // 无规格商品没有 skuMapOriginal（实测 893224605042 就是这样），
        // 退一步用 «阶梯价 / 一口价» 造一条等价条目，别当成「没价」
        if (!skuList.length) {
          var ranges = (tpl.offerPriceRanges || []).filter(function(r){ return num(r.price) != null; });
          if (ranges.length) {
            skuList = ranges.map(function(r){
              return {
                spec: (num(r.beginAmount) || 1) + ' 件起',
                price: num(r.price),
                promoPrice: num(r.discountPrice),
                stock: null,
                tierOnly: true
              };
            });
          } else if (num(tpl.offerPriceDisplay) != null) {
            skuList = [{ spec: '一口价', price: num(tpl.offerPriceDisplay), promoPrice: num(tpl.offerMinPrice), stock: null, tierOnly: true }];
          }
        }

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

        // ── 一件代发相关（字段地图见 docs/36 附录）──
        var offerSign = ((((d.Root || {}).fields || {}).dataJson || {}).offerSign) || {};
        var offerModelSign = ((((d.Root || {}).fields || {}).dataJson || {}).offerModelSign) || {};
        var ss = ((d.shippingServices || {}).fields) || {};
        var fi = ss.freightInfo || {};
        var pack = ((d.productPackInfo || {}).fields) || {};
        var packScale = (pack.pieceWeightScale || {}).pieceWeightScaleInfo || [];
        var protections = (ss.buyerProtectionModel || [])
          .map(function(p){ return String((p && p.serviceName) || '').trim(); })
          .filter(Boolean);

        // 包装尺寸优先取有值的第一个 SKU 档位（很多商品是全 0，就当没有）
        var dims = null;
        var weightGrams = null;
        var usables = packScale.filter(function(x){ return x && (Number(x.length) > 0 || Number(x.weight) > 0); });
        if (usables.length) {
          var w = usables[0];
          weightGrams = num(w.weight);
          if (num(w.length) > 0 && num(w.width) > 0 && num(w.height) > 0) {
            dims = { length: num(w.length), width: num(w.width), height: num(w.height), sku: w.sku1 || '' };
          }
        }
        if (weightGrams == null && num(pack.unitWeight) != null) weightGrams = num(pack.unitWeight) * 1000;

        var unitWeightKg = num(fi.unitWeight);
        if (!unitWeightKg && num(pack.unitWeight) > 0) unitWeightKg = num(pack.unitWeight);
        // 两个地方都可能给 0（实测 788355195087 的 freightInfo.unitWeight 就是 0），
        // 用 SKU 重量兜底，否则泡重永远算不出来
        if ((!unitWeightKg || unitWeightKg <= 0) && weightGrams > 0) unitWeightKg = weightGrams / 1000;

        var dropship = {
          supportsDropship: offerSign.isConsignMarketOffer === true || offerSign.isDistribution === true,
          isDistributionOffer: offerSign.isDistribution === true || offerSign.isTbDistributionOffer === true,
          hasFreightTemplate: offerModelSign.hasFreightTemplate === true,
          freePostage: fi.freeDeliverFee === true || fi.marketingFreePostage === true,
          freeEndAmount: num(fi.freeEndAmount),
          freightMode: (fi.deliveryFee && fi.deliveryFee.name) || '',
          freightTemplateId: fi.subTemplateId != null ? String(fi.subTemplateId) : null,
          freightHint: fi.targetLocation || '',
          shipFrom: fi.location || '',
          shipFromDivisionCode: fi.locationDivisionCode || '',
          logisticsText: fi.logisticsText || '',
          officialLogistics: fi.officialLogistics === true,
          unitWeightKg: unitWeightKg,
          weightGrams: weightGrams,
          dims: dims,
          dimsSkuCount: usables.length,
          protections: protections,
          hasReturnFreightCover: protections.some(function(p){ return p.indexOf('退货包运费') >= 0; })
        };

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
          stockTotal: skuList.reduce(function(n, s){ return n + (s.stock || 0); }, 0),
          dropship: dropship
        });
      } catch (e) {
        return JSON.stringify({ ok: false, error: String(e) });
      }
    })()
  `,
};
