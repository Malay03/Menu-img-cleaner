import { useEffect, useRef, useState } from 'react';
import type { Item } from '../lib/csv';
import { Icon } from './Icon';

/** Full-screen before/after viewer with a draggable divider and prev/next navigation. */
export function Compare({ items, current, onChange, onClose, onToggle }: {
  items: Item[]; current: number; onChange: (idx: number) => void; onClose: () => void; onToggle: (it: Item) => void;
}) {
  const pos = items.findIndex(i => i.idx === current);
  const it = items[pos];
  const [split, setSplit] = useState(50);
  const [, force] = useState(0);
  const frame = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const go = (d: number) => { if (items.length) onChange(items[(pos + d + items.length) % items.length].idx); };

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
    };
    window.addEventListener('keydown', h);
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', h); document.body.style.overflow = ''; };
  });

  useEffect(() => { setSplit(50); }, [current]);

  if (!it) return null;
  if (!it.fullBefore && it.original) it.fullBefore = URL.createObjectURL(it.original);
  if (!it.fullAfter && it.output) it.fullAfter = URL.createObjectURL(it.output);
  const removed = it.status === 'removed';
  const after = it.keepOriginal ? it.fullBefore : it.fullAfter;

  const move = (clientX: number) => {
    const r = frame.current?.getBoundingClientRect();
    if (!r) return;
    setSplit(Math.min(100, Math.max(0, ((clientX - r.left) / r.width) * 100)));
  };

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label={`Compare ${it.name}`} onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal-bar">
        <div>
          <b>{it.name}</b>
          <span className="muted"> · {pos + 1} of {items.length}</span>
        </div>
        <div className="modal-actions">
          {removed && (
            <label className="switch dark">
              <input type="checkbox" checked={it.keepOriginal} onChange={async () => { await onToggle(it); force(x => x + 1); }} />
              <span className="track"><span /></span>
              <span className="switch-label">Use original photo</span>
            </label>
          )}
          <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
        </div>
      </div>

      <button className="nav prev" onClick={() => go(-1)} aria-label="Previous photo"><Icon name="chevron-left" /></button>
      <button className="nav next" onClick={() => go(1)} aria-label="Next photo"><Icon name="chevron-right" /></button>

      <div className="stage" onClick={e => e.target === e.currentTarget && onClose()}>
        {removed ? (
          <div
            className="compare" ref={frame}
            onPointerDown={e => { dragging.current = true; (e.target as HTMLElement).setPointerCapture?.(e.pointerId); move(e.clientX); }}
            onPointerMove={e => dragging.current && move(e.clientX)}
            onPointerUp={() => { dragging.current = false; }}
          >
            <img src={after} alt={`${it.name} after`} draggable={false} />
            <img src={it.fullBefore} alt={`${it.name} before`} draggable={false} className="before" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }} />
            <div className="divider" style={{ left: `${split}%` }}><span><Icon name="drag" /></span></div>
            <span className="corner left">Before</span>
            <span className="corner right">{it.keepOriginal ? 'Original (kept)' : 'After'}</span>
          </div>
        ) : (
          <div className="compare single">
            <img src={it.fullAfter} alt={it.name} draggable={false} />
            <span className="corner left">No box found · unchanged</span>
          </div>
        )}
      </div>
      <p className="modal-hint">{removed ? 'Drag the slider to compare · ← → to move between photos · Esc to close' : '← → to move between photos · Esc to close'}</p>
    </div>
  );
}
