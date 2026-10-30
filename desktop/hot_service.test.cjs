/** 纯 Node 自检：node hot_service.test.cjs（用临时数据目录，不碰真实数据） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-hot-'));
process.env.WFQ_DATA_DIR = tmp;

const service = require('./hot_service.cjs');

let pass = 0;
const ok = async (name, fn) => {
  await fn();
  pass += 1;
  console.log('ok - ' + name);
};

const raw = (over = {}) => ({
  id: 'A1',
  title: '毛绒公仔抱枕',
  price_text: '¥29.9',
  list_price_text: '',
  mall: '京喜自营官方店',
  url: 'u',
  image_url: 'i',
  text: '毛绒公仔抱枕 ¥29.9 20万评论',
  ...over,
});

async function main() {
  await ok('没有状态文件时报告是空的，不抛错', () => {
    const rep = service.report({});
    assert.strictEqual(rep.totals.items, 0);
    assert.deepStrictEqual(rep.hot, []);
  });

  await ok('round 默认抓 2 个公开平台，结果写进状态', async () => {
    const calls = [];
    const fakeFetch = async (platforms, keyword) => {
      calls.push(`${platforms[0]}|${keyword}`);
      return { results: [{ guard: 'passed', items: [raw({ id: `${platforms[0]}-1` })] }] };
    };
    const sum = await service.round({ keywords: ['毛绒公仔'] }, fakeFetch);
    assert.deepStrictEqual(calls, ['manmanbuy|毛绒公仔', 'gwdang|毛绒公仔']);
    assert.strictEqual(sum.requests, 2);
    assert.strictEqual(sum.newItems, 2, '两个平台各自的 id 不同 → 2 条');
    const rep = service.report({});
    assert.strictEqual(rep.totals.items, 2);
  });

  await ok('撞风控立刻停，不继续打完剩下的词', async () => {
    let n = 0;
    const fakeFetch = async () => {
      n += 1;
      return { results: [{ guard: 'verification', message: '要滑验证', items: [] }] };
    };
    const sum = await service.round({ keywords: ['甲', '乙', '丙'] }, fakeFetch);
    assert.strictEqual(n, 1, '第一次就撞验证，不该再发');
    assert.strictEqual(sum.stopped, 'verification');
  });

  await ok('只允许公开平台：传 1688 会被过滤掉', async () => {
    const calls = [];
    const fakeFetch = async (platforms) => {
      calls.push(platforms[0]);
      return { results: [{ guard: 'passed', items: [] }] };
    };
    await service.round({ keywords: ['毛绒公仔'], platforms: ['1688', 'manmanbuy'] }, fakeFetch);
    assert.deepStrictEqual(calls, ['manmanbuy']);
  });

  await ok('没给关键词时，用上一轮提炼的热词继续深挖', async () => {
    const calls = [];
    const fakeFetch = async (platforms, keyword) => {
      calls.push(keyword);
      return { results: [{ guard: 'passed', items: [] }] };
    };
    const sum = await service.round({ platforms: ['manmanbuy'] }, fakeFetch);
    assert.ok(sum.keywords.length >= 1, '应该自动挑了词');
    assert.ok(!sum.keywords.includes('undefined'));
  });

  await ok('一轮最多 6 个词（配额保护）', async () => {
    const sum = await service.round(
      { keywords: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], platforms: ['manmanbuy'] },
      async () => ({ results: [{ guard: 'passed', items: [] }] })
    );
    assert.strictEqual(sum.keywords.length, service.MAX_KEYWORDS_PER_ROUND);
  });

  await ok('fetchMany 抛错时返回 error 而不是崩', async () => {
    const sum = await service.round({ keywords: ['x'], platforms: ['manmanbuy'] }, async () => {
      throw new Error('客户端没开');
    });
    assert.strictEqual(sum.stopped, 'error');
    assert.ok(sum.error.includes('客户端没开'));
  });

  console.log(`\n${pass} 项通过`);
  // 只清 hot 目录：logger 的日志流是打开的，删掉 logs 会让 WriteStream 抛未捕获的 error
  fs.rmSync(path.join(tmp, 'hot'), { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
