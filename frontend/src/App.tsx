import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, MonitorCheck, X } from 'lucide-react';
import { IconButton } from './components';
import type { Page } from './domain';
import { LEGACY_HASH } from './domain';
import type { ElectronPlatformStatus } from './domain';
import { PlatformsPage } from './PlatformsPage';
import { ComparePage } from './ComparePage';
import { WatchPage } from './WatchPage';
import { CostingPage } from './CostingPage';
import { PromoPage } from './PromoPage';
import { TodayPage } from './TodayPage';
import { HealthBar, buildHealthItems } from './HealthBar';
import { SettingsPage } from './SettingsPage';

/**
 * 导航（2026-12 改版）：去掉左侧菜单，改成顶部右侧一排胶囊导航，可「收起」。
 * 顺序按效果图：查价 / 今日 / 关注 / 测算 / 大促 / 设置。
 * 「智能比价」不占导航位 —— 从查价结果点「去比价」进入，旧地址 #compare 仍然直达。
 */
const navigation = [
  { id: 'search' as const, name: '查价' },
  { id: 'today' as const, name: '今日' },
  { id: 'watch' as const, name: '关注' },
  { id: 'costing' as const, name: '测算' },
  { id: 'promo' as const, name: '大促' },
  { id: 'settings' as const, name: '设置' },
];

const NAV_COLLAPSED_KEY = 'wfq.nav.collapsed';

/** 可路由的页面：导航里的 + 隐藏的 compare */
function isPage(id: string): id is Page {
  return navigation.some((n) => n.id === id) || id === 'compare';
}

/** 读 hash 并处理旧地址：platforms → search，logs → settings */
function hashPage(rewriteLegacy = true): Page {
  const raw = window.location.hash.slice(1);
  if (isPage(raw)) return raw;
  const legacy = LEGACY_HASH[raw];
  if (legacy) {
    if (rewriteLegacy) window.location.replace('#' + legacy);
    return legacy;
  }
  return 'search'; // 默认打开查价（2026-12 改版：查价是主操作，放在正中间）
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
  // 健康提示条的数据源（§5.1）
  const [healthPlatforms, setHealthPlatforms] = useState<ElectronPlatformStatus[]>([]);
  const [quota, setQuota] = useState<Record<string, Record<string, { remaining: number; resetInSeconds: number }>> | null>(null);
  const [verifyMap, setVerifyMap] = useState<Record<string, { needsVerification: boolean; verifyUrl: string | null }>>({});
  const [migrationFailed, setMigrationFailed] = useState(false);
  // 关注清单多久没刷（小时），来自 settings.watch.lastRefreshAt
  const [watchStaleHours, setWatchStaleHours] = useState<number | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [lastOutcome, setLastOutcome] = useState<{ at: string; stoppedPlatforms: Record<string, { reason: string; text: string }> } | null>(null);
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
    const name = navigation.find((n) => n.id === page)?.name || (page === 'compare' ? '智能比价' : '');
    document.title = `望风起 · ${name}`;
    window.scrollTo(0, 0);
  }, [page]);

  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  // 健康检查（§5.1）：核心是否落后、平台登录、验证拦截、配额、迁移失败
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const api = window.electronAPI;
        const info = await api?.appInfo?.();
        if (!alive) return;
        // 版本号（顶栏品牌副标题与页脚用）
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

        // 验证状态：平台不多，逐个问一次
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

        // 关注清单太久没刷：读 settings 里的 lastRefreshAt（桌面端每次刷新都会写）
        try {
          const [st, wl] = await Promise.all([api?.settings?.get?.(), api?.watch?.list?.()]);
          // 唯一来源：settings.watch.lastRefreshAt（桌面端每次刷新都会写）
          const fromSettings = st && (st as any).watch ? (st as any).watch.lastRefreshAt : null;
          const lastMs = fromSettings ? new Date(fromSettings as string).getTime() : null;
          const outcome = st && (st as any).watch ? (st as any).watch.lastOutcome : null;
          if (alive) setLastOutcome(outcome || null);
          const count = wl?.count || 0;
          if (alive && count > 0) {
            setWatchStaleHours(lastMs ? (Date.now() - lastMs) / 3600000 : 999);
          } else if (alive) {
            setWatchStaleHours(null);
          }
        } catch {
          /* 忽略 */
        }

        // 迁移失败：日志里找 migrate 相关的 error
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
    // 把当前页面带过去，重启后还停在这一页
    await window.electronAPI?.relaunchApp?.(page);
  }, [page, restarting]);

  const go = (next: Page) => {
    window.location.hash = next;
    setPage(next);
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
          <a href="#search" className="top-brand" onClick={() => go('search')} title="回到查价">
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
                    onClick={() => go(n.id)}
                  >
                    {n.name}
                  </a>
                ))}
                {page === 'compare' && (
                  <span className="top-nav-item active" aria-current="page">
                    <MonitorCheck size={14} /> 智能比价
                  </span>
                )}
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
            onQuota: () => go('settings'),
            onRestart: () => void relaunch(),
            onMigrate: () => go('settings'),
            watchStaleHours,
            lastOutcome,
            onFixStopped: (platform) => {
              void window.electronAPI?.openPlatformWindow?.(platform);
            },
            onRefreshWatch: () => {
              void window.electronAPI?.watch
                ?.refresh?.()
                .then((res) => {
                  setWatchStaleHours(0);
                  notify(`刷新完成：${res.requests} 次请求 · 命中 ${res.updated}`);
                })
                .catch(() => notify('刷新失败，稍后再试'));
            },
          })}
        />

        <main id="main-content" tabIndex={-1} className={page === 'search' ? 'main-search' : undefined}>
          {page === 'today' && <TodayPage notify={notify} />}
          {page === 'search' && <PlatformsPage notify={notify} />}
          {page === 'watch' && <WatchPage notify={notify} />}
          {page === 'costing' && <CostingPage notify={notify} />}
          {page === 'promo' && <PromoPage notify={notify} />}
          {page === 'settings' && <SettingsPage notify={notify} />}
          {page === 'compare' && <ComparePage notify={notify} />}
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
