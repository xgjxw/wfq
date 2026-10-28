import { useCallback, useEffect, useRef, useState } from 'react';
import { CloudDownload, Loader2, RefreshCcw, RotateCcw, Undo2 } from 'lucide-react';
import type { FrontendUpdateCheck, FrontendUpdateStatus } from './domain';

/**
 * 前端热更新提示条
 *
 * 只在真有新版时占位置；没配置更新源或已是最新时不打扰（鼠标悬停能看状态）。
 * 「更新」做的事：主进程下载 → 校验 sha256 → 原子替换 → 重新加载窗口，
 * 不重启进程、不影响登录态与队列。
 */
export function UpdatePill({ notify }: { notify: (msg: string) => void }) {
  const [status, setStatus] = useState<FrontendUpdateStatus | null>(null);
  const [available, setAvailable] = useState<FrontendUpdateCheck | null>(null);
  const [busy, setBusy] = useState<'' | 'checking' | 'applying'>('');
  const [stage, setStage] = useState('');
  const mounted = useRef(true);

  const loadStatus = useCallback(async () => {
    const next = await window.electronAPI?.updates?.status?.();
    if (mounted.current && next) setStatus(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void loadStatus();
    const offAvailable = window.electronAPI?.updates?.onAvailable?.((info) => {
      if (mounted.current) setAvailable(info);
    });
    const offStage = window.electronAPI?.updates?.onStage?.(({ stage: s }) => {
      if (mounted.current) {
        setStage(
          s === 'download' ? '下载中…' : s === 'extract' ? '校验并解压…' : s === 'activate' ? '切换版本…' : s
        );
      }
    });
    return () => {
      mounted.current = false;
      offAvailable?.();
      offStage?.();
    };
  }, [loadStatus]);

  const check = useCallback(async () => {
    if (busy) return;
    setBusy('checking');
    try {
      const r = await window.electronAPI?.updates?.check?.();
      if (!r) {
        notify('当前不在客户端里，无法检查更新');
        return;
      }
      if (!r.configured) {
        notify(`未配置更新源：在 ${r.source || '用户目录'} 里填 source（data/update.json）`);
        return;
      }
      setAvailable(r.available ? r : null);
      notify(r.message || (r.available ? '发现新版本' : '已是最新'));
    } finally {
      setBusy('');
      await loadStatus();
    }
  }, [busy, loadStatus, notify]);

  const apply = useCallback(async () => {
    if (busy) return;
    setBusy('applying');
    setStage('准备中…');
    try {
      const r = await window.electronAPI?.updates?.apply?.();
      if (!r) {
        notify('当前不在客户端里，无法更新');
        return;
      }
      notify(r.message || (r.ok ? '前端已更新' : '更新失败'));
      if (r.ok) setAvailable(null);
    } finally {
      setBusy('');
      setStage('');
      await loadStatus();
    }
  }, [busy, loadStatus, notify]);

  const rollback = useCallback(async () => {
    const r = await window.electronAPI?.updates?.rollback?.();
    if (!r) return;
    notify(r.message);
    await loadStatus();
  }, [loadStatus, notify]);

  if (!window.electronAPI?.updates) return null;

  const versionText = status?.local?.version
    ? `v${status.local.version}`
    : status?.local
      ? '本机构建'
      : '';
  const hotActive = Boolean(status?.hot);

  if (busy === 'applying') {
    return (
      <span style={pill('#f3f1ff', '#e2ddff', '#4b3fd0')}>
        <Loader2 size={13} className="spin" /> {stage || '更新中…'}
      </span>
    );
  }

  if (available?.available) {
    const label = shortTime(available.remote?.builtAt) || (available.remote?.version ? `v${available.remote.version}` : '新版');
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <button
          type="button"
          onClick={() => void apply()}
          title={available.remote?.notes || `下载并切换到 ${available.remote?.builtAt || '新版本'}（不重启进程）`}
          style={{
            ...pill('#eef4ff', '#c7dbff', '#1d4ed8'),
            cursor: 'pointer',
            fontWeight: 600,
          }}
        >
          <CloudDownload size={13} /> 前端更新 · {label}
        </button>
        <button
          type="button"
          onClick={() => setAvailable(null)}
          title="这次先不更新"
          style={{ ...pill('transparent', 'transparent', '#8a8b9c'), cursor: 'pointer' }}
        >
          忽略
        </button>
      </span>
    );
  }

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <button
        type="button"
        onClick={() => void check()}
        disabled={busy === 'checking'}
        title={
          status && !status.configured
            ? `未配置更新源。可在 ${status.configPath} 里写 source（http(s) 地址或局域网目录）`
            : `检查前端更新${status?.source ? `（源：${status.source}）` : ''}${versionText ? `，当前 ${versionText}` : ''}${status?.local?.builtAt ? `（${shortTime(status.local.builtAt)} 构建）` : ''}`
        }
        style={{ ...pill('transparent', 'transparent', '#8a8b9c'), cursor: 'pointer' }}
      >
        <RefreshCcw size={12} className={busy === 'checking' ? 'spin' : ''} />
        {status && !status.configured ? '未配置更新' : '检查更新'}
      </button>
      {hotActive && (
        <button
          type="button"
          onClick={() => void rollback()}
          title="回滚到上一版前端（热更新才有的能力，随包版本无法回滚）"
          style={{ ...pill('transparent', 'transparent', '#b8b9c6'), cursor: 'pointer' }}
        >
          <Undo2 size={12} />
        </button>
      )}
    </span>
  );
}

function pill(bg: string, border: string, color: string): React.CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    padding: '4px 9px',
    borderRadius: 7,
    fontSize: 11.5,
    background: bg,
    border: `1px solid ${border}`,
    color,
    whiteSpace: 'nowrap',
  };
}

/** 构建时间 → 08-28 14:20（前端每次改动 semver 不变，用时间更实在） */
function shortTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 供别处复用（如「刷新页面」旁的图标按钮） */
export const UpdateIcons = { RotateCcw };
