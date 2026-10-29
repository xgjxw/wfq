import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRight, Copy, Download, RefreshCw } from 'lucide-react';
import { errorLine } from './errorText';
import { Badge, Btn, MenuButton, Notice, PageHeading } from './components';
import type { SourceChannel } from './domain';

/**
 * 一件代发测算 2.0（docs/32 §4 迭代 4）
 *
 * 三条界面约束（计划原话）：
 *   1. 一屏出结论，页面标题就是那个问题（「这件能不能做、卖多少钱保本」）
 *   2. 每个数字都能点开看依据；默认值没被确认过的用醒目颜色，点数字就地改
 *   3. 系统不替人拍板：结论只说「达标 / 勉强 / 不达标 / 还不能定价」
 */

type Source = 'page' | 'user' | 'default' | 'calc' | 'unknown' | 'na';

interface Figure {
  value: number | null;
  source: Source;
  formula: string | null;
  known: boolean;
}

interface CostResult {
  platform: string;
  mode: string;
  figures: Record<string, Figure>;
  verdict: 'ok' | 'tight' | 'bad' | 'unknown';
  verdictText: string;
  unknownFields: string[];
  unconfirmed: string[];
  notes: string[];
}

interface Carry {
  title?: string;
  platform?: string;
  source?: {
    price: number | null;
    shipping?: number | null;
    platform?: string;
    channel?: SourceChannel;
    mode?: 'dropship' | 'stock';
  };
  listPrice?: number | null;
  /** 全网最低零售价（竞品）：低于保本价就没空间 */
  marketLow?: { price: number | null; platform?: string | null } | null;
  /** 这组没有供货渠道：带过来的进货价其实是零售价，只能按自备货参考 */
  noSupplyChannel?: boolean;
  mode?: 'dropship' | 'stock';
  itemIds?: string[];
  /** 1688 货源 offerId：用来抓代发口径（代发价/包邮/重量尺寸） */
  dropshipOfferId?: string;
}

const SOURCE_LABEL: Record<Source, string> = {
  page: '页面原文',
  user: '你填写',
  default: '默认值',
  calc: '计算得出',
  unknown: '未知',
  na: '代发不承担',
};

const FIELD_LABEL: Record<string, string> = {
  dropshipShipping: '一件代发运费',
  stockShipping: '自备货运费',
  packaging: '包装成本',
  returnRate: '退货率',
  returnShipping: '退货运费',
  adCostPerUnit: '单件获客成本',
  targetContribution: '目标单件贡献',
  goodsPrice: '进货价',
  shipping: '运费',
  returnCost: '退货计提',
  landedCost: '到手成本',
  totalCost: '总成本',
  feeRate: '佣金率',
  feeAmount: '佣金',
  listPrice: '售价',
  contribution: '单件贡献',
  breakeven: '保本价',
  targetPrice: '目标价',
  maxAd: '最大可承受获客',
  returnShipping_: '',
};

const SELL_PLATFORMS = ['taobao', 'jd', 'pdd', 'douyin'];
const MANUAL_PRICE = ['pdd', 'douyin'];

const money = (v: number | null) => (v == null ? '—' : '¥' + v.toFixed(2));
const pct = (v: number | null) => (v == null ? '—' : (v * 100).toFixed(1) + '%');

export function CostingPage({ notify }: { notify: (msg: string) => void }) {
  const [carry, setCarry] = useState<Carry | null>(null);
  const [platform, setPlatform] = useState('taobao');
  // 一件代发 / 自备货：决定「包装、退货、退货运费」算不算你的成本
  const [mode, setMode] = useState<'dropship' | 'stock'>('dropship');
  const [goodsPrice, setGoodsPrice] = useState<string>('');
  const [shipPrice, setShipPrice] = useState<string>('');
  const [listPrice, setListPrice] = useState<string>('');
  // 进货渠道（docs/37 G0-3b）：只有 1688 是自动采集的，其它要么手填要么走供销
  const [channel, setChannel] = useState<SourceChannel>('1688');
  const [channelNote, setChannelNote] = useState('');
  // 自备货（尤其是拿零售平台当进货）必须填件数：单价 × 件数才是你要掏的钱
  const [stockQty, setStockQty] = useState<string>('');
  // 全网最低零售价（竞品），用来判断「还有没有空间」
  const [marketLow, setMarketLow] = useState<string>('');
  const [marketLowPlatform, setMarketLowPlatform] = useState<string>('');
  // 代发口径（docs/37 G1-7）：缓存 7 天，点「核对代发成本」才强制刷新
  const [dropship, setDropship] = useState<any>(null);
  const [dropshipBusy, setDropshipBusy] = useState(false);
  const [province, setProvince] = useState<string>('广东');
  const [result, setResult] = useState<CostResult | null>(null);
  const [assumptions, setAssumptions] = useState<any>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [busy, setBusy] = useState(false);

  // 从查价页带过来的上下文
  useEffect(() => {
    try {
      const raw = localStorage.getItem('wfq.cost.carry');
      if (!raw) return;
      localStorage.removeItem('wfq.cost.carry');
      const c = JSON.parse(raw) as Carry & { at?: number };
      if (!c || !c.at || Date.now() - c.at > 30 * 60 * 1000) return;
      setCarry(c);
      if (c.source?.price != null) setGoodsPrice(String(c.source.price));
      if (c.source?.shipping != null) setShipPrice(String(c.source.shipping));
      if (c.listPrice != null) setListPrice(String(c.listPrice));
      if (c.platform && SELL_PLATFORMS.includes(c.platform)) setPlatform(c.platform);
      if (c.source?.channel) setChannel(c.source.channel);
      if (c.source?.mode === 'stock') setMode('stock');
      if (c.marketLow?.price != null) {
        setMarketLow(String(c.marketLow.price));
        setMarketLowPlatform(String(c.marketLow.platform || ''));
      }
    } catch {
      /* 忽略 */
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        setAssumptions(await window.electronAPI?.cost?.assumptions?.());
      } catch {
        /* 忽略 */
      }
      try {
        const st = await window.electronAPI?.settings?.get?.();
        const p = st && st.cost && st.cost.defaultProvince;
        if (p) setProvince(String(p));
      } catch {
        /* 忽略 */
      }
    })();
  }, []);

  // 有 1688 offerId 就读一次缓存（不联网、不花配额）
  useEffect(() => {
    const offerId = carry?.dropshipOfferId;
    const api = window.electronAPI?.dropshipGet;
    if (!offerId || !api) return;
    void (async () => {
      try {
        const r = await api(offerId);
        if (r && r.ok) setDropship(r.record);
      } catch {
        /* 缓存读不到就算了 */
      }
    })();
  }, [carry?.dropshipOfferId]);

  const compute = useCallback(async () => {
    const api = window.electronAPI?.cost;
    if (!api) return;
    setBusy(true);
    try {
      const res = await api.compute(
        {
          price: goodsPrice === '' ? null : Number(goodsPrice),
          shipping: shipPrice === '' ? undefined : Number(shipPrice),
          dropshipOfferId: carry?.dropshipOfferId,
        },
        listPrice === '' ? null : Number(listPrice),
        platform,
        mode,
        marketLow === '' ? null : { price: Number(marketLow), platform: marketLowPlatform || null }
      );
      if (res?.ok) setResult((res.result as unknown) as CostResult);
      else if (res?.error) notify('测算失败：' + res.error);
    } finally {
      setBusy(false);
    }
  }, [goodsPrice, shipPrice, listPrice, platform, mode, marketLow, marketLowPlatform, carry?.dropshipOfferId, notify]);

  useEffect(() => {
    void compute();
  }, [compute]);

  const saveAssumption = useCallback(
    async (field: string, value: number) => {
      const api = window.electronAPI?.cost;
      if (!api) return;
      try {
        // 费率不是全局假设，是按平台的 feeRates；用户填了就算「已确认」
        const patch =
          field === '__feeRate'
            ? { feeRates: { [platform]: { rate: value / 100, verified: true, parts: [] } } }
            : { global: { [field]: value } };
        const next = await api.setAssumptions(patch);
        setAssumptions(next);
        setEditing(null);
        await compute();
        notify(field === '__feeRate' ? `已记住：${platform} 费率 = ${value}%` : `已记住：${FIELD_LABEL[field] || field} = ${value}`);
      } catch (e) {
        notify(errorLine(e));
      }
    },
    [compute, notify, platform]
  );

  const f = result?.figures || {};
  const verdictTone =
    result?.verdict === 'ok' ? 'green' : result?.verdict === 'tight' ? 'amber' : result?.verdict === 'bad' ? 'red' : 'neutral';

  const rows: Array<[string, Figure | undefined, string?]> = useMemo(
    () => [
      ['goodsPrice', f.goodsPrice, 'page'],
      ['shipping', f.shipping, 'dropshipShipping'],
      ['packaging', f.packaging, 'packaging'],
      ['returnCost', f.returnCost, 'returnRate'],
      ['adCost', f.adCost, 'adCostPerUnit'],
      ['landedCost', f.landedCost],
      ['totalCost', f.totalCost],
      ['feeRate', f.feeRate, 'feeRate'],
      ['listPrice', f.listPrice],
      ['contribution', f.contribution],
    ],
    [f]
  );

  const exportMarkdown = useCallback(() => {
    if (!result) return;
    const lines = [
      `# 测算 · ${carry?.title || '（未命名商品）'}`,
      '',
      `- 结论：**${result.verdictText}**`,
      `- 上架平台：${result.platform} · 模式：${result.mode === 'dropship' ? '一件代发' : '自备货'}`,
      '',
      '| 项目 | 数值 | 依据 | 说明 |',
      '|---|---|---|---|',
    ];
    for (const [key, fig] of rows) {
      if (!fig) continue;
      const label = FIELD_LABEL[key] || key;
      const value = key === 'feeRate' ? pct(fig.value) : money(fig.value);
      lines.push(`| ${label} | ${value} | ${SOURCE_LABEL[fig.source]}${fig.source === 'default' ? '（未确认）' : ''} | ${fig.formula || ''} |`);
    }
    lines.push('', '> 默认值没有确认过的项目已标注「未确认」，结论按现有数字计算，请自行核对。');
    const text = lines.join('\n');
    void navigator.clipboard?.writeText(text);
    notify('已复制 Markdown（带依据列）到剪贴板');
  }, [result, rows, carry, notify]);

  const exportCsv = useCallback(() => {
    if (!result) return;
    const lines = ['项目,数值,依据,公式'];
    for (const [key, fig] of rows) {
      if (!fig) continue;
      lines.push([FIELD_LABEL[key] || key, fig.value == null ? '' : fig.value, SOURCE_LABEL[fig.source], fig.formula || ''].join(','));
    }
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `测算-${(carry?.title || '商品').slice(0, 20)}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    notify('已导出 CSV（Excel 可直接打开）');
  }, [result, rows, carry, notify]);

  return (
    <div className="page">
      <PageHeading
        eyebrow="COSTING"
        title="这件代发能不能做、卖多少钱保本"
        description="货源和同款从查价页带过来；每个数字都能点开看依据，默认值没确认过的会标出来。系统不替你做结论。"
        action={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Btn tone="primary" loading={busy} onClick={() => void compute()}>
              <RefreshCw size={14} /> 重新测算
            </Btn>
            <MenuButton
              size="sm"
              label="更多"
              actions={[
                { key: 'md', label: '复制 Markdown', icon: <Copy size={13} />, hint: '带依据列', disabled: !result, onSelect: exportMarkdown },
                { key: 'csv', label: '导出 CSV', icon: <Download size={13} />, hint: 'Excel 可开', disabled: !result, onSelect: exportCsv },
              ]}
            />
          </div>
        }
      />

      {!carry && (
        <Notice>
          还没带货源过来。可以在<strong>查价页</strong>的组头点「去测算」，或直接在下面手填进货价。
        </Notice>
      )}

      {carry?.noSupplyChannel && (
        <Notice tone="warning">
          这组没有供货渠道（没有 1688 的货）。带过来的价格是<strong>零售价</strong>，只能按自备货参考：
          可以切到自备货自己填件数，或者手动录入直供 / 供销平台的进货价。
        </Notice>
      )}

      {/* 结论 */}
      <div
        className="card"
        style={{
          padding: '18px 20px', marginBottom: 14,
          background:
            result?.verdict === 'ok' ? 'linear-gradient(135deg,#f2fbf6,#fff)' : result?.verdict === 'bad' ? 'linear-gradient(135deg,#fff7f4,#fff)' : 'linear-gradient(135deg,#faf9ff,#fff)',
          border: '1px solid #e8e4ff',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Badge tone={verdictTone as string}>{result ? (result.verdict === 'ok' ? '达标' : result.verdict === 'tight' ? '勉强' : result.verdict === 'bad' ? '不达标' : '还不能定价') : '测算中…'}</Badge>
          <strong style={{ fontSize: 15 }}>{result?.verdictText || '正在读取假设值…'}</strong>
          {result?.figures?.feeRate && (result.figures.feeRate as any).verified === false && (
            <span
              title={(result.figures.feeRate as any).parts?.length
                ? `默认费率组成：${(result.figures.feeRate as any).parts.map((x: any) => `${x.name} ${x.rate == null ? '你填' : `${(x.rate * 100).toFixed(2)}%`}`).join(' + ')}`
                : '这个平台的费率没有一手来源'}
              style={{ marginLeft: 'auto', fontSize: 11.5, color: '#8a5a00', background: '#fff8e6', border: '1px solid #f2e0b0', borderRadius: 999, padding: '1px 9px' }}
            >
              费率未核实 · 填你实际被扣的比例
            </span>
          )}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginTop: 14 }}>
          {[
            ['保本价', f.breakeven, '#1b1b26'],
            ['目标价', f.targetPrice, '#4b3fd0'],
            ['最大可承受获客', f.maxAd, '#127a45'],
            ['单件贡献', f.contribution, (f.contribution?.value ?? 0) > 0 ? '#127a45' : '#a13a1c'],
          ].map(([label, fig, color]) => {
            const item = fig as Figure | undefined;
            return (
              <div key={label as string} style={{ background: '#fff', borderRadius: 12, padding: '10px 12px', border: '1px solid #f0f0f6' }}>
                <div style={{ fontSize: 11, color: '#8a8b9c' }}>{label as string}</div>
                <div style={{ fontSize: 19, fontWeight: 700, color: color as string, marginTop: 2 }}>{money(item?.value ?? null)}</div>
                <div style={{ fontSize: 10.5, color: '#b8b9c6', marginTop: 2 }}>{item ? SOURCE_LABEL[item.source] : '—'}</div>
              </div>
            );
          })}
        </div>

        {result?.unknownFields?.length ? (
          <div style={{ marginTop: 10, fontSize: 12.5, color: '#a13a1c', display: 'flex', gap: 6, alignItems: 'center' }}>
            <AlertTriangle size={13} /> 还缺：{result.unknownFields.join('、')} —— 在这些填好之前，上面三个价格都不成立
          </div>
        ) : null}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 340px) minmax(360px, 1fr)', gap: 14 }}>
        {/* 输入 */}
        <section className="card" style={{ padding: 16 }}>
          <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>输入</h3>

          <label style={{ display: 'block', fontSize: 12, color: '#6b6c80', marginBottom: 4 }}>经营方式</label>
          <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
            {([['dropship', '一件代发'], ['stock', '自备货']] as const).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setMode(k)}
                className={`button ${mode === k ? 'primary' : 'ghost'} small`}
                style={{ fontSize: 12 }}
                title={k === 'dropship' ? '供应商直发：包装、退货、退货运费都不算你的成本' : '自己囤货发货：包装和退货都要算进去'}
              >
                {label}
              </button>
            ))}
          </div>

          <label style={{ display: 'block', fontSize: 12, color: '#6b6c80', marginBottom: 4 }}>上架平台</label>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
            {SELL_PLATFORMS.map((p) => (
              <button
                key={p}
                onClick={() => setPlatform(p)}
                className={`button ${platform === p ? 'primary' : 'ghost'} small`}
                style={{ fontSize: 12 }}
              >
                {p === 'taobao' ? '淘宝' : p === 'jd' ? '京东' : p === 'pdd' ? '拼多多' : '抖音'}
                {MANUAL_PRICE.includes(p) ? '（手填价）' : ''}
              </button>
            ))}
          </div>

          {[
            ['进货价', goodsPrice, setGoodsPrice, '页面抓到的货源价', '例：18.6'],
            ['运费', shipPrice, setShipPrice, '留空 = 用假设值（一件代发默认 ¥0，可在下面明细里改并记住）', '留空即用假设值'],
            ['上架售价', listPrice, setListPrice, MANUAL_PRICE.includes(platform) ? '这个平台需要手动填价' : '留空 = 不测算贡献', '例：39.9'],
          ].map(([label, value, setter, hint, placeholder]) => (
            <div key={label as string} style={{ marginBottom: 10 }}>
              <label style={{ display: 'block', fontSize: 12, color: '#6b6c80', marginBottom: 4 }}>{label as string}</label>
              <input
                value={value as string}
                onChange={(e) => (setter as (v: string) => void)(e.target.value)}
                placeholder={placeholder as string}
                inputMode="decimal"
                style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: '1px solid #e4e4ec', fontSize: 13 }}
              />
              <div style={{ fontSize: 10.5, color: '#b8b9c6', marginTop: 3 }}>{hint as string}</div>
            </div>
          ))}
        </section>

        {/* 货源渠道（docs/37 G0-3b）：1688 自动采集，其它渠道要自己说清来源 */}
        <section className="card" style={{ padding: 16 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>货源渠道</h3>
          <p style={{ margin: '0 0 10px', fontSize: 11.5, color: '#8a8b9c' }}>
            只有 1688 能自动采集价格；其它渠道要么自己填，要么去平台上核对。零售平台的商品只能按自备货算。
          </p>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: '#6b6c80' }}>
              渠道
              <select
                value={channel}
                onChange={(e) => {
                  const next = e.target.value as SourceChannel;
                  setChannel(next);
                  // 选零售平台就自动切自备货（一件代发拿零售价当进价是红线）
                  if (next === 'retail') setMode('stock');
                }}
                style={{ padding: '4px 8px', borderRadius: 8, border: '1px solid #e6e7ee', fontSize: 12.5 }}
              >
                <option value="1688">1688（自动采集）</option>
                <option value="tmall-gongxiao">天猫供销</option>
                <option value="douyin-gongxiao">抖音供销</option>
                <option value="direct">直供（厂家/档口）</option>
                <option value="retail">零售平台（仅自备货）</option>
              </select>
            </label>

            {channel !== '1688' && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: '#6b6c80', flex: 1, minWidth: 240 }}>
                来源链接/备注
                <input
                  value={channelNote}
                  onChange={(e) => setChannelNote(e.target.value)}
                  placeholder="供货链接、拿货价怎么来的、找谁拿"
                  style={{ flex: 1, padding: '4px 8px', borderRadius: 8, border: '1px solid #e6e7ee', fontSize: 12.5 }}
                />
              </label>
            )}

            {mode === 'stock' && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: '#6b6c80' }}>
                件数
                <input
                  value={stockQty}
                  onChange={(e) => setStockQty(e.target.value.replace(/[^\d]/g, ''))}
                  placeholder={channel === 'retail' ? '必填' : '可选'}
                  inputMode="numeric"
                  style={{
                    width: 76, padding: '4px 8px', borderRadius: 8, fontSize: 12.5, textAlign: 'right',
                    border: `1px solid ${channel === 'retail' && !stockQty ? '#e0a03a' : '#e6e7ee'}`,
                    background: channel === 'retail' && !stockQty ? '#fffdf5' : '#fff',
                  }}
                />
                件
              </label>
            )}
          </div>

          {channel === 'retail' && (
            <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 10, background: '#fff8e6', border: '1px solid #f2e0b0', fontSize: 11.5, color: '#8a5a00', lineHeight: 1.9 }}>
              零售商品当进货来源，风险要自己认：价里含对方利润、可能限购或改价、部分类目要品牌授权、可能开不了发票。
              {!stockQty && <strong> 先把「件数」填上，否则算不出你要掏多少钱。</strong>}
            </div>
          )}

          {/* 代发口径：包邮、重量尺寸、采集时间；拿不准的就说拿不准 */}
          {channel === '1688' && (
            <div style={{ marginTop: 10, padding: '9px 11px', borderRadius: 10, background: '#fafaff', border: '1px solid #ececf3', fontSize: 11.5, color: '#6b6c80', lineHeight: 1.9 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 4 }}>
                <strong style={{ fontSize: 12, color: '#1b1b26' }}>1688 代发口径</strong>
                <button
                  className="btn xs ghost"
                  disabled={dropshipBusy || !carry?.dropshipOfferId}
                  title={carry?.dropshipOfferId ? '重新抓一次（花一次 1688 详情配额）' : '这组没有 1688 货源，没得核对'}
                  onClick={async () => {
                    const offerId = carry?.dropshipOfferId;
                    const refresh = window.electronAPI?.dropshipRefresh;
                    if (!offerId || !refresh) return;
                    setDropshipBusy(true);
                    try {
                      const r = await refresh(offerId);
                      if (r && r.ok) {
                        setDropship((r as unknown as { record: unknown }).record);
                        notify('已重新核对代发成本');
                        await compute();
                      } else {
                        notify(`核对失败：${(r && r.message) || '原因不明'}`);
                      }
                    } catch (e) {
                      notify(errorLine(e));
                    } finally {
                      setDropshipBusy(false);
                    }
                  }}
                >
                  {dropshipBusy ? '核对中…' : '核对代发成本'}
                </button>
                {dropship?.offerUrl && (
                  <button
                    className="btn xs ghost"
                    onClick={() => void window.electronAPI?.openUrl?.('1688', String(dropship.offerUrl))}
                    title="打开 1688 的代发视图（要先选收货地才看得到运费）"
                  >
                    打开 1688 代发页
                  </button>
                )}
                <span style={{ marginLeft: 'auto', color: '#a0a1ad' }}>
                  {dropship ? `采集于 ${String(dropship.fetchedAt || '').slice(0, 10)}` : carry?.dropshipOfferId ? '还没抓过这件的代发口径' : '没有 1688 货源'}
                </span>
              </div>

              {dropship?.dropship ? (
                (() => {
                  const d = dropship.dropship as Record<string, any>;
                  const dims = d.dims;
                  const vol = dims && dims.length && dims.width && dims.height
                    ? Number(((dims.length * dims.width * dims.height) / 8000).toFixed(2))
                    : null;
                  const chargeable = d.unitWeightKg != null || vol != null ? Math.max(Number(d.unitWeightKg) || 0, vol || 0) : null;
                  return (
                    <div>
                      <div>
                        代发价 {dropship.priceLow != null ? `¥${dropship.priceLow}` : '未知'}
                        {dropship.priceHigh != null && dropship.priceHigh !== dropship.priceLow ? `~¥${dropship.priceHigh}` : ''}
                        {' · '}起批 {dropship.moq ?? '未知'}
                        {' · '}支持代发 {d.supportsDropship ? '是' : '否/未标'}
                        {' · '}包邮 {d.freePostage ? '是' : '否'}
                      </div>
                      <div>
                        发货地 {d.shipFrom || '未知'} · 重量 {d.unitWeightKg != null ? `${d.unitWeightKg}kg` : '未知'}
                        {' · '}尺寸 {dims ? `${dims.length}×${dims.width}×${dims.height}cm` : '未填'}
                        {vol != null && (
                          <span style={{ color: vol > (Number(d.unitWeightKg) || 0) * 3 ? '#b3261e' : '#8a8b9c' }}>
                            {' '}· 体积重 {vol}kg（计费按 {chargeable}kg）
                          </span>
                        )}
                      </div>
                      <div>
                        运费：{d.freePostage
                          ? '包邮（已含在代发价里）'
                          : '1688 运费模板要按收货地算，页面给不出确定金额 —— 下面是估算，改用前自己核一眼'}
                      </div>
                      {(d.protections || []).length > 0 && <div>标签：{(d.protections as string[]).join(' · ')}</div>}
                    </div>
                  );
                })()
              ) : (
                <div>点「核对代发成本」会打开一次 1688 详情页，读代发价、包邮、重量尺寸（一次请求，缓存 7 天）。</div>
              )}
            </div>
          )}

          <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid #f6f6fa', display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <span style={{ fontSize: 12.5, color: '#6b6c80' }}>运费按</span>
            <select
              value={province}
              onChange={async (e) => {
                const next = e.target.value;
                setProvince(next);
                try {
                  await window.electronAPI?.settings?.update?.({ cost: { defaultProvince: next } });
                } catch {
                  /* 存不上也不影响本次估算 */
                }
                await compute();
              }}
              title="只影响运费估算：1688 的运费必须选收货地才算得出"
              style={{ padding: '4px 8px', borderRadius: 8, border: '1px solid #e6e7ee', fontSize: 12.5 }}
            >
              {['广东', '浙江', '江苏', '上海', '北京', '山东', '河南', '四川', '湖北', '福建', '辽宁', '新疆', '西藏', '内蒙古'].map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
            <span style={{ fontSize: 12.5, color: '#6b6c80' }}>估算</span>

            <span style={{ width: 1, height: 18, background: '#ececf3', margin: '0 4px' }} />

            <span style={{ fontSize: 12.5, color: '#6b6c80' }}>全网最低零售价（竞品）</span>
            <input
              value={marketLow}
              onChange={(e) => setMarketLow(e.target.value.replace(/[^\d.]/g, ''))}
              placeholder="比如 19.90"
              inputMode="decimal"
              style={{ width: 96, padding: '4px 8px', borderRadius: 8, border: '1px solid #e6e7ee', fontSize: 12.5, textAlign: 'right' }}
            />
            <input
              value={marketLowPlatform}
              onChange={(e) => setMarketLowPlatform(e.target.value)}
              placeholder="平台（可留空）"
              style={{ width: 110, padding: '4px 8px', borderRadius: 8, border: '1px solid #e6e7ee', fontSize: 12.5 }}
            />
            <span style={{ fontSize: 11.5, color: '#a0a1ad' }}>低于你的保本价时，结论会直接写「没有空间」</span>
          </div>
        </section>

        {/* 明细：每个数字带依据，默认值可就地改 */}
        <section className="card" style={{ padding: 16 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>成本明细</h3>
          <p style={{ margin: '0 0 10px', fontSize: 11.5, color: '#8a8b9c' }}>
            点琥珀色的数字可以直接改；改过的值会记住（按平台）。灰字是公式，不是拍的。
          </p>

          {rows.map(([key, fig]) => {
            if (!fig) return null;
            const label = FIELD_LABEL[key] || key;
            const isDefault = fig.source === 'default';
            const editable = ['shipping', 'packaging', 'adCost', 'returnCost', 'feeRate'].includes(key);
            const assumptionField =
              key === 'shipping' ? (result?.mode === 'dropship' ? 'dropshipShipping' : 'stockShipping') : key === 'packaging' ? 'packaging' : key === 'adCost' ? 'adCostPerUnit' : key === 'returnCost' ? 'returnRate' : key === 'feeRate' ? '__feeRate' : null;

            return (
              <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 0', borderTop: '1px solid #f6f6fa' }}>
                <span style={{ width: 110, fontSize: 12.5, color: '#6b6c80' }}>{label}</span>

                {editing === key && assumptionField ? (
                  <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <input
                      autoFocus
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveAssumption(assumptionField, Number(editValue));
                        if (e.key === 'Escape') setEditing(null);
                      }}
                      inputMode="decimal"
                      style={{ width: 90, padding: '3px 8px', borderRadius: 6, border: '1px solid #c9c2f7', fontSize: 12.5 }}
                    />
                    <button className="button primary small" style={{ fontSize: 11 }} onClick={() => void saveAssumption(assumptionField, Number(editValue))}>
                      保存
                    </button>
                  </span>
                ) : (
                  <button
                    onClick={() => {
                      if (fig.source === 'na') return;
                      if (!editable || !assumptionField) return;
                      setEditing(key);
                      // 费率存的是小数，编辑时用百分数，避免用户看到 0.012
                      setEditValue(key === 'feeRate' ? String(Number(((fig.value ?? 0) * 100).toFixed(2))) : String(fig.value ?? ''));
                    }}
                    title={editable ? '点击修改并记住' : SOURCE_LABEL[fig.source]}
                    style={{
                      background: 'none', border: 'none', padding: 0, cursor: editable ? 'pointer' : 'default',
                      fontSize: 14, fontWeight: 700,
                      color: isDefault ? '#8a5a00' : '#1b1b26',
                      textDecoration: editable ? 'underline dotted' : 'none',
                    }}
                  >
                    {fig.source === 'na' ? '不适用' : key === 'feeRate' ? pct(fig.value) : money(fig.value)}
                  </button>
                )}

                <span
                  style={{
                    fontSize: 10.5,
                    color: fig.source === 'default' ? '#8a5a00' : fig.source === 'na' ? '#b8b9c6' : '#a0a1ad',
                    background: fig.source === 'default' ? '#fff8e6' : fig.source === 'page' ? '#eefaf2' : '#f6f6fa',
                    border: '1px solid #f0f0f6',
                    borderRadius: 999,
                    padding: '0 6px',
                  }}
                >
                  {fig.source === 'na'
                    ? '代发不承担'
                    : key === 'feeRate' && (fig as any).verified === false
                      ? '照默认估算·未核实'
                      : SOURCE_LABEL[fig.source]}
                  {fig.source === 'default' && !(key === 'feeRate' && (fig as any).verified === false) ? '·未确认' : ''}
                </span>

                <span style={{ fontSize: 10.5, color: '#c0c1cc', flex: 1, minWidth: 0 }}>
                  {key === 'shipping' && fig.value === 0 && fig.source === 'default'
                    ? '一件代发默认 0（供应商直发）；要自己贴运费就点数字改'
                    : key === 'feeRate'
                      ? [...((fig as any).parts || []).map((x: any) => `${x.name} ${x.rate == null ? '你填' : `${(x.rate * 100).toFixed(2)}%`}`), fig.formula || ''].filter(Boolean).join(' + ')
                      : fig.formula || ''}
                </span>
              </div>
            );
          })}

          {!!(result?.unconfirmed || []).length && (
            <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 10, background: '#fff8e6', border: '1px solid #f2e0b0', fontSize: 11.5, color: '#8a5a00' }}>
              还有 {result!.unconfirmed.length} 项在用默认值：{result!.unconfirmed.map((k) => FIELD_LABEL[k] || k).join('、')} —— 点上面的数字改成你自己的数，结论才可信。
            </div>
          )}
        </section>
      </div>

      {!!(result?.notes || []).length && (
        <Notice tone="amber">
          {result!.notes.map((n) => (
            <div key={n}>· {n}</div>
          ))}
        </Notice>
      )}

      <div className="card" style={{ padding: '14px 16px', marginTop: 14, fontSize: 12, color: '#6b6c80', lineHeight: 1.9 }}>
        <strong style={{ fontSize: 12.5, color: '#1b1b26' }}>这页在算什么</strong>
        <div>1. <strong>到手成本</strong> = 进货价 + 运费 + 包装 + 退货计提（退货率 ×（进货价 + 运费 + 退货运费））</div>
        <div>2. <strong>总成本</strong> = 到手成本 + 单件获客成本（推广费摊到每单）</div>
        <div>3. <strong>保本价</strong> = 总成本 /（1 − 佣金率）—— 卖到这个价才不亏</div>
        <div>4. <strong>目标价</strong> =（总成本 + 目标贡献）/（1 − 佣金率）—— 卖到这个价才赚够你要的每单利润</div>
        <div>5. <strong>最大可承受获客</strong> = 售价 − 佣金 − 到手成本 —— 再多花一分广告费就亏</div>
        <div>6. <strong>单件贡献</strong> = 售价 − 佣金 − 总成本 —— 三个结论都看它：≥ 目标算达标，&gt;0 但不到算勉强，≤0 算不达标</div>
        <div style={{ marginTop: 6, color: '#a0a1ad' }}>
          注意：<strong>进货价 = 售价</strong> 时必然「不达标」，那不是公式错，是这单真的不赚（比如你拿零售价当进货价算）。
        </div>
      </div>

      <div style={{ fontSize: 11.5, color: '#a0a1ad', marginTop: 6 }}>
        口径说明：保本价 = 总成本 /（1 - 佣金率）；目标价 =（总成本 + 目标贡献）/（1 - 佣金率）；
        最大可承受获客 = 售价 - 佣金 - 到手成本。
        <ArrowRight size={11} style={{ verticalAlign: 'middle' }} /> 这里的「佣金率」是含支付通道费的估算，不是平台公布值。
      </div>

      <div style={{ fontSize: 11.5, color: '#8a8b9c', marginTop: 10, padding: '8px 10px', borderRadius: 10, background: '#f6f6fa', border: '1px solid #ececf3' }}>
        本工具只帮你找货源、算成本；上架、下单请在平台官方渠道完成。
      </div>
    </div>
  );
}
