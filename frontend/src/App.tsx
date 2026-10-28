import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Calculator, CalendarDays, CheckCircle2, ChevronRight, Home, Menu, MonitorCheck, Search, Settings, Star, X } from 'lucide-react';
import { BrandMark } from './BrandMark';
import { Badge, IconButton } from './components';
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
 * 导航（V2 迭代 2）：查价 / 关注 / 设置。
 * 「智能比价」不再占导航位 —— 从查价结果点「去比价」进入，旧地址 #compare 仍然直达。
 * 没做完的页面（今日 / 零货源测算 / 大促）先不显示。
 */
const navigation = [
  { id: 'today' as const, name: '今日', english: 'Today', icon: Home },
  { id: 'search' as const, name: '查价', english: 'Search', icon: Search },
  { id: 'watch' as const, name: '关注', english: 'Watch', icon: Star },
  { id: 'costing' as const, name: '测算', english: 'Costing', icon: Calculator },
  { id: 'promo' as const, name: '大促', english: 'Promo', icon: CalendarDays },
  // 「比价」按计划最终不占导航位（入口在查价结果上）；过渡期先留着，避免入口断掉
  { id: 'compare' as const, name: '比价', english: 'Compare', icon: ArrowLeftRight },
  { id: 'settings' as const, name: '设置', english: 'Settings', icon: Settings },
];

/** 可路由的页面：导航里的三个 + 隐藏的 compare */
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
  return 'today'; // 默认首页（§4 迭代6 第 1 条）
}

export default function App() {
  const [page, setPage] = useState<Page>(hashPage);
  const [mobileNav, setMobileNav] = useState(false);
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

  // 健康检查（§5.1）：核心是否落后、平台登录、验证拦截、配额、迁移失败
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const api = window.electronAPI;
        const info = await api?.appInfo?.();
        if (!alive) return;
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
          const fromSettings = st && (st as any).watch ? (st as any).watch.lastRefreshAt : null;
          // 兼容：老版本只把时间存在前端 localStorage，取两者里更近的那个，避免误报"太久没刷"
          const fromLocal = (() => {
            try {
              return localStorage.getItem('wfq.watch.lastRefresh');
            } catch {
              return null;
            }
          })();
          const candidates = [fromSettings, fromLocal]
            .filter(Boolean)
            .map((v) => new Date(v as string).getTime())
            .filter((t) => Number.isFinite(t));
          const lastMs = candidates.length ? Math.max(...candidates) : null;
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

  const active = navigation.find((n) => n.id === page) || { id: page, name: '智能比价', english: 'Compare', icon: MonitorCheck };

  return (
    <div className="app-shell">
      {mobileNav && <div className="nav-backdrop" onClick={() => setMobileNav(false)} />}
      <aside className={`sidebar ${mobileNav ? 'open' : ''}`}>
        <a href="#search" className="brand" onClick={() => go('search')}>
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
            {staleCore && (
              <span
                title="核心（core.cjs / main.cjs）还是启动时加载的旧代码"
                style={{ fontSize: 11.5, color: '#8a5a00', background: '#fff8e6', border: '1px solid #f2e0b0', borderRadius: 7, padding: '3px 8px' }}
              >
                核心待重启
              </span>
            )}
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

        <main id="main-content" tabIndex={-1}>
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
