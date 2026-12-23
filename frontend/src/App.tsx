import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, X } from 'lucide-react';
import { IconButton } from './components';
import type { Page } from './domain';
import { LEGACY_HASH } from './domain';
import type { ElectronPlatformStatus } from './domain';
import { PlatformsPage } from './PlatformsPage';
import { HealthBar, buildHealthItems } from './HealthBar';
import { SettingsPage } from './SettingsPage';

/**
 * 减法后导航：只留查价 / 设置。
 * 旧地址 today/watch/costing/promo/compare 一律回落到查价。
 */
const navigation = [
  { id: 'search' as const, name: '查价' },
  { id: 'settings' as const, name: '设置' },
];

const NAV_COLLAPSED_KEY = 'wfq.nav.collapsed';

function isPage(id: string): id is Page {
  return navigation.some((n) => n.id === id);
}

/** 读 hash 并处理旧地址 */
function hashPage(rewriteLegacy = true): Page {
  const raw = window.location.hash.slice(1);
  if (isPage(raw)) return raw;
  const legacy = LEGACY_HASH[raw];
  if (legacy) {
    if (rewriteLegacy) window.location.replace('#' + legacy);
    return legacy;
  }
  return 'search';
}

export default function App() {
  const [page, setPage] = useState<Page>(hashPage);
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(NAV_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 前端构建产物比核心新 → 需要重启核心才能生效 */
  const [staleCore, setStaleCore] = useState(false);
  const [healthPlatforms, setHealthPlatforms] = useState<ElectronPlatformStatus[]>([]);
  const [quota, setQuota] = useState<Record<string, Record<string, { remaining: number; resetInSeconds: number }>> | null>(null);
  const [verifyMap, setVerifyMap] = useState<Record<string, { needsVerification: boolean; verifyUrl: string | null }>>({});
  const [migrationFailed, setMigrationFailed] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);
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
    const name = navigation.find((n) => n.id === page)?.name || '';
    document.title = `望风起 · ${name}`;
    window.scrollTo(0, 0);
  }, [page]);

  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  // 健康检查：登录、验证、配额、核心是否落后、迁移失败
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const api = window.electronAPI;
        const info = await api?.appInfo?.();
        if (!alive) return;
        try {
          const v = await api?.appVersion?.();
          if (alive && v) setAppVersion(v);
        } catch {
          /* 忽略 */
        }
        if (info && !info.dev && info.distMtime != null) setStaleCore(info.distMtime > info.startedAt);

        const [plats, q] = await Promise.all([api?.getAllPlatforms?.(), api?.quota?.snapshot?.()]);
        if (!alive) return;
        if (plats) setHealthPlatforms(plats);
        if (q) setQuota(q as Record<string, Record<string, { remaining: number; resetInSeconds: number }>>);

        const verify: Record<string, { needsVerification: boolean; verifyUrl: string | null }> = {};
        for (const p of plats || []) {
          try {
            const st = await api?.searchState?.(p.id);
            if (st) verify[p.id] = { needsVerification: Boolean(st.needsVerification), verifyUrl: st.verifyUrl ?? null };
          } catch {
            /* 忽略单个平台 */
          }
        }
        if (!alive) return;
        setVerifyMap(verify);

        try {
          const logs = await api?.logs?.query?.({ level: 'error', limit: 50 });
          setMigrationFailed(Boolean(logs?.some((l) => String(l.action || '').startsWith('migrate'))));
        } catch {
          /* 忽略 */
        }
      } catch {
        /* 忽略 */
      }
    };
    void check();
    const timer = setInterval(check, 20000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const relaunch = useCallback(async () => {
    if (restarting) return;
    setRestarting(true);
    await window.electronAPI?.relaunchApp?.(page);
  }, [page, restarting]);

  const go = (next: Page) => {
    window.location.hash = next;
    setPage(next);
  };

  const goSearchHome = () => {
    if (page === 'search') window.dispatchEvent(new Event('wfq-go-search-home'));
    go('search');
  };

  const toggleNav = () => {
    setNavCollapsed((v) => {
      try {
        localStorage.setItem(NAV_COLLAPSED_KEY, v ? '0' : '1');
      } catch {
        /* 忽略 */
      }
      return !v;
    });
  };

  return (
    <div className="app-shell app-shell-top">
      <div className="main-shell">
        <header className="topbar topbar-nav">
          <a href="#search" className="top-brand" onClick={() => goSearchHome()} title="回到查价首页">
            <span className="top-brand-logo" aria-hidden="true">望</span>
            <span className="top-brand-text">
              <strong>望风起</strong>
              <small>多源数据工作台 · {appVersion ? `v${appVersion}` : '—'}</small>
            </span>
          </a>
          <div className="top-nav-wrap">
            {!navCollapsed && (
              <nav className="top-nav" id="top-nav" aria-label="主导航">
                {navigation.map((n) => (
                  <a
                    href={`#${n.id}`}
                    key={n.id}
                    className={`top-nav-item ${page === n.id ? 'active' : ''}`}
                    aria-current={page === n.id ? 'page' : undefined}
                    onClick={() => (n.id === 'search' ? goSearchHome() : go(n.id))}
                  >
                    {n.name}
                  </a>
                ))}
              </nav>
            )}
            <button
              type="button"
              className="top-nav-toggle"
              onClick={toggleNav}
              aria-expanded={!navCollapsed}
              aria-controls="top-nav"
              title={navCollapsed ? '展开顶部菜单' : '收起顶部菜单'}
            >
              {navCollapsed ? <>展开 <ChevronDown size={13} /></> : <>收起 <ChevronUp size={13} /></>}
            </button>
          </div>
        </header>

        <HealthBar
          items={buildHealthItems({
            platforms: healthPlatforms,
            quota,
            verify: verifyMap,
            staleCore,
            migrationFailed,
            onLogin: (platform) => void window.electronAPI?.openPlatformWindow?.(platform),
            onVerify: (platform, url) => {
              void window.electronAPI?.openPlatformWindow?.(platform);
              if (url) void window.electronAPI?.navigatePlatform?.(platform, url);
            },
            onQuota: () => {
              go('settings');
              window.setTimeout(() => document.getElementById('settings-quota')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
            },
            onRestart: () => void relaunch(),
            onMigrate: () => go('settings'),
          })}
        />

        <main id="main-content" tabIndex={-1} className={page === 'search' ? 'main-search' : undefined}>
          {page === 'search' && <PlatformsPage notify={notify} />}
          {page === 'settings' && <SettingsPage notify={notify} />}
          <footer className="app-footer">
            <span>望风起 <i />见趋势，识先机。</span>
            <span>
              页面抓取值，未核同款，不构成盈利承诺
              <i />
              <span style={{ opacity: 0.7 }}>{appVersion ? `v${appVersion}` : ''}</span>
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
