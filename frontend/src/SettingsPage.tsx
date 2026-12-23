import { useCallback, useEffect, useState } from 'react';
import { Power, RefreshCw, FolderOpen, HardDriveDownload } from 'lucide-react';
import { Badge, PageHeading, Platform } from './components';
import { LogsPage } from './LogsPage';
import { errorLine } from './errorText';
import { UpdatePill } from './UpdatePill';
import { QuotaCard } from './QuotaCard';
import type { ElectronPlatformStatus } from './domain';

/**
 * 设置页（减法后）：平台账号、平台配额、数据备份、程序维护、运行日志。
 * 关注清单定时刷新已下线。
 */
export function SettingsPage({ notify }: { notify: (msg: string) => void }) {
  const [platforms, setPlatforms] = useState<ElectronPlatformStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [auditing, setAuditing] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const buildTime = __BUILD_TIME__;
  const [appInfo, setAppInfo] = useState<{ dev: boolean; uptimeSeconds: number } | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const list = await window.electronAPI?.getAllPlatforms?.();
      if (list) setPlatforms(list);
      const info = await window.electronAPI?.appInfo?.();
      if (info) setAppInfo({ dev: info.dev, uptimeSeconds: info.uptimeSeconds });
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

  return (
    <div className="page">
      <PageHeading
        eyebrow="SETTINGS"
        title="设置"
        description="平台账号、数据与程序维护都在这里；主界面只在出问题时露一条提示。"
        action={
          <button className="button secondary small" onClick={() => void loadStatus()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> 刷新状态
          </button>
        }
      />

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
                <span style={{ fontSize: 12, color: '#8a8b9c' }}>Cookie {p.cookieCount}</span>
                <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
                {p.needLogin && p.loggedIn !== true && (
                  <button
                    className="btn ghost xs"
                    title="在内置视窗里登录"
                    onClick={() => void window.electronAPI?.openPlatformWindow?.(p.id)}
                  >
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

      <QuotaCard notify={notify} />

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
            <Power size={13} /> 重启核心
          </button>
          <button className="button ghost small" onClick={() => void handleAudit('')} disabled={auditing}>
            环境自检
          </button>
          <UpdatePill notify={notify} />
          <span style={{ fontSize: 11.5, color: '#a0a1ad', marginLeft: 'auto' }}>
            {appVersion ? `v${appVersion}` : ''}
            {buildTime ? ` · 构建 ${buildTime}` : ''}
          </span>
        </div>
        <div style={{ marginTop: 10, fontSize: 11.5, color: '#a0a1ad', lineHeight: 1.8 }}>
          <div>界面口径：可比价参与最低价，到手价单独显示，区间价不参与；采样不足不下结论。</div>
        </div>
      </section>

      <LogsPage notify={notify} />
    </div>
  );
}
