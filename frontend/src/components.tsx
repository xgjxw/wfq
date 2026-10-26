import { useEffect, useId, useRef, type ReactNode } from 'react';
import { ArrowRight, Check, Info, Search, X, type LucideIcon } from 'lucide-react';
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
