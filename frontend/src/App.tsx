import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronRight, ListTree, Menu, MonitorCheck, Sparkles, Wind, X } from 'lucide-react';
import { Badge, IconButton } from './components';
import type { Page } from './domain';
import { PlatformsPage } from './PlatformsPage';
import { ComparePage } from './ComparePage';
import { LogsPage } from './LogsPage';

const navigation = [
  { id: 'platforms' as const, name: '平台工作台', english: 'Platforms', icon: MonitorCheck },
  { id: 'compare' as const, name: '智能比价', english: 'Compare', icon: Sparkles },
  { id: 'logs' as const, name: '运行日志', english: 'Logs', icon: ListTree },
];

function hashPage(): Page {
  const hash = window.location.hash.slice(1);
  return navigation.some((n) => n.id === hash) ? (hash as Page) : 'platforms';
}

export default function App() {
  const [page, setPage] = useState<Page>(hashPage);
  const [mobileNav, setMobileNav] = useState(false);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 4500);
  }, []);

  useEffect(() => {
    const handler = () => setPage(hashPage());
    window.addEventListener('hashchange', handler);
    return () => window.removeEventListener('hashchange', handler);
  }, []);

  useEffect(() => {
    document.title = `望风起 · ${navigation.find((n) => n.id === page)?.name}`;
    window.scrollTo(0, 0);
  }, [page]);

  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  const go = (next: Page) => {
    window.location.hash = next;
    setPage(next);
    setMobileNav(false);
  };

  const active = navigation.find((n) => n.id === page)!;

  return (
    <div className="app-shell">
      {mobileNav && <div className="nav-backdrop" onClick={() => setMobileNav(false)} />}
      <aside className={`sidebar ${mobileNav ? 'open' : ''}`}>
        <a href="#platforms" className="brand" onClick={() => go('platforms')}>
          <div className="brand-symbol"><Wind size={26} /></div>
          <div><strong>望风起<span>®</span></strong><small>WANGFENGQI</small></div>
        </a>
        <div className="workspace-switch">
          <div className="workspace-icon"><MonitorCheck size={17} /></div>
          <div><strong>多源数据工作台</strong><span>本地版 · 无需登录</span></div>
          <Badge tone="purple">V1</Badge>
        </div>
        <div className="nav-label">工作台 <span>WORKSPACE</span></div>
        <nav aria-label="主导航">
          {navigation.map((n) => (
            <a
              href={`#${n.id}`}
              key={n.id}
              className={`nav-item ${page === n.id ? 'active' : ''}`}
              aria-current={page === n.id ? 'page' : undefined}
              onClick={() => go(n.id)}
            >
              <n.icon size={19} />
              <span>{n.name}</span>
            </a>
          ))}
        </nav>
      </aside>

      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <IconButton className="mobile-menu" label="展开导航" onClick={() => setMobileNav((v) => !v)}>
              <Menu size={21} />
            </IconButton>
            <span className="breadcrumb-home">工作台</span>
            <ChevronRight size={13} />
            <strong>{active.name}</strong>
          </div>
          <div className="topbar-right">
            <span className="local-indicator"><i />本地运行</span>
          </div>
        </header>

        <main id="main-content" tabIndex={-1}>
          {page === 'platforms' && <PlatformsPage notify={notify} />}
          {page === 'compare' && <ComparePage notify={notify} />}
          {page === 'logs' && <LogsPage notify={notify} />}
          <footer className="app-footer">
            <span>望风起 <i />见趋势，识先机。</span>
            <span>
              页面抓取值，未核同款，不构成盈利承诺
              <i />
              <span style={{ opacity: 0.7 }}>构建 {__BUILD_TIME__}</span>
            </span>
          </footer>
        </main>
      </div>

      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={18} />
          <span>{toast}</span>
          <IconButton label="关闭提示" onClick={() => setToast('')}><X size={15} /></IconButton>
        </div>
      )}
    </div>
  );
}
