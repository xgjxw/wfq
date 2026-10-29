import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, ArrowRight, MoreHorizontal } from 'lucide-react';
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
  /** 组内缺主图指纹的条数（和「待确认」是两件事） */
  missingImage?: number;
  /** 同款分组：建议置信度 0~1 */
  confidence?: number | null;
  /** 分组依据：platform=按平台（迭代2）　same-item=按同款（迭代3） */
  kind?: 'platform' | 'same-item';
  /** 近 30 天位置（需要 ≥7 个日采样点，不够就是 unknown） */
  position?: { label: string; tone: 'low' | 'mid' | 'high' | 'unknown' } | null;
  /** 组内有几个平台（跨平台价差是核心价值） */
  platformCount?: number;
  /** 价差倍数 = 组内最高可比价 / 最低可比价 */
  spread?: number | null;
  /** 同平台被折叠起来的其它报价条数 */
  extrasCount?: number;
  /** 只有一个平台：不是"对比组"，要标出来 */
  solo?: boolean;
}

export function GroupCard({
  model,
  collapsed,
  onToggle,
  onCompare,
  compareDisabled,
  errorSlot,
  onInspect,
  onCost,
  costDisabledReason,
  children,
}: {
  model: GroupCardModel;
  /** 组头「去测算」：带货源与同款跳到测算页（§4 迭代4 第 1 条） */
  onCost?: () => void;
  /** 不能测算时的原因：置灰并说明为什么（例如「这组没有 1688 货源」） */
  costDisabledReason?: string;
  /** 「待确认」时点开看图核对 */
  onInspect?: () => void;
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
            <span
              title={
                model.confidence < 0.6
                  ? '仅凭标题相似得出，证据偏弱：建议点开主图再确认'
                  : '标题重合 + 主图指纹（有的话）综合得出'
              }
              style={{
                fontSize: 10.5,
                color: model.confidence >= 0.75 ? '#127a45' : model.confidence >= 0.6 ? '#8a5a00' : '#a13a1c',
                background: model.confidence >= 0.75 ? '#eafaf1' : model.confidence >= 0.6 ? '#fff8e6' : '#fdeee8',
                border: '1px solid #f0f0f6',
                borderRadius: 999,
                padding: '0 7px',
              }}
            >
              {model.confidence < 0.6 ? '低可信 ' : '可信 '}
              {Math.round(model.confidence * 100)}%
            </span>
          )}
          {model.kind === 'same-item' && (model.missingImage || 0) > 0 && (
            <span
              title="这些条目没有主图指纹，只能靠标题判断"
              style={{ fontSize: 10.5, color: '#8a8b9c', background: '#f6f6fa', border: '1px solid #ececf3', borderRadius: 999, padding: '0 7px' }}
            >
              缺图 {model.missingImage}
            </span>
          )}
          {model.kind === 'same-item' && (model.needsReview || 0) > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onInspect?.();
              }}
              title="这些条目缺主图证据，点开并排看主图再判断"
              style={{
                fontSize: 10.5, color: '#8a5a00', background: '#fff8e6', border: '1px solid #f2e0b0',
                borderRadius: 999, padding: '0 8px', cursor: 'pointer',
              }}
            >
              待确认 {model.needsReview} · 看图
            </button>
          )}

          {model.kind === 'same-item' && model.position && (
            <span
              title="按这个商品自己的可比价历史算的位置（需要 ≥7 个日采样点）"
              style={{
                fontSize: 10.5,
                color:
                  model.position.tone === 'low' ? '#127a45' : model.position.tone === 'high' ? '#a13a1c' : '#8a8b9c',
                background: model.position.tone === 'unknown' ? '#f4f4f8' : '#fbfbfd',
                border: '1px solid #f0f0f6',
                borderRadius: 999,
                padding: '0 7px',
              }}
            >
              近 30 天 {model.position.label}
            </span>
          )}

          {/* 跨平台价差：这是这个产品能赚钱的根本，放在组头第一眼 */}
          {model.kind === 'same-item' && (model.platformCount || 0) > 1 && model.spread != null && (
            <span
              title={`组内最高可比价 / 最低可比价 = ${model.spread}×`}
              style={{ fontSize: 11, fontWeight: 700, color: '#a13a1c', background: '#fdeee8', border: '1px solid #f6cbb8', borderRadius: 999, padding: '0 7px' }}
            >
              跨 {model.platformCount} 平台 · 价差 {model.spread}×
            </span>
          )}
          {model.kind === 'same-item' && model.solo && (
            <span
              title="这个平台上只有这一家卖；没有其它平台可对比（不构成价差）"
              style={{ fontSize: 10.5, color: '#a0a1ad', background: '#f4f4f8', border: '1px solid #ececf3', borderRadius: 999, padding: '0 7px' }}
            >
              单平台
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
          {(onCost || costDisabledReason) && (
            <button
              className="button ghost small"
              style={{ fontSize: 11.5, opacity: onCost ? 1 : 0.5, cursor: onCost ? 'pointer' : 'not-allowed' }}
              onClick={onCost}
              disabled={!onCost}
              title={costDisabledReason || '带货源与同款去测算这件的利润'}
            >
              去测算
            </button>
          )}
          {onCompare && (
            <button
              className="button ghost small"
              style={{ fontSize: 11.5, padding: '2px 6px' }}
              onClick={onCompare}
              disabled={compareDisabled}
              title="带着当前关键词去比价页（人工核对）"
            >
              <MoreHorizontal size={14} />
            </button>
          )}
        </div>
      </div>

      {!collapsed && (
        <div>
          {model.ok ? children : errorSlot}
          {(model.extrasCount || 0) > 0 && (
            <div style={{ padding: '7px 14px', fontSize: 11.5, color: '#a0a1ad', borderTop: '1px dashed #f0f0f6' }}>
              同平台另有 {model.extrasCount} 条报价（未计入组内对比，避免同一家店自己比自己）
            </div>
          )}
        </div>
      )}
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
