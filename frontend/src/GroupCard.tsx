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
  /** 组头左侧平台标识（同款组用组内第一个平台） */
  platform: string;
  /** 同款组：组内还有几个平台（显示 +N） */
  platformExtra?: number;
  count: number;
  /** 组内可比最低价（没有可比价时为 null） */
  minComparable: number | null;
  minSource: string | null;
  durationMs?: number | null;
  ok: boolean;
  /** 同款分组：组内需人工确认的条数（缺主图证据） */
  needsReview?: number;
  /** 同款分组：建议置信度 0~1 */
  confidence?: number | null;
  /** 分组依据：platform=按平台（迭代2）　same-item=按同款（迭代3） */
  kind?: 'platform' | 'same-item';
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
          {model.platformExtra ? (
            <span style={{ fontSize: 11, color: '#8a8b9c' }}>+{model.platformExtra}</span>
          ) : null}
          <strong style={{ fontSize: 13.5, whiteSpace: 'nowrap', maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {model.name}
          </strong>
          <Badge tone={model.ok ? 'green' : 'amber'}>{model.ok ? `${model.count} 条` : '失败'}</Badge>

          {/* 同款组：可信度 + 待确认（缺主图证据的不冒充结论） */}
          {model.kind === 'same-item' && typeof model.confidence === 'number' && (
            <span style={{ fontSize: 11, color: model.confidence >= 0.75 ? '#127a45' : model.confidence >= 0.5 ? '#8a5a00' : '#a0a1ad' }}>
              可信 {Math.round(model.confidence * 100)}%
            </span>
          )}
          {model.kind === 'same-item' && (model.needsReview || 0) > 0 && (
            <span
              title="这几条标题很像但缺主图证据，建议点开看一眼主图再确认"
              style={{ fontSize: 10.5, color: '#8a5a00', background: '#fff8e6', border: '1px solid #f2e0b0', borderRadius: 999, padding: '0 7px' }}
            >
              待确认 {model.needsReview}
            </span>
          )}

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
