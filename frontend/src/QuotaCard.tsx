import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, SlidersHorizontal } from 'lucide-react';
import { Badge, Platform } from './components';
import { errorLine } from './errorText';
import type { QuotaKind, QuotaLimits, QuotaRow, QuotaSnapshot } from './domain';

const KINDS: { id: QuotaKind; label: string }[] = [
  { id: 'search', label: '搜索' },
  { id: 'detail', label: '详情' },
];

const mins = (s: number) => Math.max(1, Math.ceil(s / 60));

function statusOf(row?: QuotaRow): { tone: string; text: string } {
  if (!row) return { tone: 'neutral', text: '—' };
  if (row.remaining <= 0) return { tone: 'red', text: `已用完，约 ${mins(row.resetInSeconds)} 分钟后恢复` };
  if (row.degraded) {
    return { tone: 'amber', text: `刚被验证拦过，上限暂降到 ${row.limit}，${mins(row.degradedForSeconds || 0)} 分钟后回到 ${row.baseLimit}` };
  }
  if (row.remaining <= 1) return { tone: 'amber', text: '快用完' };
  return { tone: 'green', text: '正常' };
}

/**
 * 平台配额：查看本小时用量，调整每小时上限。
 * 计数和上限都在主进程 quota.cjs，这里只展示和提交。
 */
export function QuotaCard({ notify }: { notify: (msg: string) => void }) {
  const [snap, setSnap] = useState<QuotaSnapshot | null>(null);
  const [limits, setLimits] = useState<QuotaLimits | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, Record<QuotaKind, string>>>({});
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const api = window.electronAPI?.quota;
    try {
      const [s, l] = await Promise.all([api?.snapshot?.(), api?.limits?.()]);
      if (s) setSnap(s as QuotaSnapshot);
      if (l) setLimits(l);
    } catch (e) {
      notify(errorLine(e));
    }
  }, [notify]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30000);
    return () => window.clearInterval(t);
  }, [load]);

  const startEdit = () => {
    if (!limits) return;
    const next: Record<string, Record<QuotaKind, string>> = {};
    for (const [id, row] of Object.entries(limits.effective)) {
      next[id] = { search: String(row.search), detail: String(row.detail) };
    }
    setDraft(next);
    setEditing(true);
  };

  const save = async () => {
    if (!limits) return;
    const patch: Record<string, Partial<Record<QuotaKind, number | null>>> = {};
    for (const [id, row] of Object.entries(draft)) {
      for (const k of KINDS) {
        const raw = row[k.id].trim();
        const n = Number(raw);
        if (!raw || !Number.isInteger(n) || n < limits.min || n > limits.max) {
          notify(`${id} ${k.label}上限要填 ${limits.min}~${limits.max} 的整数`);
          return;
        }
        if (n !== limits.effective[id]?.[k.id]) (patch[id] ||= {})[k.id] = n;
      }
    }
    if (!Object.keys(patch).length) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      const l = await window.electronAPI?.quota?.setLimits?.(patch);
      if (l) setLimits(l);
      setEditing(false);
      notify('配额上限已保存，立即生效');
      await load();
    } catch (e) {
      notify(errorLine(e));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    if (!window.confirm('把所有平台的每小时上限恢复成默认值？')) return;
    setSaving(true);
    try {
      const l = await window.electronAPI?.quota?.resetLimits?.();
      if (l) setLimits(l);
      setEditing(false);
      notify('配额上限已恢复默认');
      await load();
    } catch (e) {
      notify(errorLine(e));
    } finally {
      setSaving(false);
    }
  };

  const platformIds = limits ? Object.keys(limits.effective) : Object.keys(snap || {});
  const customized = limits ? Object.keys(limits.overrides).length > 0 : false;
  const sharePct = limits ? Math.round(limits.backgroundShare * 100) : 40;

  return (
    <section id="settings-quota" className="card" style={{ padding: 16, marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <h3 style={{ margin: 0, fontSize: 14 }}>平台配额</h3>
        {customized && <Badge tone="purple">已自定义</Badge>}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
          <button className="btn ghost xs" onClick={() => void load()} title="重新读取本小时用量">
            <RefreshCw size={12} /> 刷新
          </button>
          {!editing && (
            <button className="btn ghost xs" onClick={startEdit} disabled={!limits}>
              <SlidersHorizontal size={12} /> 调整上限
            </button>
          )}
        </span>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 12, color: '#8a8b9c', lineHeight: 1.7 }}>
        按「每小时请求次数」限流（滚动 1 小时），平台风控只看次数、加大间隔没用。被人机验证拦过后 30 分钟内上限自动降到 40%；
        后台任务最多用 {sharePct}%，其余留给你手动搜索。
      </p>

      {!snap && !limits ? (
        <div style={{ fontSize: 12.5, color: '#8a8b9c' }}>读取中…</div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
          <thead>
            <tr style={{ color: '#8a8b9c', textAlign: 'left' }}>
              <th style={{ padding: '4px 6px', fontWeight: 500 }}>平台</th>
              {KINDS.map((k) => (
                <th key={k.id} style={{ padding: '4px 6px', fontWeight: 500 }}>
                  {editing ? `${k.label}上限 / 小时` : `${k.label} 已用 / 上限`}
                </th>
              ))}
              {!editing && <th style={{ padding: '4px 6px', fontWeight: 500 }}>状态</th>}
            </tr>
          </thead>
          <tbody>
            {platformIds.map((id) => {
              const q = snap?.[id];
              const st = statusOf(q?.search?.remaining === 0 ? q.search : q?.detail?.remaining === 0 ? q.detail : q?.search);
              return (
                <tr key={id} style={{ borderTop: '1px solid var(--line-soft)' }}>
                  <td style={{ padding: '6px' }}><Platform name={id} /></td>
                  {KINDS.map((k) => {
                    const row = q?.[k.id];
                    const def = limits?.defaults[id]?.[k.id];
                    const custom = limits?.overrides[id]?.[k.id] != null;
                    if (editing) {
                      return (
                        <td key={k.id} style={{ padding: '6px' }}>
                          <input
                            type="number"
                            min={limits?.min}
                            max={limits?.max}
                            value={draft[id]?.[k.id] ?? ''}
                            onChange={(e) => setDraft((d) => ({ ...d, [id]: { ...d[id], [k.id]: e.target.value } }))}
                            style={{ width: 72, padding: '3px 6px' }}
                          />
                          <span style={{ marginLeft: 6, fontSize: 11.5, color: '#a0a1ad' }}>默认 {def}</span>
                        </td>
                      );
                    }
                    return (
                      <td key={k.id} style={{ padding: '6px', fontVariantNumeric: 'tabular-nums' }}>
                        {row ? `${row.used} / ${row.limit}` : '—'}
                        {custom && (
                          <span style={{ marginLeft: 4, fontSize: 11, color: '#7d6bf5' }} title={`默认 ${def}`}>*</span>
                        )}
                      </td>
                    );
                  })}
                  {!editing && (
                    <td style={{ padding: '6px' }}>
                      <Badge tone={st.tone}>{st.text}</Badge>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {editing && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, color: '#b4690e', marginBottom: 8, lineHeight: 1.7 }}>
            调高上限更容易触发人机验证；1688 实测一小时累计约 30 次后会开始返回空页，建议不要超过 20。
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="button primary small" onClick={() => void save()} disabled={saving}>保存</button>
            <button className="button ghost small" onClick={() => setEditing(false)} disabled={saving}>取消</button>
            <button className="button ghost small" onClick={() => void reset()} disabled={saving || !customized} style={{ marginLeft: 'auto' }}>
              全部恢复默认
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
