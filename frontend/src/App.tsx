import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, CheckCircle2, ChevronRight, Menu, MonitorCheck, Power, RotateCw, ScrollText, X } from 'lucide-react';
import { BrandMark } from './BrandMark';
import { Badge, IconButton } from './components';
import type { Page } from './domain';
import { PlatformsPage } from './PlatformsPage';
import { ComparePage } from './ComparePage';
import { LogsPage } from './LogsPage';
import { UpdatePill } from './UpdatePill';

const navigation = [
  // 三个导航图标取同一视觉家族（等重线条、同为「物件」类），
  // 不用 Sparkles 这类装饰星，也不用 ListTree 这类细枝
  { id: 'platforms' as const, name: '平台工作台', english: 'Platforms', icon: MonitorCheck },
  { id: 'compare' as const, name: '智能比价', english: 'Compare', icon: ArrowLeftRight },
  { id: 'logs' as const, name: '运行日志', english: 'Logs', icon: ScrollText },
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
  /** 前端构建产物比核心新 → 需要重启核心才能生效 */
  const [staleCore, setStaleCore] = useState(false);
  const [restarting, setRestarting] = useState(false);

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

  // 检查核心是否落后于前端构建：改了 core.cjs 但没重启时给出提示
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const info = await window.electronAPI?.appInfo?.();
        if (!alive || !info || info.dev || info.distMtime == null) return;
        setStaleCore(info.distMtime > info.startedAt);
      } catch {
        /* 忽略 */
      }
    };
    void check();
    const timer = setInterval(check, 20000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const reloadPage = useCallback(() => {
    window.location.reload();
  }, []);

  const relaunch = useCallback(async () => {
    if (restarting) return;
    setRestarting(true);
    // 把当前页面带过去，重启后还停在这一页
    await window.electronAPI?.relaunchApp?.(page);
  }, [page, restarting]);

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
          <div className="brand-symbol"><BrandMark size={24} /></div>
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
              <n.icon size={18} strokeWidth={1.8} />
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
          <div className="topbar-right" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {staleCore && (
              <span
                title="前端已重新构建，但核心（core.cjs 等）还是启动时加载的旧代码"
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 9px',
                  borderRadius: 7, fontSize: 11.5, background: '#fff8e6',
                  border: '1px solid #f2e0b0', color: '#8a5a00',
                }}
              >
                核心待重启
              </span>
            )}
            <UpdatePill notify={notify} />
            <button
              className="button ghost small"
              onClick={reloadPage}
              title="重新加载页面（相当于 Ctrl+R）：只更新前端，不改核心"
              style={{ fontSize: 12 }}
            >
              <RotateCw size={14} /> 刷新页面
            </button>
            <button
              className="button ghost small"
              onClick={() => void relaunch()}
              disabled={restarting}
              title="重启核心（改了 core.cjs / main.cjs 后需要）：会自动回到当前页面"
              style={{ fontSize: 12, color: staleCore ? '#8a5a00' : undefined }}
            >
              <Power size={14} /> {restarting ? '重启中…' : '重启核心'}
            </button>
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
