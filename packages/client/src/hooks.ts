import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Pixel size of an element, kept current with a ResizeObserver. */
export function useElementSize(ref: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/** A number that eases toward its target value instead of jumping, optionally after a delay. */
export function useAnimatedNumber(target: number, durationMs = 550, delayMs = 0): number {
  const [value, setValue] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const start = performance.now() + delayMs;
    const origin = from.current;
    if (origin === target) return;
    let raf = 0;
    const step = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - start) / durationMs));
      const eased = 1 - Math.pow(1 - t, 3);
      const v = Math.round(origin + (target - origin) * eased);
      from.current = v;
      setValue(v);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs, delayMs]);
  return value;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return matches;
}

export const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A quick squash-and-settle on an element, e.g. when chips land on it. */
export function bump(el: Element | null | undefined, delayMs = 0, strength = 0.1) {
  if (!el || prefersReducedMotion()) return;
  el.animate(
    [{ scale: '1' }, { scale: `${1 + strength}`, offset: 0.35 }, { scale: `${1 - strength * 0.3}`, offset: 0.7 }, { scale: '1' }],
    { duration: 380, delay: delayMs, easing: 'ease-out' },
  );
}

/** The value, but changes to it show up only after a delay (immediately when delay is 0). */
export function useDelayed<T>(value: T, delayMs: number): T {
  const [shown, setShown] = useState(value);
  useEffect(() => {
    if (delayMs <= 0) {
      setShown(value);
      return;
    }
    const t = setTimeout(() => setShown(value), delayMs);
    return () => clearTimeout(t);
  }, [value, delayMs]);
  return delayMs <= 0 ? value : shown;
}
