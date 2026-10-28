import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, ArrowRight } from 'lucide-react';
import { Badge, Platform } from './components';
import type { ShapedItem } from './domain';

/**
 * 分组结果卡（docs/32 §5.2）
 *
 * 迭代 2：按**平台**分组；迭代 3 把分组依据换成「同款组」，只要换 group.name 的数据来源，
 * 结构不用重画 —— 所以列宽和组头字段现在就按最终形态定死。
 *
 * 列宽（组内行由调用方的 ItemRow 负责，这里只管组头）：
 *   主图 48 / 标题 自适应 / 平台 72 / 价格 120 / 运费 64 / 起批 64 / 标记 96 / 操作 64
 */
export interface GroupCardModel {
  key: string;
  name: string;
  platform: string;
  count: number;
  /** 组内可比最低价（没有可比价时为 null） */
  minComparable: number | null;
  minSource: string | null;
  durationMs?: number | null;
  ok: boolean;
}

export function GroupCard({
  model,
  collapsed,
  onToggle,
  onCompare,
  compareDisabled,
  errorSlot,
  children,
}: {
  model: GroupCardModel;
  collapsed: boolean;
  onToggle: () => void;
  onCompare?: () => void;
  compareDisabled?: boolean;
  errorSlot?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="card" style={{ padding: 0, marginBottom: 12, overflow: 'hidden' }}>
      {/* 组头：组名 + 可比最低价 + 条数 + 折叠 + 一个次要按钮 */}
      <div
        style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '10px 14px', background: '#faf9ff', borderBottom: collapsed ? 'none' : '1px solid #f2f3f5',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <button
            type="button"
            onClick={onToggle}
            aria-label={collapsed ? '展开这一组' : '收起这一组'}
            title={collapsed ? '展开' : '收起'}
            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', display: 'flex', color: '#8a8b9c' }}
          >
            {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
          </button>
          <Platform name={model.platform} />
          <strong style={{ fontSize: 13.5, whiteSpace: 'nowrap' }}>{model.name}</strong>
          <Badge tone={model.ok ? 'green' : 'amber'}>{model.ok ? `${model.count} 条` : '失败'}</Badge>

          {model.minComparable != null && (
            <span style={{ fontSize: 12, color: '#6b6c80' }}>
              可比最低 <strong style={{ color: '#1b1b26' }}>¥{model.minComparable.toFixed(2)}</strong>
              {model.minSource && <span style={{ color: '#a0a1ad' }}>（{model.minSource}）</span>}
            </span>
          )}
          {model.ok && model.minComparable == null && model.count > 0 && (
            <span style={{ fontSize: 12, color: '#c2410c' }}>整组没有可比价</span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          {typeof model.durationMs === 'number' && (
            <span style={{ fontSize: 11.5, color: '#b8b9c6' }}>{Math.round(model.durationMs / 1000)}s</span>
          )}
          {onCompare && (
            <button className="button ghost small" style={{ fontSize: 11.5 }} onClick={onCompare} disabled={compareDisabled} title="带着当前关键词去比价页">
              去比价 <ArrowRight size={12} />
            </button>
          )}
        </div>
      </div>

      {!collapsed && (model.ok ? children : errorSlot)}
    </div>
  );
}

/** 组内行的可比最低价与来源（迭代 2 用来填组头） */
export function summarizeGroup(items: ShapedItem[]): { minComparable: number | null; minSource: string | null } {
  let min: number | null = null;
  let source: string | null = null;
  for (const it of items) {
    const price = typeof it.comparablePrice === 'number' ? it.comparablePrice : null;
    if (price == null) continue;
    if (min == null || price < min) {
      min = price;
      source = it.platform;
    }
  }
  return { minComparable: min, minSource: source };
}
