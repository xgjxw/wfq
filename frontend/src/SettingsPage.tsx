import { useCallback, useEffect, useState } from 'react';
import { Power, RefreshCw, ShieldCheck, FolderOpen, HardDriveDownload } from 'lucide-react';
import { Badge, Notice, PageHeading, Platform } from './components';
import { LogsPage } from './LogsPage';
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
      notify('自检失败：' + (e as Error).message);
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
      notify('导出失败：' + (e as Error).message);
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
      notify('恢复失败：' + (e as Error).message);
    }
  }, [notify]);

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
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <Platform name={p.id} />
                <Badge tone={p.loggedIn === true ? 'green' : p.needLogin ? 'amber' : 'neutral'}>
                  {p.loggedIn === true ? '已登录' : p.needLogin ? '待登录' : '免登录'}
                </Badge>
                <span style={{ fontSize: 11.5, color: '#a0a1ad' }}>Cookie {p.cookieCount}</span>
                {/* 只有「需要登录且确实没登上」才给去登录；已登录不再显示这个按钮，
                    否则会出现「已登录 + 去登录」并存的矛盾状态 */}
                {p.needLogin && p.loggedIn !== true && (
                  <button className="button primary small" style={{ fontSize: 11.5 }} onClick={() => void window.electronAPI?.openPlatformWindow?.(p.id)}>
                    去登录
                  </button>
                )}
                {p.needLogin && p.loggedIn === true && (
                  <button
                    className="button ghost small"
                    style={{ fontSize: 11.5, color: '#8a8b9c' }}
                    title="换账号或登录态过期时用"
                    onClick={() => void window.electronAPI?.openPlatformWindow?.(p.id)}
                  >
                    重新登录
                  </button>
                )}
                <button
                  className="button ghost small"
                  style={{ fontSize: 11.5, color: '#a0a1ad' }}
                  title="对这一个平台做一次指纹自检（隔离沙箱，不联网）"
                  onClick={() => void handleAudit(p.id)}
                  disabled={auditing}
                >
                  自检
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 刷新节奏 */}
      <section className="card" style={{ padding: 16, marginBottom: 14 }}>
        <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>刷新节奏</h3>
        <p style={{ margin: '0 0 12px', fontSize: 12, color: '#8a8b9c' }}>
          默认「只在你点的时候刷」。打开每日刷新后，客户端运行时每天自动刷一次关注清单（**客户端关着就不刷，不注册系统计划任务**）。
        </p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={dailyRefresh} onChange={(e) => void toggleDaily(e.target.checked)} />
          每天自动刷新一次关注清单
          {dailyLastRun && (
            <span style={{ fontSize: 11.5, color: '#a0a1ad' }}>
              上次 {new Date(dailyLastRun).toLocaleString()}
            </span>
          )}
        </label>
        <div style={{ marginTop: 10, fontSize: 11.5, color: '#a0a1ad' }}>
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
