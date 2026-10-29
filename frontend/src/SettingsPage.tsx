import { useCallback, useEffect, useState } from 'react';
import { Clock, Power, RefreshCw, ShieldCheck, FolderOpen, HardDriveDownload } from 'lucide-react';
import { Badge, Notice, PageHeading, Platform } from './components';
import { LogsPage } from './LogsPage';
import { errorLine } from './errorText';
import { UpdatePill } from './UpdatePill';
import type { ElectronPlatformStatus } from './domain';

/**
 * 设置页（V2 迭代 2 · P0）
 *
 * 原则（docs/32 §5.0）：技术信息降级。原来常驻顶栏的「刷新页面 / 重启核心 / 本地运行 / 环境自检」
 * 全部收到这里；主界面只在出问题时露一条（健康提示条，下一步接）。
 */
export function SettingsPage({ notify }: { notify: (msg: string) => void }) {
  const [platforms, setPlatforms] = useState<ElectronPlatformStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [auditing, setAuditing] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [dailyRefresh, setDailyRefresh] = useState<boolean>(() => localStorage.getItem('wfq.watch.daily') === '1');
  const [dailyLastRun, setDailyLastRun] = useState<string | null>(null);
  // 定时任务（任务形式）：一天里几个时间点
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleTimes, setScheduleTimes] = useState<string[]>(['09:00']);
  const [scheduleLastRun, setScheduleLastRun] = useState<string | null>(null);
  const [nextRunAt, setNextRunAt] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const buildTime = __BUILD_TIME__;
  const [appInfo, setAppInfo] = useState<{ dev: boolean; uptimeSeconds: number } | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const list = await window.electronAPI?.getAllPlatforms?.();
      if (list) setPlatforms(list);
      const info = await window.electronAPI?.appInfo?.();
      if (info) setAppInfo({ dev: info.dev, uptimeSeconds: info.uptimeSeconds });
      // 每日刷新开关以 data/settings.json 为准（桌面端没这个方法时退回 localStorage）
      const st = await window.electronAPI?.settings?.get?.();
      if (st) {
        setDailyRefresh(Boolean(st.dailyRefresh?.enabled));
        setDailyLastRun(st.dailyRefresh?.lastRunAt ?? null);
        const anySt = st as unknown as {
          watchSchedule?: { enabled: boolean; times: string[]; lastRuns?: Record<string, string> };
          watch?: { lastRefreshAt?: string | null };
        };
        const ws = anySt.watchSchedule;
        if (ws) {
          setScheduleEnabled(Boolean(ws.enabled));
          setScheduleTimes(Array.isArray(ws.times) && ws.times.length ? ws.times : ['09:00']);
          const runs = Object.values(ws.lastRuns || {});
          setScheduleLastRun(runs.length ? runs.sort().slice(-1)[0] : null);
        }
      }
      const nx = await window.electronAPI?.schedule?.next?.();
      if (nx?.next) setNextRunAt(nx.next);
      try {
        const v = await window.electronAPI?.appVersion?.();
        if (v) setAppVersion(v);
      } catch {
        /* 忽略 */
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleAudit = useCallback(async (platformId = '') => {
    setAuditing(true);
    try {
      const r = await window.electronAPI?.platformFingerprint?.(platformId);
      notify(r?.ok ? `环境自检通过（${r.durationMs ?? '?'}ms）` : `环境自检发现问题：${(r?.issues || []).slice(0, 2).join('；') || r?.message || '未知'}`);
    } catch (e) {
      notify(errorLine(e));
    } finally {
      setAuditing(false);
    }
  }, [notify]);

  const relaunch = useCallback(async () => {
    if (restarting) return;
    setRestarting(true);
    await window.electronAPI?.relaunchApp?.('settings');
  }, [restarting]);

  /** 数据备份：导出 zip / 从 zip 恢复（恢复前桌面端会自动备份当前数据） */
  const handleBackupExport = useCallback(async () => {
    try {
      const res = await window.electronAPI?.backup?.export?.();
      if (res?.canceled) return;
      if (res?.ok) notify(`已导出 ${res.files} 个文件 → ${res.file}`);
      else notify('导出失败：' + (res?.error || '未知错误'));
    } catch (e) {
      notify(errorLine(e));
    }
  }, [notify]);

  const handleBackupImport = useCallback(async () => {
    try {
      const first = await window.electronAPI?.backup?.import?.({});
      if (first?.canceled) return;
      // 二次确认：恢复会覆盖当前数据（桌面端会先自动备份到 data/_backup/pre-restore-*）
      if (first?.needConfirm) {
        const okConfirm = window.confirm(
          '恢复会用备份包覆盖当前数据。覆盖前会自动把当前数据备份到 data/_backup/pre-restore-*，出问题可以退回去。继续吗？'
        );
        if (!okConfirm) return;
        const res = await window.electronAPI?.backup?.import?.({ confirm: true });
        if (res?.ok) notify(`已恢复 ${res.restored} 个文件（恢复前的备份在 data/_backup 下）`);
        else notify('恢复失败：' + (res?.error || '未知错误'));
      }
    } catch (e) {
      notify(errorLine(e));
    }
  }, [notify]);

  /** 保存定时任务设置（开关 / 时间点） */
  const saveSchedule = useCallback(
    async (patch: { enabled?: boolean; times?: string[] }) => {
      try {
        await window.electronAPI?.settings?.update?.({
          watchSchedule: {
            ...(patch.enabled != null ? { enabled: patch.enabled } : {}),
            ...(patch.times ? { times: patch.times } : {}),
          },
        });
        const nx = await window.electronAPI?.schedule?.next?.();
        setNextRunAt(nx?.next || null);
      } catch (e) {
        notify(errorLine(e));
      }
    },
    [notify]
  );

  const toggleSchedule = useCallback(
    async (next: boolean) => {
      setScheduleEnabled(next);
      await saveSchedule({ enabled: next });
      notify(next ? '定时刷新已开启（客户端运行中，到点自动刷）' : '定时刷新已关闭');
    },
    [saveSchedule, notify]
  );

  const addScheduleTime = useCallback(async () => {
    const used = new Set(scheduleTimes);
    for (const t of ['09:00', '12:00', '18:00', '21:00']) {
      if (!used.has(t)) {
        const next = [...scheduleTimes, t].sort();
        setScheduleTimes(next);
        await saveSchedule({ times: next });
        return;
      }
    }
    notify('时间点已经够多了（最多 6 个），先删一个');
  }, [scheduleTimes, saveSchedule, notify]);

  const updateScheduleTime = useCallback(
    async (index: number, value: string) => {
      if (!/^\d{2}:\d{2}$/.test(value)) return;
      const next = scheduleTimes.map((t, i) => (i === index ? value : t)).sort();
      setScheduleTimes(next);
      await saveSchedule({ times: next });
    },
    [scheduleTimes, saveSchedule]
  );

  const removeScheduleTime = useCallback(
    async (index: number) => {
      const next = scheduleTimes.filter((_, i) => i !== index);
      setScheduleTimes(next);
      await saveSchedule({ times: next });
    },
    [scheduleTimes, saveSchedule]
  );

  const toggleDaily = async (next: boolean) => {
    setDailyRefresh(next);
    localStorage.setItem('wfq.watch.daily', next ? '1' : '0');
    try {
      const saved = await window.electronAPI?.settings?.update?.({ dailyRefresh: { enabled: next } });
      if (saved) setDailyLastRun(saved.dailyRefresh?.lastRunAt ?? null);
      notify(next ? '每日刷新已开启：客户端运行时每天刷一次关注（关掉客户端就不刷）' : '每日刷新已关闭');
    } catch (e) {
      notify('保存失败：' + (e as Error).message);
    }
  };

  return (
    <div className="page">
      <PageHeading
        eyebrow="SETTINGS"
        title="设置"
        description="平台账号、刷新节奏、数据与程序维护都在这里；主界面不再放技术开关。"
        action={
          <button className="button secondary small" onClick={() => void loadStatus()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> 刷新状态
          </button>
        }
      />

      {/* 平台账号 */}
      <section className="card" style={{ padding: 16, marginBottom: 14 }}>
        <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>平台账号</h3>
        <p style={{ margin: '0 0 12px', fontSize: 12, color: '#8a8b9c' }}>
          每个平台各自一份会话，互不影响。登录在平台自己的窗口里完成，本程序不保存密码。
        </p>
        {loading ? (
          <div style={{ fontSize: 12.5, color: '#8a8b9c' }}>读取中…</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {platforms.map((p) => (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '2px 0' }}>
                <Platform name={p.id} />
                <Badge tone={p.loggedIn === true ? 'green' : p.needLogin ? 'amber' : 'neutral'}>
                  {p.loggedIn === true ? '已登录' : p.needLogin ? '待登录' : '免登录'}
                </Badge>
                <span className="num" style={{ fontSize: 11.5, color: 'var(--ink-400)', width: 84 }}>Cookie {p.cookieCount}</span>
                {/* 只有「需要登录且确实没登上」才给去登录；已登录不再显示这个按钮，
                    否则会出现「已登录 + 去登录」并存的矛盾状态 */}
                <span className="row-actions" style={{ marginLeft: 'auto', minWidth: 168 }}>
                {p.needLogin && p.loggedIn !== true && (
                  <button className="btn primary xs" onClick={() => void window.electronAPI?.openPlatformWindow?.(p.id)}>
                    去登录
                  </button>
                )}
                {p.needLogin && p.loggedIn === true && (
                  <button
                    className="btn ghost xs"
                    title="换账号或登录态过期时用"
                    onClick={() => void window.electronAPI?.openPlatformWindow?.(p.id)}
                  >
                    重新登录
                  </button>
                )}
                <button
                  className="btn ghost xs"
                  title="对这一个平台做一次指纹自检（隔离沙箱，不联网）"
                  onClick={() => void handleAudit(p.id)}
                  disabled={auditing}
                >
                  自检
                </button>
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 刷新节奏 */}
      <section className="card" style={{ padding: 16, marginBottom: 14 }}>
        <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>刷新节奏</h3>
        <p style={{ margin: '0 0 12px', fontSize: 12, color: '#8a8b9c' }}>
          默认只在你点的时候刷。打开下面的定时任务后，**客户端运行中**每天到点自动刷一次关注清单
          （客户端关着就不刷，不注册系统计划任务）。
        </p>

        {/* 定时任务：一天里几个时间点 */}
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 10 }}>
          <input type="checkbox" checked={scheduleEnabled} onChange={(e) => void toggleSchedule(e.target.checked)} />
          定时刷新关注清单（任务形式）
        </label>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          {scheduleTimes.map((t, i) => (
            <span key={`${t}-${i}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: '#f6f5ff', border: '1px solid #e2ddff', borderRadius: 999, padding: '2px 8px 2px 10px', fontSize: 12.5 }}>
              <Clock size={12} />
              <input
                type="time"
                value={t}
                onChange={(e) => void updateScheduleTime(i, e.target.value)}
                style={{ border: 'none', background: 'transparent', fontSize: 12.5, width: 78 }}
              />
              <button
                type="button"
                onClick={() => void removeScheduleTime(i)}
                title="删掉这个时间点"
                style={{ border: 'none', background: 'none', cursor: 'pointer', color: '#a0a1ad', fontSize: 12 }}
              >
                ×
              </button>
            </span>
          ))}
          <button className="button ghost small" style={{ fontSize: 11.5 }} onClick={() => void addScheduleTime()}>
            + 加一个时间点
          </button>
        </div>

        <div style={{ fontSize: 11.5, color: '#a0a1ad', lineHeight: 1.9 }}>
          {scheduleEnabled && nextRunAt
            ? `下次自动刷新：${new Date(nextRunAt).toLocaleString()}`
            : scheduleEnabled
              ? '已开启：到点自动刷（需要客户端保持运行）'
              : '已关闭：只在你点「一键刷新」时刷'}
          {scheduleLastRun && `　· 上次自动跑：${new Date(scheduleLastRun).toLocaleString()}`}
          <br />
          建议关注清单控制在 30–50 个：1688 大约每 20 分钟只能请求 30 次，清单太大一轮会超过半小时。
        </div>
      </section>

      {/* 数据 */}
      <section className="card" style={{ padding: 16, marginBottom: 14 }}>
        <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>数据</h3>
        <p style={{ margin: '0 0 12px', fontSize: 12, color: '#8a8b9c' }}>
          所有数据都在 <code>%APPDATA%\wangfengqi-desktop\data</code>，重装与前端热替换都不会动它；迁移前会自动备份到 <code>_backup\</code>。
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="button ghost small" onClick={() => void window.electronAPI?.logs?.openFolder?.()}>
            <FolderOpen size={13} /> 打开数据目录
          </button>
          <button className="button ghost small" onClick={() => void handleBackupExport()} title="把整个 data 目录打成 zip（不含 logs / _backup）">
            <HardDriveDownload size={13} /> 导出备份
          </button>
          <button className="button ghost small" onClick={() => void handleBackupImport()} title="导入前会自动备份当前数据">
            <FolderOpen size={13} /> 从备份恢复
          </button>
        </div>
      </section>

      {/* 程序 */}
      <section className="card" style={{ padding: 16, marginBottom: 14 }}>
        <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>程序</h3>
        <p style={{ margin: '0 0 12px', fontSize: 12, color: '#8a8b9c' }}>
          改了核心（core.cjs / main.cjs）必须重启才生效；只改了前端的用「刷新页面」就够。
          {appInfo ? ` 当前已运行 ${Math.round(appInfo.uptimeSeconds / 60)} 分钟。` : ''}
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button className="button ghost small" onClick={() => window.location.reload()}>
            <RefreshCw size={13} /> 刷新页面
          </button>
          <button className="button ghost small" onClick={() => void relaunch()} disabled={restarting}>
            <Power size={13} /> {restarting ? '重启中…' : '重启核心'}
          </button>
          <button className="button ghost small" onClick={() => void handleAudit()} disabled={auditing}>
            <ShieldCheck size={13} className={auditing ? 'spin' : ''} /> 环境自检
          </button>
          <UpdatePill notify={notify} />
        </div>
      </section>

      {/* 关于：版本与构建信息（页脚那里只留版本号） */}
      <section className="card" style={{ padding: 16, marginBottom: 14 }}>
        <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>关于</h3>
        <div style={{ fontSize: 12, color: '#8a8b9c', lineHeight: 2 }}>
          <div>
            版本 <strong className="num" style={{ color: '#1b1b26' }}>{appVersion || '—'}</strong>
            {buildTime && <span>　·　前端构建 {buildTime}</span>}
          </div>
          <div>
            数据目录 <code>%APPDATA%\wangfengqi-desktop\data</code>（点上面「打开数据目录」可直接跳过去）
          </div>
          <div>界面口径：可比价参与最低价，到手价单独显示，区间价不参与；采样不足不下结论。</div>
        </div>
      </section>

      {/* 运行日志（并入设置，§4 迭代2 第 4 条） */}
      <section className="card" style={{ padding: 16 }}>
        <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>运行日志</h3>
        <LogsPage notify={notify} />
      </section>

      <Notice>
        健康提示条（登录失效 / 验证拦截 / 配额用完 / 核心待重启 / 迁移失败）下一步接进来，
        现在这些信息分散在上面几块里。
      </Notice>
    </div>
  );
}
