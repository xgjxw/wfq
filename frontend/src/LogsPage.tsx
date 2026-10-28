import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Bug, Download, FolderOpen, Pause, Play, RefreshCw, Search, Trash2, XCircle, Info, ChevronDown } from 'lucide-react';
import { Badge, Notice, PageHeading } from './components';
import { errorLine } from './errorText';
import type { LogEntry, LogFilter } from './domain';

const LEVELS = [
  { id: '', label: '全部级别' },
  { id: 'debug', label: '调试 debug' },
  { id: 'info', label: '信息 info' },
  { id: 'warn', label: '警告 warn' },
  { id: 'error', label: '错误 error' },
];

const SCOPES = [
  { id: '', label: '全部作用域' },
  { id: 'engine', label: '拉取引擎' },
  { id: 'session', label: '会话/账号' },
  { id: 'app', label: '应用' },
  { id: 'ipc', label: '界面通信' },
];

const levelTone: Record<string, string> = {
  error: 'red',
  warn: 'amber',
  info: 'blue',
  debug: 'neutral',
};

const levelIcon: Record<string, typeof Info> = {
  error: XCircle,
  warn: AlertTriangle,
  info: Info,
  debug: Bug,
};

export function LogsPage({ notify }: { notify: (msg: string) => void }) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [level, setLevel] = useState('');
  const [scope, setScope] = useState('');
  const [platform, setPlatform] = useState('');
  const [keyword, setKeyword] = useState('');
  const [live, setLive] = useState(true);
  const [loading, setLoading] = useState(false);
  const [isDesktop, setIsDesktop] = useState(false);
  const [logPath, setLogPath] = useState<{ dir: string; file: string } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);

  const filter: LogFilter = useMemo(
    () => ({ level, scope, platform, limit: 800 }),
    [level, scope, platform]
  );

  const load = useCallback(async () => {
    if (!window.electronAPI?.logs) {
      setEntries([]);
      return;
    }
    setIsDesktop(true);
    setLoading(true);
    try {
      const rows = await window.electronAPI.logs.query(filter);
      setEntries(Array.isArray(rows) ? rows : []);
    } catch (err: any) {
      notify(errorLine(err));
    } finally {
      setLoading(false);
    }
  }, [filter, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  // 实时订阅：新日志直接插到最前，无需轮询
  useEffect(() => {
    if (!window.electronAPI?.logs?.onEntry) return;
    const off = window.electronAPI.logs.onEntry((entry) => {
      if (!live) return;
      if (level && entry.level !== level) {
        // 允许更高级别透出
        const rank: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };
        if ((rank[entry.level] || 0) < (rank[level] || 0)) return;
      }
      if (scope && entry.scope !== scope) return;
      if (platform && entry.platform !== platform) return;
      setEntries((prev) => [entry, ...prev].slice(0, 800));
    });
    return off;
  }, [live, level, scope, platform]);

  useEffect(() => {
    if (!window.electronAPI?.logs?.path) return;
    window.electronAPI.logs
      .path()
      .then((p) => setLogPath(p))
      .catch(() => setLogPath(null));
  }, []);

  const visible = useMemo(() => {
    if (!keyword.trim()) return entries;
    const q = keyword.trim().toLowerCase();
    return entries.filter(
      (e) =>
        e.message.toLowerCase().includes(q) ||
        e.action.toLowerCase().includes(q) ||
        JSON.stringify(e.detail || '').toLowerCase().includes(q)
    );
  }, [entries, keyword]);

  const counts = useMemo(() => {
    const c = { error: 0, warn: 0, info: 0, debug: 0 };
    for (const e of entries) {
      if (e.level in c) c[e.level as keyof typeof c] += 1;
    }
    return c;
  }, [entries]);

  const toggleDetail = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleClear = async () => {
    if (!window.electronAPI?.logs) return;
    const res = await window.electronAPI.logs.clear();
    setEntries([]);
    notify(`已清空内存日志 ${res.removed} 条（磁盘文件保留）`);
  };

  const handleOpenFolder = async () => {
    if (!window.electronAPI?.logs) {
      notify('仅桌面客户端支持打开日志目录');
      return;
    }
    const res = await window.electronAPI.logs.openFolder();
    if (res.ok) notify(`已打开日志目录：${res.path}`);
    else notify(`打开失败：${res.message}`);
  };

  const handleExport = () => {
    const text = visible
      .slice()
      .reverse()
      .map((e) => JSON.stringify(e))
      .join('\n');
    const blob = new Blob([text], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `望风起-运行日志-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.ndjson`;
    a.click();
    URL.revokeObjectURL(url);
    notify(`已导出当前视图 ${visible.length} 条日志`);
  };

  return (
    <div style={{ padding: '24px 32px' }}>
      <PageHeading
        eyebrow="OBSERVABILITY"
        title="运行日志"
        description="拉取、会话与异常事件的完整记录。每条日志带时间、级别、作用域、平台、动作与耗时，可筛选、可导出、可追溯。"
        action={
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <Badge tone={isDesktop ? 'green' : 'amber'}>
              {isDesktop ? '桌面客户端 · 可实时订阅' : 'Web 预览 · 无日志后端'}
            </Badge>
            <button className="button secondary small" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} />
              刷新
            </button>
          </div>
        }
      />

      {!isDesktop && (
        <div style={{ margin: '16px 0 20px 0' }}>
          <Notice tone="amber">
            当前是浏览器预览模式，没有主进程日志可读。请通过 <code>start_desktop.bat</code> 启动桌面客户端后查看。
          </Notice>
        </div>
      )}

      {/* 级别统计条 */}
      <div style={{ display: 'flex', gap: '10px', margin: '16px 0', flexWrap: 'wrap' }}>
        <button
          className={`button small ${level === '' ? 'primary' : 'secondary'}`}
          onClick={() => setLevel('')}
        >
          全部 {entries.length}
        </button>
        <button
          className={`button small ${level === 'error' ? 'primary' : 'secondary'}`}
          onClick={() => setLevel('error')}
        >
          <XCircle size={13} /> 错误 {counts.error}
        </button>
        <button
          className={`button small ${level === 'warn' ? 'primary' : 'secondary'}`}
          onClick={() => setLevel('warn')}
        >
          <AlertTriangle size={13} /> 警告 {counts.warn}
        </button>
        <button
          className={`button small ${level === 'info' ? 'primary' : 'secondary'}`}
          onClick={() => setLevel('info')}
        >
          <Info size={13} /> 信息 {counts.info}
        </button>
        <button
          className={`button small ${level === 'debug' ? 'primary' : 'secondary'}`}
          onClick={() => setLevel('debug')}
        >
          <Bug size={13} /> 调试 {counts.debug}
        </button>
      </div>

      {/* 筛选器 */}
      <div
        className="card"
        style={{ padding: '14px 16px', display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '16px' }}
      >
        <select value={scope} onChange={(e) => setScope(e.target.value)} className="input" style={{ padding: '6px 10px', border: '1px solid #ddd', borderRadius: '4px' }}>
          {SCOPES.map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
        </select>

        <select value={platform} onChange={(e) => setPlatform(e.target.value)} className="input" style={{ padding: '6px 10px', border: '1px solid #ddd', borderRadius: '4px' }}>
          <option value="">全部平台</option>
          <option value="1688">1688</option>
          <option value="gwdang">购物党</option>
          <option value="manmanbuy">慢慢买</option>
          <option value="taobao">淘宝</option>
        </select>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: '200px' }}>
          <Search size={14} color="#888" />
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索消息 / 动作 / 详情内容"
            className="input"
            style={{ flex: 1, padding: '6px 10px', border: '1px solid #ddd', borderRadius: '4px' }}
          />
          {keyword && (
            <button className="button ghost small" onClick={() => setKeyword('')}>
              <XCircle size={13} />
            </button>
          )}
        </div>

        <button
          className={`button small ${live ? 'primary' : 'secondary'}`}
          onClick={() => setLive((v) => !v)}
          title={live ? '暂停接收新日志' : '恢复接收新日志'}
        >
          {live ? <Pause size={13} /> : <Play size={13} />}
          {live ? '实时中' : '已暂停'}
        </button>

        <button className="button secondary small" onClick={handleExport} disabled={!visible.length}>
          <Download size={13} />
          导出
        </button>

        <button className="button secondary small" onClick={() => void handleOpenFolder()}>
          <FolderOpen size={13} />
          日志目录
        </button>

        <button className="button ghost small" onClick={() => void handleClear()}>
          <Trash2 size={13} />
          清空
        </button>
      </div>

      {logPath && (
        <p style={{ fontSize: '12px', color: '#888', margin: '0 0 12px 0' }}>
          落盘位置：<code>{logPath.file}</code>
        </p>
      )}

      {/* 日志列表 */}
      <div ref={listRef} className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {!visible.length ? (
          <div style={{ padding: '48px 24px', textAlign: 'center', color: '#999' }}>
            {loading ? '正在读取日志…' : isDesktop ? '当前筛选条件下没有日志。' : '桌面客户端启动后可查看日志。'}
          </div>
        ) : (
          <div style={{ maxHeight: '60vh', overflowY: 'auto' }}>
            {visible.map((e, idx) => {
              const Icon = levelIcon[e.level] || Info;
              const id = `${e.ts}-${idx}`;
              const open = expanded.has(id);
              return (
                <div
                  key={id}
                  style={{
                    borderBottom: '1px solid #f2f2f2',
                    padding: '10px 16px',
                    background: e.level === 'error' ? '#fff7f7' : e.level === 'warn' ? '#fffdf5' : '#fff',
                  }}
                >
                  <div
                    style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: e.detail ? 'pointer' : 'default' }}
                    onClick={() => e.detail != null && toggleDetail(id)}
                  >
                    <Icon
                      size={15}
                      color={e.level === 'error' ? '#d33' : e.level === 'warn' ? '#d99100' : e.level === 'info' ? '#397fc6' : '#999'}
                      style={{ marginTop: '2px', flexShrink: 0 }}
                    />
                    <span style={{ fontSize: '12px', color: '#999', fontFamily: 'ui-monospace, monospace', flexShrink: 0, width: '78px' }}>
                      {e.ts.slice(11, 19)}
                    </span>
                    <Badge tone={levelTone[e.level] || 'neutral'}>{e.level}</Badge>
                    <span style={{ fontSize: '12px', color: '#666', flexShrink: 0, width: '62px' }}>{e.scope}</span>
                    {e.platform && (
                      <span style={{ fontSize: '12px', color: '#666', flexShrink: 0, width: '76px' }}>{e.platform}</span>
                    )}
                    <span style={{ fontSize: '12px', color: '#888', fontFamily: 'ui-monospace, monospace', flexShrink: 0 }}>
                      {e.action}
                    </span>
                    <span style={{ fontSize: '13px', color: '#222', flex: 1, wordBreak: 'break-word' }}>
                      {e.message}
                    </span>
                    {typeof e.durationMs === 'number' && (
                      <span style={{ fontSize: '12px', color: '#aaa', flexShrink: 0 }}>{e.durationMs}ms</span>
                    )}
                    {e.detail != null && (
                      <ChevronDown
                        size={14}
                        color="#aaa"
                        style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s', flexShrink: 0 }}
                      />
                    )}
                  </div>
                  {open && e.detail != null && (
                    <pre
                      style={{
                        margin: '8px 0 0 25px',
                        padding: '10px 12px',
                        background: '#f7f8fa',
                        borderRadius: '5px',
                        fontSize: '12px',
                        lineHeight: 1.55,
                        color: '#444',
                        overflowX: 'auto',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                      }}
                    >
                      {JSON.stringify(e.detail, null, 2)}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
