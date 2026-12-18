import { useEffect, useState } from 'react';
import {
  AlertTriangle, ChevronDown, ChevronUp, LogIn, Power, ShieldAlert, Timer, Database,
} from 'lucide-react';
import type { ElectronPlatformStatus } from './domain';

/**
 * 健康提示条（docs/32 §5.1）
 *
 * 规则：
 *   1. 顶栏正下方，整宽；**没有问题时不渲染**
 *   2. 一次只显示最严重的一条，右侧写「还有 N 条」，点开看全部
 *   3. 每条结构固定：图标 + 一句话原因 + **一个**按钮
 *
 * 五种情况：平台登录失效 / 验证拦截 / 配额用完 / 核心待重启 / 迁移失败
 */

export type HealthKind = 'login' | 'verify' | 'quota' | 'staleCore' | 'migrate' | 'staleWatch' | 'scheduleStopped';

export interface HealthItem {
  kind: HealthKind;
  text: string;
  actionLabel: string;
  onAction: () => void;
  severity: number; // 数字越小越严重
}

const ICONS: Record<HealthKind, typeof AlertTriangle> = {
  login: LogIn,
  verify: ShieldAlert,
  quota: Timer,
  staleCore: Power,
  migrate: Database,
  staleWatch: Timer,
  scheduleStopped: ShieldAlert,
};

const TONE: Record<HealthKind, { bg: string; border: string; color: string }> = {
  login: { bg: '#fff8e6', border: '#f2e0b0', color: '#8a5a00' },
  verify: { bg: '#fff1ee', border: '#ffd7cc', color: '#a13a1c' },
  quota: { bg: '#eef4ff', border: '#d5e2ff', color: '#1f4bd8' },
  staleCore: { bg: '#fff8e6', border: '#f2e0b0', color: '#8a5a00' },
  migrate: { bg: '#f6f5ff', border: '#e2ddff', color: '#4b3fd0' },
  staleWatch: { bg: '#eef4ff', border: '#d5e2ff', color: '#1f4bd8' },
  scheduleStopped: { bg: '#fff1ee', border: '#ffd7cc', color: '#a13a1c' },
};

export function HealthBar({ items }: { items: HealthItem[] }) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (items.length <= 1) setExpanded(false);
  }, [items.length]);

  if (!items.length) return null;
  const sorted = [...items].sort((a, b) => a.severity - b.severity);
  const first = sorted[0];
  const rest = sorted.slice(1);
  const shown = expanded ? sorted : [first];

  return (
    <div className="health-bar-wrap" style={{ padding: '0 32px' }}>
      {shown.map((item, i) => {
        const ItemIcon = ICONS[item.kind];
        const t = TONE[item.kind];
        return (
          <div
            key={item.kind + i}
            style={{
              display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
              margin: i === 0 ? '12px 0 0' : '6px 0 0',
              padding: '8px 12px', borderRadius: 10,
              background: t.bg, border: `1px solid ${t.border}`, color: t.color, fontSize: 12.5,
            }}
          >
            <ItemIcon size={15} />
            <span style={{ flex: 1, minWidth: 220 }}>{item.text}</span>
            {i === 0 && rest.length > 0 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: t.color, fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 3 }}
              >
                还有 {rest.length} 条 {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            )}
            <button
              type="button"
              onClick={item.onAction}
              className="btn xs"
              style={{ background: '#fff', borderColor: t.border, color: t.color }}
            >
              {item.actionLabel}
            </button>
          </div>
        );
      })}
      {!expanded && rest.length > 0 && (
        <div style={{ fontSize: 11.5, color: '#a0a1ad', margin: '4px 0 0 2px' }}>
          只显示最严重的一条，其余 {rest.length} 条点右上角展开；这些平时不出现，出现问题才冒出来
        </div>
      )}
      {/* 无障碍：让读屏用户也知道最严重那条 */}
      <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }} role="status">
        {first.text}
      </span>
    </div>
  );
}

/**
 * 把「平台状态 + 配额 + 核心是否落后 + 迁移失败日志」翻译成健康条目。
 * 只产出**当前真的有问题**的条目；都没问题就返回空数组。
 */
export function buildHealthItems(input: {
  platforms: ElectronPlatformStatus[];
  quota: Record<
    string,
    Record<string, { remaining: number; resetInSeconds: number; limit?: number; baseLimit?: number; degraded?: boolean }>
  > | null;
  verify: Record<string, { needsVerification: boolean; verifyUrl: string | null }>;
  staleCore: boolean;
  migrationFailed: boolean;
  /** 关注清单多久没刷新（小时）；<=0 或 null 表示不需要提醒 */
  watchStaleHours?: number | null;
  onRefreshWatch?: () => void;
  /** 最近一次（含自动）刷新停在哪个平台 */
  lastOutcome?: { at: string; stoppedPlatforms: Record<string, { reason: string; text: string }> } | null;
  onFixStopped?: (platform: string) => void;
  onLogin: (platform: string) => void;
  onVerify: (platform: string, url: string | null) => void;
  onQuota: () => void;
  onRestart: () => void;
  onMigrate: () => void;
}): HealthItem[] {
  const items: HealthItem[] = [];
  const nameOf = (id: string) => input.platforms.find((p) => p.id === id)?.name || id;

  // 1) 登录失效：需要登录但没登录上的平台
  // 只有「需要登录且明确判定为未登录」才算问题；loggedIn 为 null 表示该平台本就不需要登录
  const loginNeeded = input.platforms.filter((p) => p.needLogin && p.loggedIn === false);
  if (loginNeeded.length) {
    const first = loginNeeded[0];
    items.push({
      kind: 'login',
      text:
        loginNeeded.length === 1
          ? `${nameOf(first.id)}登录已失效，相关结果会缺失`
          : `${loginNeeded.length} 个平台登录已失效（${loginNeeded.map((p) => nameOf(p.id)).slice(0, 3).join('、')}），相关结果会缺失`,
      actionLabel: '去登录',
      onAction: () => input.onLogin(first.id),
      severity: 1,
    });
  }

  // 2) 验证拦截
  const verifyNeeded = Object.entries(input.verify).filter(([, v]) => v && v.needsVerification);
  if (verifyNeeded.length) {
    const [platform, info] = verifyNeeded[0];
    items.push({
      kind: 'verify',
      text: `${nameOf(platform)}需要验证，刷新已暂停`,
      actionLabel: '去验证',
      onAction: () => input.onVerify(platform, info.verifyUrl),
      severity: 2,
    });
  }

  // 3) 配额用完（这一小时剩 0 次搜索）
  const quotaEmpty = Object.entries(input.quota || {})
    .filter(([, kinds]) => kinds && kinds.search && kinds.search.remaining <= 0)
    .sort((a, b) => (b[1].search?.resetInSeconds || 0) - (a[1].search?.resetInSeconds || 0));
  if (quotaEmpty.length) {
    const [platform, kinds] = quotaEmpty[0];
    const mins = Math.max(1, Math.round((kinds.search.resetInSeconds || 0) / 60));
    // 被人机验证打过之后上限会临时打折（15 → 6），不写清楚的话用户只会觉得「数字不准」
    const why = kinds.search.degraded
      ? `（刚被人机验证拦过，本小时上限临时降到 ${kinds.search.limit ?? '—'} 次）`
      : '';
    items.push({
      kind: 'quota',
      text: `${nameOf(platform)}本小时配额已用完${why}，约 ${mins} 分钟后恢复`,
      actionLabel: '查看配额',
      onAction: input.onQuota,
      severity: 3,
    });
  }

  // 4) 关注清单太久没刷（价格历史会断档）
  if (input.watchStaleHours != null && input.watchStaleHours >= 24) {
    const days = Math.round(input.watchStaleHours / 24);
    items.push({
      kind: 'staleWatch',
      text: days >= 2 ? `已经 ${days} 天没刷新关注清单了，价格历史会断档` : '已经超过 24 小时没刷新关注清单了，曲线会缺一段',
      actionLabel: '立即刷新',
      onAction: input.onRefreshWatch || (() => {}),
      severity: 3,
    });
  }

  // 5) 上次刷新停在某个平台（自动刷新尤其需要提醒，否则用户以为一直在采数据）
  const stoppedEntries = Object.entries(input.lastOutcome?.stoppedPlatforms || {});
  if (stoppedEntries.length) {
    const [platform, info] = stoppedEntries[0];
    const when = input.lastOutcome?.at ? new Date(input.lastOutcome.at).toLocaleString() : '';
    items.push({
      kind: 'scheduleStopped',
      text: `上次刷新停在${nameOf(platform)}：${info.text}${when ? `（${when}）` : ''}`,
      actionLabel: info.reason === 'login' ? '去登录' : info.reason === 'quota' ? '查看配额' : '去处理',
      onAction: () => (input.onFixStopped ? input.onFixStopped(platform) : input.onLogin(platform)),
      severity: 2,
    });
  }

  // 6) 核心待重启
  if (input.staleCore) {
    items.push({
      kind: 'staleCore',
      text: '程序已更新，需要重启核心才生效',
      actionLabel: '重启核心',
      onAction: input.onRestart,
      severity: 4,
    });
  }

  // 7) 迁移失败
  if (input.migrationFailed) {
    items.push({
      kind: 'migrate',
      text: '数据升级没完成，旧数据仍可用',
      actionLabel: '查看详情',
      onAction: input.onMigrate,
      severity: 5,
    });
  }

  return items;
}
