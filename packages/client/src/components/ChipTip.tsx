import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFmt } from '../format';

/** How long the label stays after a tap on a touch screen. */
const TAP_MS = 2500;

interface Tip {
  value: number;
  count: number;
  x: number;
  y: number;
}

/**
 * Point at a stack of chips on the table (or tap it on a touch screen) to see what one of its chips
 * is worth and what the stack adds up to. One label for every stack: they say what they hold in
 * data-value and data-count (ChipPile).
 */
export function ChipTip() {
  const fmt = useFmt();
  const [tip, setTip] = useState<Tip | null>(null);

  useEffect(() => {
    let over: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Reads the stack again each time: it can grow, move or be swept away under the pointer.
    const read = () => {
      const value = Number(over?.dataset.value);
      const count = Number(over?.dataset.count);
      if (!over?.isConnected || !value || !count) {
        over = null;
        setTip(null);
        return;
      }
      const r = over.getBoundingClientRect();
      const x = Math.max(80, Math.min(window.innerWidth - 80, r.left + r.width / 2));
      const y = r.top;
      setTip((t) => (t && t.value === value && t.count === count && t.x === x && t.y === y ? t : { value, count, x, y }));
    };
    const hide = () => {
      over = null;
      read();
    };
    const show = (e: PointerEvent) => {
      over = e.target instanceof Element ? e.target.closest<HTMLElement>('.chip-column[data-value]') : null;
      clearTimeout(timer);
      read();
      if (over && e.pointerType !== 'mouse') timer = setTimeout(hide, TAP_MS);
    };
    const onOver = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') show(e);
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') show(e);
    };
    const poll = setInterval(() => over && read(), 200);
    const page = document.documentElement;
    window.addEventListener('pointerover', onOver);
    window.addEventListener('pointerdown', onDown);
    page.addEventListener('mouseleave', hide);
    return () => {
      clearInterval(poll);
      clearTimeout(timer);
      window.removeEventListener('pointerover', onOver);
      window.removeEventListener('pointerdown', onDown);
      page.removeEventListener('mouseleave', hide);
    };
  }, []);

  if (!tip) return null;
  return createPortal(
    <div className="chip-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
      {tip.count} × {fmt(tip.value)} <b>{fmt(tip.count * tip.value)}</b>
    </div>,
    document.body,
  );
}
