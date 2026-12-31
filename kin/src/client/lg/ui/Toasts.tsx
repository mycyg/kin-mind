/* Words from above: a small piece of glass that says one thing and goes again. */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { dismissToast, toastStore, useStore } from '../store.js';
import type { ToastItem } from '../store.js';
import { GlassIcon } from './Controls.js';
import { drag, enter, isDomElement, leave, release, rubber, still } from './motion.js';
import { useFlip } from './useFlip.js';

/** How long it stands: long enough to read, and longer if there is something to press. */
const STANDS = 3200;
const STANDS_WITH_ACTION = 6000;

export interface ToastHostProps {
  readonly label?: string | undefined;
}

/** Shows what is in toastStore, the newest on top. One per pane, a direct child of it. */
export function ToastHost({ label = '提示' }: ToastHostProps) {
  const items = useStore(toastStore, (state) => state.items);
  const listRef = useRef<HTMLDivElement | null>(null);
  useFlip(listRef, '.toast', { enters: false });
  return (
    <div ref={listRef} className="toasts" role="region" aria-label={label} aria-live="polite">
      {[...items].reverse().map((item) => (
        <Toast key={item.id} item={item} />
      ))}
    </div>
  );
}

function Toast({ item }: { readonly item: ToastItem }) {
  const { id, message, tone, icon, action } = item;
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const known = useRef(false);
  const going = useRef(false);
  const clock = useRef<{ timer?: ReturnType<typeof setTimeout>; left: number; since: number }>({ left: 0, since: 0 });
  const sign = icon ?? (tone === 'warn' || tone === 'bad' ? 'warn' : undefined);

  const gone = useCallback((): void => {
    if (toastStore.getSnapshot().items.includes(item)) dismissToast(id);
  }, [id, item]);

  const go = useCallback((): void => {
    const node = nodeRef.current;
    if (going.current) return;
    going.current = true;
    clearTimeout(clock.current.timer);
    if (isDomElement(node)) void leave(node, { to: 'above', distance: 16, scale: 0.95 }).then(gone);
    else gone();
  }, [gone]);

  const walk = useCallback((): void => {
    if (item.undoUntil !== undefined) return;
    const c = clock.current;
    clearTimeout(c.timer);
    if (!Number.isFinite(c.left)) return;
    c.since = performance.now();
    c.timer = setTimeout(go, c.left);
  }, [go, item.undoUntil]);

  const hold = useCallback((): void => {
    const c = clock.current;
    clearTimeout(c.timer);
    c.left = Math.max(1400, c.left - (performance.now() - c.since));
  }, []);

  /* it falls in from above; said a second time, it only nods and begins its time again */
  useLayoutEffect(() => {
    const node = nodeRef.current;
    going.current = false;
    if (isDomElement(node)) {
      still(node);
      enter(node, known.current ? { from: 'here', scale: 0.94, spring: 'lens' } : { from: 'above', distance: 24, scale: 0.92, spring: 'lens' });
    }
    known.current = true;
    if (item.undoUntil !== undefined) {
      const timer = setTimeout(go, Math.max(0, item.undoUntil - Date.now()));
      return () => clearTimeout(timer);
    }
    const { duration } = item;
    clock.current.left = duration === 0 ? Infinity : (duration ?? (item.action ? STANDS_WITH_ACTION : STANDS));
    walk();
    return () => clearTimeout(clock.current.timer);
  }, [item, walk]);

  /* the hand flicks it away in any direction but down */
  useEffect(() => {
    const node = nodeRef.current;
    if (!isDomElement(node)) return undefined;
    const throwAway = (axis: 'X' | 'Y', at: number, velocity: number): void => {
      if (going.current) return;
      going.current = true;
      const far = at + Math.sign(velocity || at) * Math.max(120, Math.abs(velocity) * 0.16);
      const flight = node.animate([{ transform: `translate${axis}(${at}px)`, opacity: 1 }, { transform: `translate${axis}(${far}px)`, opacity: 0 }], { duration: 190, easing: 'cubic-bezier(.2,.6,.5,1)', fill: 'forwards' });
      flight.finished.then(gone, gone);
    };
    const pull = (axis: 'X' | 'Y'): (() => void) =>
      drag(node, {
        axis: axis === 'X' ? 'x' : 'y',
        onStart: hold,
        onMove: (d) => {
          node.style.transform = `translate${axis}(${axis === 'Y' && d > 0 ? rubber(d, 60) : d}px)`;
        },
        onEnd: (d, velocity) => {
          const from = axis === 'Y' && d > 0 ? rubber(d, 60) : d;
          if (axis === 'Y' ? d < -18 || velocity < -340 : Math.abs(d) > 70 || Math.abs(velocity) > 420) throwAway(axis, from, velocity);
          else {
            walk();
            release({
              from,
              velocity,
              onUpdate: (x) => {
                node.style.transform = Math.abs(x) < 0.3 ? '' : `translate${axis}(${x.toFixed(1)}px)`;
              },
            });
          }
        },
      });
    const stops = [pull('X'), pull('Y')];
    return () => stops.forEach((stop) => stop());
  }, [gone, hold, walk]);

  return (
    <div
      ref={nodeRef}
      className="toast glass"
      data-key={id}
      data-tone={tone}
      role={tone === 'bad' ? 'alert' : undefined}
      onPointerEnter={(event) => event.pointerType === 'mouse' && hold()}
      onPointerLeave={(event) => event.pointerType === 'mouse' && walk()}
      onFocus={hold}
      onBlur={walk}
    >
      {sign === undefined ? null : <GlassIcon name={sign} size={16} />}
      <span>{message}</span>
      {action === undefined ? null : (
        <button
          type="button"
          className="toast-act"
          onClick={() => {
            go();
            if (item.undoUntil === undefined || Date.now() < item.undoUntil) action.run();
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
