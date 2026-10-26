import { expect, test } from '@playwright/test';

test('查询页四种模式各回答一个问题，明细保留真实来源与 CLI 命令', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });

  await page.goto('/#query');
  await expect(page.getByRole('heading', { name: '查询工作台' })).toBeVisible();
  // Modes, each stating its own question, so the page is not one mixed screen.
  await expect(page.locator('.mode-tab')).toHaveCount(5);
  await expect(page.locator('.mode-tab.active')).toContainText('跨平台比价');
  await expect(page.locator('.mode-tab.active')).toContainText('各平台的历史标价');
  await expect(page.locator('.topic-card').first()).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);

  await page.getByLabel('商品关键词').fill('保温杯');
  await page.getByRole('button', { name: '查询历史快照' }).click();
  const rows = page.locator('.product-table tbody tr');
  await expect(rows.first()).toBeVisible();

  // 公开聚合源的真实商城名必须保留，不得整体改标为京东
  const captions = await page.locator('.cell-caption').allInnerTexts();
  expect(captions.join(' ')).toContain('第三方公开来源');

  // CLI 命令必须被引号安全包裹且不自动执行
  await page.getByRole('button', { name: 'CLI 命令' }).click();
  const command = await page.locator('.command-preview').innerText();
  expect(command).toContain("Set-Location 'D:/望风起'");
  expect(command).toContain('python -m wangfengqi market compare');
  await page.keyboard.press('Escape');
  await expect(page.locator('.command-preview')).toBeHidden();

  // 详情抽屉必须明确同款未经确认，且不提供任何外链操作
  await page.locator('.product-title').first().click();
  await expect(page.getByRole('dialog')).toContainText('尚未人工确认');
  await expect(page.getByRole('dialog').locator('a[href^="http"]')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toContainText('不提供自动打开电商页面的操作');
  await page.keyboard.press('Escape');

  await page.screenshot({ path: 'screenshots/01-query.png', fullPage: true });
  expect(errors).toEqual([]);
});

test('试卖定价按文档口径计算，并拒绝缺失成本与不合格样本', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '试卖定价' }).click();
  await expect(page.locator('.section').filter({ hasText: '试卖定价' }).first()).toBeVisible();
  await expect(page.locator('.pricing-panel')).toBeVisible();

  // 示例机会卡里全是待核或不是同款，因此不得报出任何市场价带
  await expect(page.getByText(/没有可用价格证据/)).toBeVisible();

  // docs/04 §2 固定基准：卖 39.90、采购 13、履约 4、平台费 1.20、获客 8、售后 3、其他 2
  await page.getByLabel('预计售价').fill('39.90');
  await page.getByLabel('采购成本').fill('13.00');
  await page.getByLabel('发货与包装').fill('4.00');
  await page.getByLabel('平台费用方式').selectOption('fixed');
  await page.getByLabel('平台及支付费用').fill('1.20');
  await page.getByLabel('每单获客成本').fill('8.00');
  await page.getByLabel('售后准备方式').selectOption('fixed');
  await page.getByLabel('售后净损失准备').fill('3.00');
  await page.getByLabel('其他单笔变动成本').fill('2.00');
  await page.getByLabel('目标每单贡献').fill('5.00');

  const contribution = page.locator('.result-cell').filter({ hasText: '当前售价单笔贡献' });
  await expect(contribution).toContainText('¥8.70');
  await expect(page.locator('.result-cell').filter({ hasText: '最大可承受获客成本' })).toContainText('¥11.70');
  await expect(page.locator('.result-cell').filter({ hasText: '保本价 · 不含获客' })).toContainText('¥23.20');
  await expect(page.locator('.result-cell').filter({ hasText: '保本价 · 含获客' })).toContainText('¥31.20');

  // 缺一个成本必须报错，不能默默当成 0
  await page.getByLabel('其他单笔变动成本').fill('');
  await expect(page.locator('.pricing-panel .form-error')).toContainText('其他单笔变动成本');
  await expect(page.locator('.result-cell')).toHaveCount(0);
  await page.getByLabel('其他单笔变动成本').fill('2.00');

  // 手动参考价：单一报价可用，区间与优惠条件必须被拒
  await page.getByLabel('价格依据').selectOption('manual');
  await page.getByLabel(/手动参考价/).fill('30.00\n31.00\n32.00\n33.00\n34.00');
  await expect(page.locator('.band-strip')).toContainText('可用样本');
  await expect(page.locator('.excluded-list')).toHaveCount(0);
  await page.getByLabel(/手动参考价/).fill('30-40');
  await expect(page.locator('.pricing-panel').getByText('第 1 行不是单一正数报价', { exact: false })).toBeVisible();
  await expect(page.locator('.band-strip')).toHaveCount(0);

  await page.screenshot({ path: 'screenshots/06-pricing.png', fullPage: true });
  expect(errors).toEqual([]);
});

test('机会测算展示人工确认与详情图，并说明确认入口', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // A crafted run: a human confirmation, a human rejection and a detail image.
  await page.route('**/latest-run.json', route => route.fulfill({ json: {
    schema: 'wfq.ui.v1', kind: 'opportunity', id: 'opportunity-test', keyword: '保温杯',
    collected_at: '2026-10-16T12:00:00+08:00', headline: '测试卡', quoted: true,
    match_counts: { confirmed: 1, rejected: 1 }, legend: {}, disclaimer: '仅供人工对款',
    platforms: ['taobao'],
    cards: [{ label: '测试候选', source_offer: {
      title: '货源杯', price_raw: '¥6.5', price_value: '6.50', moq_text: '1~49个',
      detail: { images: ['https://example.invalid/detail-source.jpg'], price_raw: '¥6.50-7.20' },
    }, listing_sample: {
      role: 'confirmed_sample', can_list: true, platform: 'taobao', item_id: '1',
      title: '已确认同款', price_raw: '¥28.80', price_value: '28.80',
      note: '已确认同款中最低无条件价，可作铺货对照；仍须核对库存、运费与授权。',
    }, targets: [
      { platform: 'taobao', item_id: '1', title: '已确认同款', price_value: '28.80',
        price_raw: '¥28.80', price_status: 'ok', match: { status: 'confirmed' },
        human: { status: 'confirmed', reason: '人工核对规格一致' } },
      { platform: 'taobao', item_id: '2', title: '人工排除款', price_value: '19.90',
        price_status: 'ok', match: { status: 'rejected' },
        human: { status: 'rejected', reason: '件数不同' } },
    ] }],
  } }));
  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '机会测算' }).click();
  await expect(page.locator('.summary-table')).toBeVisible();
  await expect(page.locator('.summary-table')).toContainText('货源杯');
  await expect(page.locator('.summary-table')).toContainText('已确认同款');
  await expect(page.locator('.sample-banner')).toContainText('可作铺货对照');
  await expect(page.locator('.target-list')).toBeVisible();
  await expect(page.locator('.target-row.is-sample')).toContainText('本次推荐样品');

  // Each listing is a readable row: plain status, price, and the actual reason.
  const confirmed = page.locator('.target-row.status-confirmed');
  await expect(confirmed).toContainText('人工已确认同款');
  await expect(confirmed).toContainText('人工确认');
  await expect(confirmed).toContainText('人工核对规格一致');
  const rejected = page.locator('.target-row.status-rejected');
  await expect(rejected).toContainText('不是同款');
  await expect(rejected).toContainText('人工排除');
  await expect(rejected).toContainText('件数不同');

  // The source picture uses the detail image, and the verdict is stated in plain words.
  await expect(page.locator('.source-detail .product-art img')).toHaveAttribute('src', /detail-source/);
  await expect(page.locator('.fact-grid')).toContainText('起批量');
  await expect(page.locator('.verdict')).toContainText('下一步');

  // The page tells the user where confirmation happens, and still offers no button.
  await expect(page.locator('.glossary')).toContainText('人工已确认同款', { timeout: 5000 });
  await expect(page.locator('.verdict button')).toHaveCount(0);
  await expect(page.getByText('python -m wangfengqi match set').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('机会测算可选择历史运行，并标清数据性质与变化检查', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const run = (id: string, kind: string, keyword: string) => ({
    schema: 'wfq.ui.v1', kind: 'dataset', id, keyword, collected_at: '2026-10-16T12:00:00+08:00',
    headline: `${keyword} 结论`, quoted: false, match_counts: {}, legend: {},
    disclaimer: '仅供人工对款', data_kind: kind, platforms: ['taobao'],
    cards: [{ label: keyword, source_offer: { title: '货源', price_raw: '¥6.5' }, targets: [] }],
  });
  await page.route('**/latest-run.json', route => route.fulfill({ json: run('run-newest', 'scraped', '最新一次') }));
  await page.route('**/runs/index.json', route => route.fulfill({ json: [
    { id: 'run-newest', file: 'run-newest.json', keyword: '最新一次', collected_at: '2026-10-16T12:00:00+08:00', data_kind: 'scraped' },
    { id: 'run-synth', file: 'run-synth.json', keyword: '模拟数据集', collected_at: '2026-10-15T12:00:00+08:00', data_kind: 'synthetic' },
  ] }));
  await page.route('**/runs/run-synth.json', route => route.fulfill({ json: run('run-synth', 'synthetic', '模拟数据集') }));
  await page.route('**/changes.json', route => route.fulfill({ json: {
    schema: 'wfq.changes.v1', source_command: 'watch once',
    collected_at: '2026-10-16T18:00:00+08:00', dates: ['2026-10-14', '2026-10-16'],
    thresholds: { purchase_change_pct: 10, max_age_days: 3 },
    items: [{ kind: 'purchase_change', platform: '1688', item_id: '976286921247',
      message: '货源价上涨 30.0%：10.00 → 13.00',
      values: { before: '10.00', after: '13.00', change_pct: 30 },
      suggestion: '重新核对 SKU、起批量和运费后，再重算贡献。' }],
    suppressed: 2, note: '只比较相邻两次采样，不是持续监控。', disclaimer: '不等于市场涨跌。',
  } }));

  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '机会测算' }).click();
  await expect(page.locator('.run-bar')).toBeVisible();

  // The newest run is selected by default and labelled as captured data.
  await expect(page.locator('.run-bar')).toContainText('页面抓取');
  await expect(page.locator('.run-bar select')).toHaveValue('run-newest');

  // Switching to the synthetic run loads that file and warns loudly.
  await page.locator('.run-bar select').selectOption('run-synth');
  await expect(page.locator('.verdict')).toContainText('这是模拟数据');
  await expect(page.locator('.run-bar')).toContainText('模拟数据');

  // The pricing tab must carry the same warning, or a synthetic band could be used for real pricing.
  await page.locator('.mode-tab', { hasText: '试卖定价' }).click();
  await expect(page.locator('.pricing-panel')).toContainText('当前机会卡是模拟数据');
  await page.locator('.mode-tab', { hasText: '机会测算' }).click();

  // The change check shows the reason, the values and the suggested next step.
  await expect(page.locator('.changes-panel')).toContainText('1 项触发');
  await expect(page.locator('.change-item.purchase_change')).toContainText('货源价上涨 30.0%');
  await expect(page.locator('.change-item.purchase_change')).toContainText('before=10.00');
  await expect(page.locator('.change-item.purchase_change')).toContainText('重新核对 SKU');
  await expect(page.locator('.change-meta')).toContainText('已去重 2 项');

  await page.screenshot({ path: 'screenshots/07-runs-changes.png', fullPage: true });
  expect(errors).toEqual([]);
});

test('只有一次采样时不输出趋势结论', async ({ page }) => {
  await page.route('**/changes.json', route => route.fulfill({ json: {
    schema: 'wfq.changes.v1', source_command: 'watch once', collected_at: '2026-10-16T18:00:00+08:00',
    dates: ['2026-10-16'], thresholds: { max_age_days: 3 }, items: [], suppressed: 0,
    note: '只有一次采样（2026-10-16），不能判断变化；这里只检查数据是否过期。',
    disclaimer: '不等于市场涨跌。',
  } }));
  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '机会测算' }).click();
  await expect(page.locator('.changes-panel')).toContainText('无触发项');
  await expect(page.locator('.changes-panel')).toContainText('只有一次采样，不能判断涨跌');
  await expect(page.locator('.change-item')).toHaveCount(0);
});

test('多货源运行时默认选样本最多的那张，并可切换', async ({ page }) => {
  const card = (label: string, samples: number, verdict: string) => ({
    label, verdict, conclusion: `${label} 结论`, scenarios: [],
    price_band: { samples, sufficient: samples >= 5 },
    source_offer: label === '货源乙'
      ? { title: label, price_raw: '¥9.80-12.00', price_value: '9.80', price_high: '12.00' }
      : { title: label, price_raw: `¥${samples}.00` },
    targets: [{ platform: 'taobao', item_id: `${label}-1`, title: `${label} 对照`, match: { status: 'pending' } }],
  });
  await page.route('**/latest-run.json', route => route.fulfill({ json: {
    schema: 'wfq.ui.v1', kind: 'dataset', id: 'run-many', keyword: '多货源',
    collected_at: '2026-10-16T12:00:00+08:00', headline: '多货源结论', quoted: false,
    match_counts: { pending: 3 }, legend: {}, disclaimer: '仅供人工对款',
    data_kind: 'real', platforms: ['taobao'],
    cards: [card('货源甲', 0, '待补数据'), card('货源乙', 6, '待验样'), card('货源丙', 2, '待补数据')],
  } }));
  await page.route('**/runs/index.json', route => route.fulfill({ json: [] }));
  await page.route('**/changes.json', route => route.fulfill({ status: 404, body: 'missing' }));
  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '机会测算' }).click();

  // Only one card is shown at a time, and the default is the most evidenced one.
  await expect(page.locator('.source-rail')).toContainText('这一批有 3 个货源');
  // Sources are grouped by conclusion, so the usable ones are listed first.
  await expect(page.locator('.rail-group-name').filter({ hasText: '可以拿样核对' })).toContainText('1');
  await expect(page.locator('.rail-group-name').filter({ hasText: '还不能定价' })).toContainText('2');
  await expect(page.locator('.target-row')).toHaveCount(1);
  await expect(page.locator('.source-item.active')).toContainText('货源乙');

  await page.locator('.source-item', { hasText: '货源丙' }).click();
  await expect(page.locator('.source-item.active')).toContainText('货源丙');

  // A range price is shown as a range and labelled, never collapsed into one number.
  await page.locator('.source-item', { hasText: '货源乙' }).click();
  await expect(page.locator('.source-item.active')).toContainText('¥9.80 – ¥12.00');
  await expect(page.locator('.fact-grid')).toContainText('¥9.80 – ¥12.00');
  await expect(page.locator('.fact-note')).toContainText('区间价，未落到具体规格');

  // A missing change file must not hide the opportunity cards.
  await expect(page.locator('.changes-panel')).toContainText('还没有变化文件');
});

test('商家店铺可录入并持久化，且拒绝危险链接', async ({ page }) => {
  await page.goto('/#shops');
  await expect(page.getByRole('heading', { name: '商家店铺' })).toBeVisible();
  await page.getByRole('button', { name: '录入店铺' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/店铺名称/).fill('自动化测试店铺');
  await dialog.getByLabel(/店铺链接/).fill('javascript:alert(1)');
  await dialog.getByRole('button', { name: /保存店铺/ }).click();
  await expect(dialog.getByRole('alert')).toContainText('https://');

  await dialog.getByLabel(/店铺链接/).fill('');
  await dialog.getByRole('button', { name: /保存店铺/ }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('table')).toContainText('自动化测试店铺');

  await page.reload();
  await expect(page.locator('table')).toContainText('自动化测试店铺');

  // 演示数据必须与真实录入隔离
  await page.getByRole('button', { name: '预览示例' }).click();
  await expect(page.getByText('演示数据')).toBeVisible();
  await expect(page.locator('table')).not.toContainText('自动化测试店铺');
  await page.screenshot({ path: 'screenshots/02-shops.png', fullPage: true });
});

test('收益流水按分计算利润，只有已结算计入', async ({ page }) => {
  await page.goto('/#ledger');
  await expect(page.getByRole('heading', { name: '收益流水' })).toBeVisible();
  await page.getByRole('button', { name: '记一笔流水' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/商品名称/).fill('测试商品');
  await dialog.getByLabel('销售收入').fill('100.00');
  // 非法金额（多于两位小数）必须被拦下，不得静默取整
  await dialog.getByLabel('采购成本').fill('60.555');
  await dialog.getByLabel('运费 / 包装').fill('5.00');
  await dialog.getByLabel('平台费用').fill('6.00');
  await dialog.getByRole('button', { name: /保存流水/ }).click();
  await expect(dialog.getByRole('alert')).toContainText('两位小数');

  await dialog.getByLabel('采购成本').fill('60.00');
  // 待结算不得计入收益
  await expect(dialog.locator('.profit-preview strong')).toHaveText('¥29.00');
  await dialog.getByRole('button', { name: /保存流水/ }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.metric').filter({ hasText: '已结算净利润' })).toContainText('¥0.00');
  await expect(page.locator('table')).toContainText('¥29.00');

  // 金额不得被当成公式改写
  expect(await page.locator('.ledger-table tbody tr').first().innerText()).toContain('测试商品');
  await page.screenshot({ path: 'screenshots/03-ledger.png', fullPage: true });
});

test('热点页明确标注演示数据，并可跳转查价', async ({ page }) => {
  await page.goto('/#hot');
  await expect(page.getByRole('heading', { name: '商品热点' })).toBeVisible();
  await expect(page.getByText('当前为演示榜单，不是最近真实热销排名。')).toBeVisible();
  await expect(page.locator('.hot-hero')).toContainText('DEMO');

  await page.locator('.hot-row-actions .button').first().click();
  await expect(page.getByRole('heading', { name: '查询工作台' })).toBeVisible();
  await expect(page.getByLabel('商品关键词')).toHaveValue('保温杯');
  await page.screenshot({ path: 'screenshots/04-hot.png', fullPage: true });
});

const BACKUP = {
  version: 1,
  exportedAt: '2026-10-16T10:00:00.000Z',
  shops: [{ id: 'imp-1', name: '备份店铺', platform: '1688', role: 'source', category: '家居收纳', owner: '采购', url: '', note: '', active: true }],
  entries: [{ id: 'imp-e1', date: '2026-10-15', product: '备份商品', shopId: 'imp-1', quantity: 2, sales: '200.00', purchase: '120.00', shipping: '10.00', fees: '12.00', ads: '0.00', refund: '0.00', other: '0.00', status: 'settled', note: '' }],
  watches: ['1688:999'],
};

async function openImport(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: '查看使用说明' }).click();
  await page.getByRole('button', { name: '从备份恢复' }).click();
  await expect(page.getByRole('dialog', { name: '从备份恢复' })).toBeVisible();
}
function fileInput(page: import('@playwright/test').Page) {
  return page.locator('input[type="file"]');
}

for (const [name, content, expected] of [
  ['损坏的 JSON', '{not json', '不是合法的 JSON'],
  ['版本不支持', JSON.stringify({ ...BACKUP, version: 99 }), '版本不受支持'],
  ['金额是浮点数', JSON.stringify({ ...BACKUP, entries: [{ ...BACKUP.entries[0], sales: 200 }] }), '整体拒绝'],
  ['重复 ID', JSON.stringify({ ...BACKUP, shops: [BACKUP.shops[0], BACKUP.shops[0]] }), '重复'],
  ['空数组字段', JSON.stringify({ version: 1, exportedAt: 'x', shops: [], entries: [], watches: [] }), null],
] as const) {
  test(`导入拒绝${name}`, async ({ page }) => {
    await page.goto('/#query');
    await openImport(page);
    await fileInput(page).setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(content) });
    if (expected) {
      await expect(page.locator('.form-error')).toContainText(expected);
      await expect(page.getByText('合并 · 推荐')).toHaveCount(0);
    } else {
      // A well-formed but empty backup is accepted and reported as no-ops.
      await expect(page.locator('.merge-preview')).toContainText('无');
    }
  });
}

test('导入合并写入数据且不丢现有记录', async ({ page }) => {
  await page.goto('/#shops');
  await page.getByRole('button', { name: '录入店铺' }).click();
  await page.getByRole('dialog').getByLabel(/店铺名称/).fill('原有店铺');
  await page.getByRole('dialog').getByRole('button', { name: /保存店铺/ }).click();
  await expect(page.locator('table')).toContainText('原有店铺');

  await openImport(page);
  await fileInput(page).setInputFiles({
    name: 'backup.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(BACKUP)),
  });
  await expect(page.locator('.merge-preview')).toContainText('新增 1');
  await page.getByRole('button', { name: /确认合并/ }).click();
  await expect(page.locator('.toast')).toContainText('合并完成');

  await page.goto('/#shops');
  await expect(page.locator('table')).toContainText('原有店铺');
  await expect(page.locator('table')).toContainText('备份店铺');
  // 备份里的已结算流水必须真的进入收益统计
  await page.goto('/#ledger');
  await expect(page.locator('.metric').filter({ hasText: '已结算净利润' })).toContainText('¥58.00');
  await expect(page.locator('table')).toContainText('备份商品');
  await page.screenshot({ path: 'screenshots/05-import.png', fullPage: true });

  // 覆盖模式必须真实替换
  await openImport(page);
  await fileInput(page).setInputFiles({
    name: 'backup.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(BACKUP)),
  });
  await page.getByRole('radio', { name: /覆盖/ }).click();
  await expect(page.getByRole('dialog')).toContainText('不可撤销');
  await page.getByRole('button', { name: '确认覆盖' }).click();
  await page.goto('/#shops');
  await expect(page.locator('table')).toContainText('备份店铺');
  await expect(page.locator('table')).not.toContainText('原有店铺');
});

test('导出备份可被重新导入 (R12)', async ({ page }) => {
  await page.goto('/#query');
  await page.getByRole('button', { name: '查看使用说明' }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /导出.*备份/ }).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const exported = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  expect(exported.version).toBe(2);
  expect(exported).toHaveProperty('shops');
  expect(exported).toHaveProperty('entries');
  expect(exported).toHaveProperty('watches');
  expect(exported).toHaveProperty('packPicks');
  expect(exported).toHaveProperty('packMarks');
  expect(download.suggestedFilename()).toMatch(/^望风起-.*备份-\d{4}-\d{2}-\d{2}\.json$/);

  await page.getByRole('button', { name: '从备份恢复' }).click();
  await fileInput(page).setInputFiles({
    name: 'roundtrip.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(exported)),
  });
  await expect(page.locator('.merge-preview')).toBeVisible();
});

test('货源勾选面板持久化、图片链接与对照弹窗 (R1 R2 R3)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/pack-board.json', route => route.fulfill({ json: {
    schema: 'wfq.pack.v1', pack: 'test-pack', keywords: ['测试词1', '测试词2'],
    source: [{
      platform: '1688', item_id: 's_01', title: '测试货源公仔',
      price_value: '12.00', price_raw: '¥12.00',
      url: 'https://detail.1688.com/offer/s_01.html',
      image_url: 'https://img.example.test/s01.jpg',
      observed_at: '2026-10-20T10:00:00+08:00',
    }],
    retail: [{
      platform: 'manmanbuy', item_id: 'r_01', title: '测试零售公仔',
      price_value: '29.90', price_raw: '¥29.90',
      url: 'https://item.example.test/r01',
      image_url: 'https://img.example.test/r01.jpg',
      mall: '京东商城', observed_at: '2026-10-20T10:30:00+08:00',
    }],
    picked: [],
  } }));

  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '货源勾选' }).click();
  await expect(page.locator('.pack-grid')).toBeVisible();
  await expect(page.locator('.pack-card')).toHaveCount(1);
  await expect(page.locator('.pack-card .pack-date')).toContainText('2026-10-20');

  // 1. 勾选卡片
  await page.locator('.pack-card').first().click();
  await expect(page.locator('.pack-card.picked')).toHaveCount(1);
  await expect(page.locator('.button.primary', { hasText: '对照零售板' })).toBeEnabled();

  // 2. 刷新后勾选依然保留 (R3)
  await page.reload();
  await page.locator('.mode-tab', { hasText: '货源勾选' }).click();
  await expect(page.locator('.pack-card.picked')).toHaveCount(1);

  // 3. 打开对照弹窗并验证 R1（链接与日期）和 R2（格式化价格与粗算差）
  await page.locator('.button.primary', { hasText: '对照零售板' }).click();
  const modal = page.locator('.modal.pack-modal');
  await expect(modal).toBeVisible();
  await expect(modal.locator('.pack-compare-head a.pack-art-wrap')).toHaveAttribute('href', 'https://detail.1688.com/offer/s_01.html');
  await expect(modal.locator('.pack-compare-head a.pack-art-wrap')).toHaveAttribute('target', '_blank');
  await expect(modal.locator('.pack-compare-head .pack-date')).toContainText('2026-10-20');

  // 零售卡片检查
  const retailCard = modal.locator('.pack-retail-card').first();
  await expect(retailCard.locator('a.pack-art-wrap')).toHaveAttribute('href', 'https://item.example.test/r01');
  await expect(retailCard).toContainText('粗算差');
  await expect(retailCard).toContainText('京东商城');
  await expect(retailCard.locator('.pack-date')).toContainText('2026-10-20');

  expect(errors).toEqual([]);
});

test('批次采集执行控制台与分析包导出 (R16 R14)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  // 1. Mock pack-board and serve-session
  await page.route('**/pack-board.json', route => route.fulfill({ json: {
    schema: 'wfq.pack.v1', pack: 'test-ai-pack', keywords: ['测试词1', '测试词2', '测试词3', '测试词4'],
    source: [{ platform: '1688', item_id: 's_01', title: '测试货源', price_value: '10.00' }],
    retail: [{ platform: 'manmanbuy', item_id: 'r_01', title: '测试零售', price_value: '25.00', mall: '天猫' }],
    picked: [{ platform: '1688', item_id: 's_01' }],
  } }));

  await page.route('**/serve-session.json', route => route.fulfill({ json: {
    port: 19826, token: 'mock-token', started_at: '2026-10-21T10:00:00Z', origin: 'http://127.0.0.1:19826',
  } }));

  let jobCancelled = false;
  await page.route('**/api/pack/search', route => route.fulfill({
    status: 202,
    json: {
      ok: true,
      job: {
        id: 'job-mock-123',
        description: '词包 test-ai-pack · retail · 组 1–4',
        status: 'running',
        total: 4,
        done: 1,
        current_keyword: '测试词1',
        log_tail: ['>>> [1/4] 测试词1', 'OK [manmanbuy/search] items=8/36'],
      },
    },
  }));

  await page.route('**/api/jobs/job-mock-123/cancel', route => {
    jobCancelled = true;
    return route.fulfill({ status: 200, json: { ok: true, job: { id: 'job-mock-123', status: 'stopped' } } });
  });

  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '货源勾选' }).click();

  // 验证服务在线状态
  await expect(page.locator('.pack-server-status')).toContainText('本地执行服务在线');

  // 验证导出 AI 分析包
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出 AI 分析包' }).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const bundle = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  expect(bundle.schema).toBe('wfq.analysis.v1');
  expect(bundle.pack_id).toBe('test-ai-pack');
  expect(bundle.top_coarse_gaps.length).toBeGreaterThanOrEqual(1);
  // 安全断言：绝不含 token 或内部凭据
  expect(JSON.stringify(bundle).toLowerCase()).not.toContain('mock-token');

  // 执行任务
  await page.getByRole('button', { name: '立即执行' }).click();
  await expect(page.locator('.pack-job-progress')).toBeVisible();
  await expect(page.locator('.job-status-badge')).toContainText('RUNNING');
  await expect(page.locator('.job-kw')).toContainText('测试词1');

  // 中断任务
  await page.getByRole('button', { name: '中断执行' }).click();
  expect(jobCancelled).toBe(true);

  expect(errors).toEqual([]);
});

test('弹窗内标记同款与排除并导出 matches.csv (R7)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.route('**/pack-board.json', route => route.fulfill({ json: {
    schema: 'wfq.pack.v1', pack: 'test-pack-r7', keywords: ['测试词1', '测试词2'],
    source: [{ platform: '1688', item_id: 's_01', title: '测试货源公仔', price_value: '10.00' }],
    retail: [{ platform: 'taobao', item_id: 't_01', title: '测试零售公仔', price_value: '35.00', mall: '淘宝' }],
    picked: [{ platform: '1688', item_id: 's_01' }],
    matches: {},
  } }));

  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '货源勾选' }).click();
  await page.locator('.button.primary', { hasText: '对照零售板' }).click();

  const modal = page.locator('.modal.pack-modal');
  await expect(modal).toBeVisible();

  const retailCard = modal.locator('.pack-retail-card').first();
  await expect(retailCard).toContainText('粗算差 ¥25.00');

  // 1. 点击「排除」按钮
  await retailCard.getByRole('button', { name: '排除' }).click();
  await expect(retailCard).toHaveClass(/is-rejected/);
  await expect(retailCard).toContainText('已排除（差价 ¥25.00 不计入）');

  // 2. 导出 matches.csv 并验证格式
  const [downloadCsv] = await Promise.all([
    page.waitForEvent('download'),
    modal.getByRole('button', { name: /导出 matches\.csv/ }).click(),
  ]);
  const stream = await downloadCsv.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const csvText = Buffer.concat(chunks).toString('utf-8');
  expect(csvText).toContain('source_platform');
  expect(csvText).toContain('target_platform');
  expect(csvText).toContain('"s_01"');
  expect(csvText).toContain('"t_01"');
  expect(csvText).toContain('"rejected"');

  // 3. 再次点击排除 -> 取消排除，差价恢复
  await retailCard.getByRole('button', { name: /排除/ }).click();
  await expect(retailCard).not.toHaveClass(/is-rejected/);
  await expect(retailCard).toContainText('粗算差 ¥25.00');

  // 4. 点击「同款」
  await retailCard.getByRole('button', { name: '同款' }).click();
  await expect(retailCard).toHaveClass(/is-confirmed/);
  await expect(retailCard.getByRole('button', { name: /同款/ })).toHaveClass(/active/);

  expect(errors).toEqual([]);
});

test('移动端 375px 视口下完成货源勾选与对照弹窗 (R11)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.route('**/pack-board.json', route => route.fulfill({ json: {
    schema: 'wfq.pack.v1', pack: 'mobile-pack', keywords: ['手机词1'],
    source: [{ platform: '1688', item_id: 'm_s1', title: '移动端货源公仔', price_value: '15.00' }],
    retail: [{ platform: 'manmanbuy', item_id: 'm_r1', title: '移动端零售公仔', price_value: '38.00', mall: '天猫' }],
    picked: [],
    matches: {},
  } }));

  await page.goto('/#query');
  await page.locator('.mode-tab', { hasText: '货源勾选' }).click();
  await expect(page.locator('.pack-card')).toHaveCount(1);

  // 手机视口下勾选
  await page.locator('.pack-card').first().click();
  await expect(page.locator('.pack-card.picked')).toHaveCount(1);

  // 打开对照弹窗并确认全屏可滚动
  await page.locator('.button.primary', { hasText: '对照零售板' }).click();
  const modal = page.locator('.modal.pack-modal');
  await expect(modal).toBeVisible();
  await expect(modal.locator('.pack-retail-card')).toBeVisible();
  await expect(modal.locator('.pack-gap')).toContainText('粗算差 ¥23.00');

  // 关闭弹窗
  await modal.getByRole('button', { name: '关闭弹窗' }).click();
  await expect(modal).toBeHidden();

  expect(errors).toEqual([]);
});



