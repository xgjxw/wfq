/**
 * 报错文案统一层（docs/32 §4 迭代 6 第 3 条）
 *
 * 目标：用户永远不该看到 `Error invoking remote method 'searchPlatforms': Error: 需要验证`。
 * 每条报错都要说清三件事：**发生了什么 / 为什么 / 下一步点哪里**。
 *
 * 做法：剥掉 Electron 的包装 → 按已知模式归类 → 给出「原因 + 一个动作」。
 * 归类不上就保留原文，但提供「复制详情」，方便反馈问题。
 */

export type ErrorKind =
  | 'verify'
  | 'login'
  | 'quota'
  | 'busy'
  | 'network'
  | 'empty'
  | 'permission'
  | 'keyword'
  | 'blank'
  | 'structure'
  | 'unknown';

export interface FriendlyError {
  kind: ErrorKind;
  /** 一句话现象（给用户看） */
  title: string;
  /** 为什么会这样（可以省略） */
  reason?: string;
  /** 下一步动作的文案；null 表示没有自动化动作 */
  action: string | null;
  /** 原始错误（折叠在"详情"里） */
  detail: string;
  /** 是否值得重试 */
  retryable: boolean;
}

/** 剥掉 Electron / Node 的包装，只留人写的那句话 */
export function stripErrorRaw(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : err == null ? '' : String(err);
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .replace(/\s*\(node:\d+\)/g, '')
    .trim();
}

const RULES: Array<{ kind: ErrorKind; test: RegExp; title: (m: RegExpMatchArray, platform: string) => string; reason?: string; action: string | null; retryable: boolean }> = [
  {
    kind: 'verify',
    test: /验证|滑块|verify|captcha|blocked/i,
    title: (_m, platform) => `${platform}需要验证，这次拉取已暂停`,
    reason: '平台认为请求异常，需要在它自己的窗口里点一下验证',
    action: '去验证',
    retryable: true,
  },
  {
    kind: 'login',
    test: /登录|未登录|login|未授权|unauthor/i,
    title: (_m, platform) => `${platform}登录已失效`,
    reason: 'Cookie 过期或被清掉了',
    action: '去登录',
    retryable: true,
  },
  {
    kind: 'quota',
    test: /配额|限频|quota|频次|429|too many/i,
    title: (_m, platform) => `${platform}这一小时的请求次数用完了`,
    reason: '平台按请求次数限流，加大间隔没用，只能等',
    action: '查看配额',
    retryable: true,
  },
  {
    kind: 'busy',
    test: /已有任务|正在执行|排队|busy|in progress/i,
    title: (m, platform) => {
      // 引擎的原文形如「已有任务在执行或排队中（保温杯，已 8 秒）」
      const kw = /（([^，）]+)，已\s*(\d+)\s*秒/.exec(m.input || '');
      if (kw) return `${platform === '平台' ? '' : platform + ' '}正在查「${kw[1]}」（已 ${kw[2]} 秒）`;
      return '已有任务在跑';
    },
    reason: '同一时间只允许一个任务，等它完成再点（重复提交会被拒绝）',
    action: null,
    retryable: true,
  },
  {
    kind: 'keyword',
    test: /不含关键词|keyword-mismatch|页面不含/i,
    title: (_m, platform) => `${platform}打开的页面不含这个关键词`,
    reason: '平台把搜索页换成了首页或推荐页，结果不可信，已停止提取',
    action: '换个关键词',
    retryable: true,
  },
  {
    kind: 'blank',
    test: /空白|blank-page|静默限流/i,
    title: (_m, platform) => `${platform}返回空白页（疑似被静默限流）`,
    reason: '1688 常见，约 10 分钟恢复；先去内置视窗里手动刷新一次看是否出现验证',
    action: '打开视窗刷新',
    retryable: true,
  },
  {
    kind: 'structure',
    test: /结构可能已变化|未提取到有效商品|parse|empty/i,
    title: (_m, platform) => `${platform}页面结构可能变了，没提取到商品`,
    reason: '平台改版会让选择器失效，需要更新提取器；先打开视窗确认页面是否正常',
    action: '打开视窗确认',
    retryable: false,
  },
  {
    kind: 'network',
    test: /ECONN|ETIMEDOUT|ENOTFOUND|network|fetch failed|socket|timeout|超时/i,
    title: (_m, platform) => `连不上${platform}（网络或代理问题）`,
    reason: '请求没到平台就失败了，通常重试一次就好',
    action: '重试',
    retryable: true,
  },
  {
    kind: 'permission',
    test: /EACCES|EPERM|只读|permission|拒绝访问/i,
    title: () => '文件写入被拒绝',
    reason: '目标目录只读（比如装在 Program Files），或文件被其它程序占用',
    action: null,
    retryable: true,
  },
  {
    kind: 'empty',
    test: /没有结果|未抓到|empty|no items/i,
    title: (_m, platform) => `${platform}没抓到任何商品`,
    reason: '可能是关键词太窄，或该平台这次返回了空页',
    action: null,
    retryable: true,
  },
];

/**
 * 把任意错误翻成「能照着做」的文案
 * @param err 原始错误
 * @param ctx.platform 出错平台（有就写进文案）
 */
export function humanizeError(err: unknown, ctx: { platform?: string } = {}): FriendlyError {
  const detail = stripErrorRaw(err);
  const platform = ctx.platform || '平台';

  for (const rule of RULES) {
    const m = detail.match(rule.test);
    if (m) {
      (m as unknown as { input: string }).input = detail;
      return {
        kind: rule.kind,
        title: rule.title(m, platform),
        reason: rule.reason,
        action: rule.action,
        detail,
        retryable: rule.retryable,
      };
    }
  }

  return {
    kind: 'unknown',
    title: detail ? '操作没成功' : '操作没成功（没有错误信息）',
    reason: detail || undefined,
    action: null,
    detail,
    retryable: true,
  };
}

/** 一行式文案（给 notify / 通知条用） */
export function errorLine(err: unknown, ctx: { platform?: string } = {}): string {
  const f = humanizeError(err, ctx);
  return f.reason && f.kind !== 'unknown' ? `${f.title}（${f.reason}）` : f.title;
}

/** 空状态统一文案：每条都要说明原因 + 下一步 */
export const EMPTY_STATES = {
  noKeyword: { title: '还没有关键词', reason: '输入商品名或型号再回车', action: '例如：保温杯 500ml' },
  noPlatforms: { title: '没有选平台', reason: '至少勾一个平台再拉取', action: '全选' },
  noResults: { title: '这次没抓到商品', reason: '关键词太窄，或平台返回空页；换个更短的关键词试试', action: '换关键词' },
  filteredOut: { title: '都被筛选条件挡掉了', reason: '试试点掉「只看历史新低 / 只看有图」', action: '清空筛选' },
  noWatch: { title: '还没有关注', reason: '在查价结果里点星标，就会出现在这里', action: '去查价' },
  noHistory: { title: '还没有价格历史', reason: '刷新一次关注清单就会记下第一个采样点', action: '一键刷新' },
  notEnoughSamples: { title: '样本不足，暂不判断', reason: '至少需要 3 天为「新低」判断、14 天为「先涨后降」判断', action: null },
};
