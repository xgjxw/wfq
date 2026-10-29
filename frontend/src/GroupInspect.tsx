import { useState } from 'react';
import { ExternalLink, Star, StarOff } from 'lucide-react';
import { Modal, Platform } from './components';
import type { ShapedItem } from './domain';
import { unitPrice } from './resultFormat';

/**
 * 同款组「看图核对」（docs/32 §5.2「待确认」的出口）
 *
 * 为什么必须有这个：实测存在「标题一模一样、主图完全不同」的商品（G19），
 * 标题相同 ≠ 同款。缺主图指纹的老数据只能靠人看图判断，所以这里把大图并排摆出来。
 */
export function GroupInspect({
  items,
  title,
  onClose,
  watchedKeys,
  onToggleWatch,
  onOpenInApp,
  onJudge,
}: {
  items: ShapedItem[];
  title: string;
  onClose: () => void;
  watchedKeys: Set<string>;
  onToggleWatch: (item: ShapedItem) => void;
  onOpenInApp: (item: ShapedItem) => void;
  /** 直接写 matches.json：是同款 / 不是同款（V3.2 #8），组头据此立刻更新 */
  onJudge?: (item: ShapedItem, same: boolean) => void;
}) {
  const [zoom, setZoom] = useState<string | null>(null);
  const [judged, setJudged] = useState<Record<string, boolean>>({});

  return (
    <Modal title="看图核对是否同款" subtitle={title} onClose={onClose} wide>
      <div className="modal-body">
      <div style={{ padding: '0 2px 8px', fontSize: 12.5, color: '#6b6c80', lineHeight: 1.7 }}>
        这些条目没有主图指纹（老数据），系统不敢直接判成同款。请对比主图与规格：
        <strong>图一样、规格一致才算同款</strong>；只是标题像，不算。
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 12 }}>
        {items.map((item, index) => {
          const unit = unitPrice(item);
          const key = `${item.platform}:${item.itemId}`;
          const watched = watchedKeys.has(key);
          return (
            <div key={key} style={{ border: '1px solid #eee', borderRadius: 12, padding: 10, background: '#fff' }}>
              <div
                style={{
                  width: '100%', height: 200, background: '#fafafc', borderRadius: 10,
                  display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
                  cursor: item.image ? 'zoom-in' : 'default',
                }}
                onClick={() => item.image && setZoom(item.image)}
              >
                {item.image ? (
                  <img src={item.image} alt="" referrerPolicy="no-referrer" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
                ) : (
                  <span style={{ fontSize: 12, color: '#b8b9c6' }}>无主图</span>
                )}
              </div>

              <div style={{ fontSize: 12.5, lineHeight: 1.5, marginTop: 8, maxHeight: 56, overflow: 'hidden' }} title={item.title}>
                {item.title}
              </div>

              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' }}>
                <Platform name={item.platform} />
                <strong style={{ fontSize: 14 }}>{typeof item.comparablePrice === 'number' ? `¥${item.comparablePrice.toFixed(2)}` : '价格未知'}</strong>
                {unit && <span style={{ fontSize: 11, color: '#4b3fd0' }}>≈ {unit.text}</span>}
              </div>

              {onJudge && index > 0 && (
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <button
                    className="btn xs"
                    style={{
                      fontSize: 11.5,
                      borderColor: judged[key] === true ? '#127a45' : undefined,
                      color: judged[key] === true ? '#127a45' : undefined,
                      fontWeight: judged[key] === true ? 700 : 400,
                    }}
                    onClick={() => {
                      setJudged((v) => ({ ...v, [key]: true }));
                      onJudge(item, true);
                    }}
                  >
                    是同款
                  </button>
                  <button
                    className="btn xs ghost"
                    style={{
                      fontSize: 11.5,
                      borderColor: judged[key] === false ? '#b3261e' : undefined,
                      color: judged[key] === false ? '#b3261e' : undefined,
                      fontWeight: judged[key] === false ? 700 : 400,
                    }}
                    onClick={() => {
                      setJudged((v) => ({ ...v, [key]: false }));
                      onJudge(item, false);
                    }}
                  >
                    不是同款
                  </button>
                </div>
              )}

              <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                {item.url && (
                  <button className="button ghost small" style={{ fontSize: 11.5 }} onClick={() => onOpenInApp(item)}>
                    <ExternalLink size={11} /> 打开
                  </button>
                )}
                <button className="button ghost small" style={{ fontSize: 11.5 }} onClick={() => onToggleWatch(item)}>
                  {watched ? <Star size={11} fill="#eab308" color="#eab308" /> : <StarOff size={11} />}
                  {watched ? '已关注' : '关注'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      </div>

      {zoom && (
        <div
          onClick={() => setZoom(null)}
          style={{
            position: 'fixed', inset: 0, zIndex: 500, background: 'rgba(16,16,24,0.8)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 32, cursor: 'zoom-out',
          }}
        >
          <img src={zoom} alt="" referrerPolicy="no-referrer" style={{ maxWidth: '92vw', maxHeight: '92vh', objectFit: 'contain', background: '#fff', borderRadius: 12 }} />
        </div>
      )}
    </Modal>
  );
}
