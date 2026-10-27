import { useCallback, useEffect, useState } from 'react';
import { Check, Database, Star, ThumbsDown, Trash2, X } from 'lucide-react';
import { platforms as platformMeta } from './domain';

/**
 * 人工确认库管理
 *
 * 确认/否决都存在 data/matches.json，货源存在 data/sources.json。
 * 之前只能通过「取消货源」间接清理，这里给它一个正经入口：
 * 看清自己确认过什么、哪条确认错了要撤、哪个货源不要了。
 */

interface MatchRecord {
  source_platform: string;
  source_item_id: string;
  target_platform: string;
  target_item_id: string;
  status: string;
  reason?: string;
  confirmed_at?: string;
  source_title?: string;
  target_title?: string;
}

interface SourceRecord {
  platform: string;
  itemId: string;
  title: string;
  url?: string;
  markedAt?: string;
}

const plat = (id: string) => platformMeta[id]?.label || id;

export function MatchManager({
  onChanged,
  onClose,
}: {
  onChanged: () => void;
  onClose: () => void;
}) {
  const [matches, setMatches] = useState<MatchRecord[]>([]);
  const [sources, setSources] = useState<SourceRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [onlyRejected, setOnlyRejected] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [m, s] = await Promise.all([
        window.electronAPI?.listMatches?.(),
        window.electronAPI?.listSources?.(),
      ]);
      const rows = Object.values((m?.store || {}) as Record<string, MatchRecord>);
      rows.sort((a, b) => String(b.confirmed_at || '').localeCompare(String(a.confirmed_at || '')));
      setMatches(rows);
      setSources((s?.items || []) as SourceRecord[]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const removePair = async (r: MatchRecord) => {
    await window.electronAPI?.removeMatch?.({
      sourcePlatform: r.source_platform,
      sourceItemId: r.source_item_id,
      targetPlatform: r.target_platform,
      targetItemId: r.target_item_id,
    });
    await load();
    onChanged();
  };

  const unmarkSource = async (s: SourceRecord) => {
    await window.electronAPI?.unmarkSource?.(s.platform, s.itemId);
    await load();
    onChanged();
  };

  const confirmed = matches.filter((r) => r.status === 'confirmed');
  const rejected = matches.filter((r) => r.status === 'rejected');
  const shown = onlyRejected ? rejected : matches;

  return (
    <div className="card" style={{ padding: 0, marginBottom: 16, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', borderBottom: '1px solid #f2f3f5', flexWrap: 'wrap' }}>
        <Database size={16} color="#7d6bf5" />
        <strong style={{ fontSize: 14 }}>人工确认库</strong>
        <span style={{ fontSize: 11.5, color: '#9a9bab' }}>
          确认过的同款会记住，下次遇到同样的 SKU 自动命中
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 10, alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: '#6b6c80' }}>
            货源 {sources.length} · 同款 {confirmed.length} · 否决 {rejected.length}
          </span>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#6b6c80' }}>
            <input type="checkbox" checked={onlyRejected} onChange={(e) => setOnlyRejected(e.target.checked)} />
            只看否决
          </label>
          <button className="button ghost small" onClick={onClose}><X size={14} /></button>
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 0.8fr) minmax(360px, 1.6fr)' }}>
        {/* 货源 */}
        <div style={{ borderRight: '1px solid #f2f3f5', maxHeight: 420, overflowY: 'auto' }}>
          <div style={{ padding: '7px 12px', fontSize: 11, color: '#9a9bab', background: '#fbfbfd' }}>
            已标货源 · {sources.length} 个
          </div>
          {sources.length === 0 && (
            <div style={{ padding: '16px 14px', fontSize: 12, color: '#9a9bab' }}>还没有货源标记。</div>
          )}
          {sources.map((s) => {
            const n = confirmed.filter(
              (r) => String(r.source_item_id) === String(s.itemId) && r.source_platform === s.platform
            ).length;
            return (
              <div key={`${s.platform}:${s.itemId}`} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 12px', borderTop: '1px solid #f7f7fa' }}>
                <Star size={13} color="#f0b429" fill="#f0b429" style={{ flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div title={s.title} style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.title || '（无标题）'}
                  </div>
                  <div style={{ fontSize: 11, color: '#9a9bab', marginTop: 2 }}>
                    {plat(s.platform)} · {s.platform}:{s.itemId} · 对比项 {n}
                  </div>
                </div>
                <button
                  title="取消货源（连带清掉它名下的确认记录）"
                  onClick={() => void unmarkSource(s)}
                  style={{ width: 26, height: 26, borderRadius: 7, border: '1px solid #f0b3ad', background: '#fff', color: '#b3261e', display: 'grid', placeItems: 'center', flexShrink: 0 }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            );
          })}
        </div>

        {/* 配对记录 */}
        <div style={{ maxHeight: 420, overflowY: 'auto' }}>
          <div style={{ padding: '7px 12px', fontSize: 11, color: '#9a9bab', background: '#fbfbfd' }}>
            配对记录 · {shown.length} 条
          </div>
          {loading && <div style={{ padding: 16, fontSize: 12, color: '#9a9bab' }}>读取中…</div>}
          {!loading && shown.length === 0 && (
            <div style={{ padding: 16, fontSize: 12, color: '#9a9bab' }}>还没有确认记录。</div>
          )}
          {shown.map((r) => {
            const isConfirmed = r.status === 'confirmed';
            const key = `${r.source_platform}:${r.source_item_id}→${r.target_platform}:${r.target_item_id}`;
            return (
              <div key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 12px', borderTop: '1px solid #f7f7fa' }}>
                <span
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 3, padding: '1px 6px', borderRadius: 5,
                    fontSize: 10.5, fontWeight: 600, flexShrink: 0,
                    color: isConfirmed ? '#0f5132' : '#b3261e',
                    background: isConfirmed ? '#d7f5e3' : '#fdecea',
                  }}
                >
                  {isConfirmed ? <Check size={10} /> : <ThumbsDown size={10} />}
                  {isConfirmed ? '同款' : '否决'}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div title={r.target_title} style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {r.target_title || `${r.target_platform}:${r.target_item_id}`}
                  </div>
                  <div style={{ fontSize: 11, color: '#9a9bab', marginTop: 2 }}>
                    {plat(r.source_platform)}:{r.source_item_id} → {plat(r.target_platform)}:{r.target_item_id}
                    {r.confirmed_at ? ` · ${new Date(r.confirmed_at).toLocaleString('zh-CN', { hour12: false })}` : ''}
                  </div>
                </div>
                <button
                  title="撤销这条记录"
                  onClick={() => void removePair(r)}
                  style={{ width: 26, height: 26, borderRadius: 7, border: '1px solid #e6e7ee', background: '#fff', color: '#8a8b9c', display: 'grid', placeItems: 'center', flexShrink: 0 }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
