/** 纯 Node 自检：node source_rank.test.cjs（替换掉取图那一层，不依赖网络/Electron） */
const assert = require('assert');
const imageHash = require('./image_hash.cjs');
const sr = require('./source_rank.cjs');

let pass = 0;
const ok = async (name, fn) => {
  await fn();
  pass += 1;
  console.log('ok - ' + name);
};

const IMG_A = 'https://cbu01.alicdn.com/img/ibank/O1CN01aaa111.jpg';
const IMG_B = 'https://cbu01.alicdn.com/img/ibank/O1CN01bbb222.jpg';

/** 把「下载 + 解码」整层换掉：按 URL 给固定指纹，测的是「锚点有没有被贴指纹」 */
function stubHashes(map) {
  const original = imageHash.ensureHashes;
  imageHash.ensureHashes = async (list) => {
    const out = new Map();
    for (const it of list) {
      const key = String(it.image || it.url || '');
      out.set(key, { dhash: map[key] || null });
    }
    return out;
  };
  return () => {
    imageHash.ensureHashes = original;
  };
}

async function main() {
  await ok('锚点和候选都贴指纹 → 能算出图相似度（这条以前漏了锚点）', async () => {
    const restore = stubHashes({ [IMG_A]: 'aaaaaaaaaaaaaaaa', [IMG_B]: 'aaaaaaaaaaaaaaaa' });
    try {
      const r = await sr.rank(
        { platform: 'gwdang', itemId: 'a', title: '爱尚熊小奶龙玩偶公仔毛绒玩具', price: 59.9, image: IMG_A },
        [{ itemId: 'b', title: '小奶龙玩偶公仔毛绒玩具', price: 14, comparablePrice: 14, image: IMG_B, url: 'u' }],
        { hasher: async () => 'ignored' }
      );
      assert.strictEqual(r.all[0].imageSim, 1, 'imageSim 不该是 null（锚点必须也贴指纹）');
      assert.strictEqual(r.all[0].basis, 'image+title');
      assert.strictEqual(r.imageEvidence, true);
    } finally {
      restore();
    }
  });

  await ok('两张图不同 → 图相似度明显低，且不冒充同款', async () => {
    // 完全互补的指纹：汉明距离 64 → 相似度 0
    const restore = stubHashes({ [IMG_A]: 'ffffffffffffffff', [IMG_B]: '0000000000000000' });
    try {
      const r = await sr.rank(
        { platform: 'gwdang', itemId: 'a', title: '毛绒公仔抱枕', price: 30, image: IMG_A },
        [{ itemId: 'b', title: '毛绒公仔抱枕', price: 10, comparablePrice: 10, image: IMG_B, url: 'u' }],
        { hasher: async () => 'ignored' }
      );
      assert.strictEqual(r.all[0].imageSim, 0);
    } finally {
      restore();
    }
  });

  await ok('候选没有指纹时退化为纯标题判定，不报错', async () => {
    const restore = stubHashes({ [IMG_A]: 'aaaaaaaaaaaaaaaa' }); // 候选 B 没有指纹
    try {
      const r = await sr.rank(
        { platform: 'gwdang', itemId: 'a', title: '毛绒公仔抱枕', price: 30, image: IMG_A },
        [{ itemId: 'b', title: '毛绒公仔抱枕', price: 10, comparablePrice: 10, image: IMG_B, url: 'u' }],
        { hasher: async () => 'ignored' }
      );
      assert.strictEqual(r.all[0].imageSim, null);
      assert.strictEqual(r.all[0].basis, 'title-only');
      assert.strictEqual(r.imageEvidence, false);
      assert.strictEqual(r.tier, 'likely', '纯标题判定仍然要给结论');
    } finally {
      restore();
    }
  });

  await ok('withImages=false 时不取图，直接打分', async () => {
    const r = await sr.rank(
      { platform: 'gwdang', itemId: 'a', title: '毛绒公仔抱枕', price: 30, image: IMG_A },
      [{ itemId: 'b', title: '毛绒公仔抱枕', price: 10, comparablePrice: 10, image: IMG_B, url: 'u' }],
      { withImages: false }
    );
    assert.strictEqual(r.all[0].imageSim, null);
  });

  await ok('同一张图 + 件数冲突 → 仍然 reject（同图 ≠ 同 SKU）', async () => {
    const restore = stubHashes({ [IMG_A]: 'aaaaaaaaaaaaaaaa' });
    try {
      const r = await sr.rank(
        { platform: 'gwdang', itemId: 'a', title: '毛绒公仔抱枕*1个', price: 30, image: IMG_A },
        [{ itemId: 'b', title: '毛绒公仔抱枕*2个', price: 10, comparablePrice: 10, image: IMG_A, url: 'u' }],
        { hasher: async () => 'ignored' }
      );
      assert.strictEqual(r.counts.rejected, 1);
    } finally {
      restore();
    }
  });

  console.log(`\n${pass} 项通过`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
