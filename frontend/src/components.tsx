import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Check, Info, MoreHorizontal, Search, X, type LucideIcon } from 'lucide-react';
import { platforms } from './domain';

export function IconButton({ label, onClick, children, className = '' }: { label: string; onClick: () => void; children: ReactNode; className?: string }) {
  return <button type="button" title={label} aria-label={label} className={`icon-button ${className}`} onClick={onClick}>{children}</button>;
}
export function Platform({ name, compact = false }: { name: string; compact?: boolean }) {
  const p = platforms[name] || platforms.other;
  return <span className="platform"><span className={`platform-mark ${name === '1688' ? 'small-type' : ''}`} style={{ color: p.color, background: p.bg }}>{p.short}</span>{!compact && <span>{p.label}</span>}</span>;
}
export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: string }) {
  return <span className={`badge ${tone}`}><i />{children}</span>;
}
export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: string }) {
  return <div className={`notice ${tone}`}><Info size={16} /><div>{children}</div></div>;
}
export function Empty({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="empty"><div className="empty-icon"><Search size={28} /></div><h3>{title}</h3><p>{description}</p>{action}</div>;
}
export function PageHeading({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div><div className="heading-actions">{action}</div></div>;
}
export function Modal({ title, subtitle, children, onClose, wide = false, drawer = false, className = '' }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void; wide?: boolean; drawer?: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusable = () => [...(ref.current?.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex="0"]') || [])].filter(el => !el.hasAttribute('disabled'));
    focusable()[0]?.focus();
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current();
      if (event.key === 'Tab') {
        const elements = focusable(); const first = elements[0]; const last = elements[elements.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', handler);
    return () => { document.body.style.overflow = oldOverflow; document.removeEventListener('keydown', handler); previous?.focus(); };
  }, []);
  return <div className={`overlay ${drawer ? 'drawer-overlay' : ''}`} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}><div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className={`modal ${wide ? 'wide' : ''} ${drawer ? 'drawer' : ''} ${className}`}><header className="modal-header"><div><h2 id={titleId}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><IconButton label="关闭弹窗" onClick={onClose}><X size={20} /></IconButton></header>{children}</div></div>;
}

/* ───────────────────────── 按钮（V2 打磨：全站统一） ───────────────────────── */

export type BtnTone = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost';
export type BtnSize = 'xs' | 'sm' | 'md';

/**
 * 统一按钮。
 * 规则：一屏一个 primary；行内操作用 ghost/xs；删除用 danger。
 */
export function Btn({
  children,
  tone = 'secondary',
  size = 'sm',
  onClick,
  disabled,
  loading,
  title,
  type = 'button',
  className = '',
  style,
}: {
  children: ReactNode;
  tone?: BtnTone;
  size?: BtnSize;
  onClick?: () => void;
  disabled?: boolean;
  loading?: boolean;
  title?: string;
  type?: 'button' | 'submit';
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <button
      type={type}
      className={`btn ${tone} ${size === 'sm' ? '' : size} ${className}`.trim()}
      onClick={onClick}
      disabled={disabled || loading}
      title={title}
      style={{ minWidth: loading ? 84 : undefined, ...style }}
    >
      {loading ? <Spinner size={12} /> : null}
      {children}
    </button>
  );
}

/** 纯图标按钮：必须给 label（title + aria-label 都会设） */
export function IconBtn({
  label,
  onClick,
  children,
  size = 'xs',
  disabled,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  size?: 'xs' | 'sm';
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`btn icon ${size === 'sm' ? 'sm' : ''}`.trim()}
      onClick={onClick}
      title={label}
      aria-label={label}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

export function Spinner({ size = 12 }: { size?: number }) {
  return (
    <svg className="spin" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export interface MenuAction {
  key: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/**
 * 「⋯ 更多」弹出菜单（§5.2 里的"更多"）
 * 键盘：Esc 关闭、点外部关闭、Tab 可遍历
 */
export function MenuButton({
  actions,
  label = '更多操作',
  align = 'right',
  size = 'xs',
}: {
  actions: MenuAction[];
  label?: string;
  align?: 'left' | 'right';
  size?: 'xs' | 'sm';
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const visible = actions.filter(Boolean);
  if (!visible.length) return null;

  return (
    <div className="menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`btn icon ${size === 'sm' ? 'sm' : ''}`.trim()}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        aria-label={label}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={size === 'sm' ? 15 : 14} />
      </button>
      {open && (
        <div className={`menu-pop ${align === 'left' ? 'left' : ''}`} role="menu">
          {visible.map((a, i) => (
            <button
              key={a.key}
              type="button"
              role="menuitem"
              className="menu-item"
              disabled={a.disabled}
              style={a.danger ? { color: 'var(--red)' } : undefined}
              onClick={() => {
                close();
                a.onSelect();
              }}
              title={a.hint || a.label}
            >
              {a.icon}
              <span>{a.label}</span>
              {a.hint && <span className="num">{a.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 骨架屏：首次进入时不至于一片空白 */
export function Skeleton({ height = 16, width = '100%', radius = 6, style }: { height?: number; width?: number | string; radius?: number; style?: React.CSSProperties }) {
  return <div className="skeleton" style={{ height, width, borderRadius: radius, ...style }} aria-hidden />;
}

/** 表格骨架：行数固定，避免加载完成时高度跳动 */
export function SkeletonTable({ rows = 4, cols = 4 }: { rows?: number; cols?: number }) {
  return (
    <div style={{ padding: '10px 14px' }}>
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '10px 0', borderTop: r ? '1px solid #f6f6fa' : 'none' }}>
          <Skeleton width={40} height={40} radius={8} />
          <Skeleton width={`${40 + ((r * 13) % 30)}%`} height={13} />
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 10 }}>
            {Array.from({ length: Math.max(1, cols - 2) }).map((__, c) => (
              <Skeleton key={c} width={56} height={13} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * 合规声明（G4）
 *
 * 为什么固定放这一句：产品只做「找货源 + 算成本」，不碰下单、不碰铺货。
 * 平台规则把「不备货直接铺货代发」认定为违规经营行为（抖店《商家违规行为管理总则》），
 * 界面上必须说清楚边界，避免被当成铺货工具用。
 */
export function ComplianceNote({ compact = false }: { compact?: boolean }) {
  if (compact) {
    return (
      <div style={{ fontSize: 11, color: '#a0a1ad', marginTop: 8 }}>
        只帮你找货源、算成本；上架、下单请在平台官方渠道完成。
      </div>
    );
  }
  return (
    <div
      style={{
        fontSize: 11.5,
        color: '#8a8b9c',
        marginTop: 12,
        padding: '8px 10px',
        borderRadius: 10,
        background: '#f6f6fa',
        border: '1px solid #ececf3',
        lineHeight: 1.8,
      }}
    >
      本工具只帮你找货源、算成本；上架、下单请在平台官方渠道完成。
      <span style={{ color: '#b8b9c6' }}> 不做批量铺货，也不代替你决定卖什么。</span>
    </div>
  );
}
