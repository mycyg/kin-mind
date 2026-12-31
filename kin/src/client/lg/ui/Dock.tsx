/* The way around: four pages under one lens. The lens glides, can be pushed along with the hand, and every sign has a small menu of its own. */
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { draftStore, useStore } from '../store.js';
import type { DraftState } from '../store.js';
import type { ViewName } from '../store.js';
import { GlassIcon } from './Controls.js';
import { useHeld, useMenu } from './Menu.js';
import type { MenuList } from './Menu.js';
import { drag, isDomElement, rubber } from './motion.js';
import { Spring } from './spring.js';

export const PAGES: readonly { readonly id: ViewName; readonly label: string }[] = [
  { id: 'presence', label: '此刻' },
  { id: 'almanac', label: '日历册' },
  { id: 'studio', label: '工作室' },
  { id: 'settings', label: '设置' },
];
const labelOf = (id: string | undefined): string | undefined => PAGES.find((page) => page.id === id)?.label;

/** The edge that faces the destination runs ahead, the other one follows, and the drop stretches. */
const LEAD = { k: 289, c: 22.4 } as const;
const TRAIL = { k: 169, c: 18.2 } as const;
const MENU_WIDTH = 220;

export interface DockProps {
  readonly view: ViewName;
  /** How many tasks wait for a word from you. */
  readonly waiting?: number | undefined;
  readonly onNavigate: (view: ViewName) => void;
  /** What a long press, a right click or the arrow up offers. */
  readonly menuOf: (view: ViewName) => MenuList;
}

export function Dock({ view, waiting = 0, onNavigate, menuOf }: DockProps) {
  const dockRef = useRef<HTMLElement | null>(null);
  const lensRef = useRef<HTMLSpanElement | null>(null);
  const glassRef = useRef<ReturnType<typeof createLens> | null>(null);
  const latest = useRef({ view, onNavigate });
  const unsaved = useStore(draftStore, pagesWithDrafts);
  const menu = useMenu();

  useLayoutEffect(() => {
    const before = latest.current.view;
    latest.current = { view, onNavigate };
    if (before !== view) glassRef.current?.glide(indexOf(view) - indexOf(before));
  });

  useLayoutEffect(() => {
    const [dock, lens] = [dockRef.current, lensRef.current];
    if (!isDomElement(dock) || !isDomElement(lens)) return undefined;
    const glass = createLens(dock, lens, () => latest.current.view, (next) => latest.current.onNavigate(next), () => menu.isOpen());
    glassRef.current = glass;
    return () => {
      glass.destroy();
      glassRef.current = null;
    };
  }, [menu]);

  useHeld(dockRef, '.dock-item', (item) => menuOf(item.dataset.go as ViewName), (item) => labelOf(item.dataset.go), { mouse: true, at: 'thing', width: MENU_WIDTH });

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const item = event.target instanceof Element ? event.target.closest<HTMLElement>('.dock-item') : null;
    const go = item?.dataset.go as ViewName | undefined;
    if (!item || !go) return;
    if (event.key === 'ArrowUp') {
      const items = menuOf(go);
      if (items.length > 0) menu.open(item, { items, title: labelOf(go), width: MENU_WIDTH });
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const all = [...dockRef.current!.querySelectorAll<HTMLElement>('.dock-item')];
      all[(all.indexOf(item) + (event.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]?.focus();
    } else return;
    event.preventDefault();
  };

  return (
    <nav className="dock glass" ref={dockRef} data-lg-card="dock" data-lg-dens="0.46" data-lg-blur="2.8" aria-label="四个页面" onKeyDown={onKeyDown}>
      <span className="dock-lens" aria-hidden="true" ref={lensRef} />
      {PAGES.map(({ id, label }) => (
        <button
          type="button"
          key={id}
          className="dock-item"
          data-go={id}
          aria-current={view === id ? 'page' : undefined}
          aria-controls={'view-' + id}
          aria-label={id === 'studio' && waiting > 0 ? `${label}，${waiting} 项待审批` : unsaved.includes(id) ? `${label}，有改动还没保存` : undefined}
          data-waiting={unsaved.includes(id) ? '' : undefined}
          onClick={() => onNavigate(id)}
        >
          <GlassIcon name={id} size={22} />
          <span>{label}</span>
          {id === 'studio' && waiting > 0 ? <span className="badge">{waiting}</span> : null}
        </button>
      ))}
    </nav>
  );
}

const pagesWithDrafts = (state: DraftState): string => Object.values(state).map((entry) => entry.page ?? 'settings').join(' ');
const indexOf = (view: ViewName): number => PAGES.findIndex((page) => page.id === view);

/** The lens as two springs, one for each of its ends. */
function createLens(dock: HTMLElement, lens: HTMLElement, viewNow: () => ViewName, go: (view: ViewName) => void, busy: () => boolean) {
  const items = (): HTMLElement[] => [...dock.querySelectorAll<HTMLElement>('.dock-item')];
  const middle = (item: HTMLElement): number => item.offsetLeft + item.offsetWidth / 2;
  const nearest = (x: number): HTMLElement => items().reduce((a, b) => (Math.abs(middle(b) - x) < Math.abs(middle(a) - x) ? b : a));
  const draw = (): void => {
    const width = Math.max(24, right.value - left.value);
    lens.style.width = `${width.toFixed(1)}px`;
    lens.style.transform = `translateX(${left.value.toFixed(1)}px)`;
    dock.style.setProperty('--lens-x', `${(left.value + width / 2).toFixed(1)}px`);
  };
  const left: Spring = new Spring({ near: 0.2, onUpdate: draw });
  const right: Spring = new Spring({ near: 0.2, onUpdate: draw });
  const goal = (): readonly [number, number] => {
    const item = items().find((node) => node.dataset.go === viewNow());
    return item ? [item.offsetLeft, item.offsetLeft + item.offsetWidth] : [0, 0];
  };

  const glide = (direction: number): void => {
    const [from, to] = goal();
    Object.assign(direction > 0 ? right : left, LEAD);
    Object.assign(direction > 0 ? left : right, TRAIL);
    left.to(from);
    right.to(to);
  };
  const settle = (): void => {
    const [from, to] = goal();
    if (left.idle && right.idle) {
      left.set(from);
      right.set(to);
    } else {
      left.to(from);
      right.to(to);
    }
  };

  /* pushed along: it slides under the finger first, then follows exactly, and where it is let go one goes */
  let over: HTMLElement | null = null;
  let finger = 0;
  const put = (): void => {
    const all = items();
    const [first, final] = [all[0], all[all.length - 1]];
    if (!over || !first || !final) return;
    const [low, high] = [middle(first), middle(final)];
    const held = finger < low ? low - rubber(low - finger, 50) : finger > high ? high + rubber(finger - high, 50) : finger;
    const centre = held + slack.value;
    left.set(centre - first.offsetWidth / 2);
    right.set(centre + first.offsetWidth / 2);
    const now = nearest(centre);
    if (now !== over) {
      over.removeAttribute('data-over');
      over = now;
      over.setAttribute('data-over', '');
    }
  };
  const slack: Spring = new Spring({ k: 420, c: 36, near: 0.3, onUpdate: put });
  const read = (event: PointerEvent): void => {
    finger = event.clientX - dock.getBoundingClientRect().left;
  };
  const stopDrag = drag(dock, {
    axis: 'x',
    onStart: (event) => {
      if (busy()) return false;
      read(event);
      const centre = (left.value + right.value) / 2;
      over = nearest(centre);
      slack.set(centre - finger);
      slack.to(0);
      dock.setAttribute('data-sliding', '');
      return true;
    },
    onMove: (_, event) => {
      read(event);
      put();
    },
    onEnd: (_, velocity, event) => {
      const to = nearest(Math.max(0, Math.min(dock.offsetWidth, finger + velocity * 0.07)));
      slack.stop();
      over?.removeAttribute('data-over');
      over = null;
      dock.removeAttribute('data-sliding');
      const next = to.dataset.go as ViewName | undefined;
      if (event.type === 'pointercancel' || next === undefined || next === viewNow()) glide(Math.sign(middle(to) - finger) || 1);
      else go(next);
    },
  });

  settle();
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(settle) : null;
  observer?.observe(dock);
  return {
    glide,
    destroy: (): void => {
      observer?.disconnect();
      stopDrag();
      for (const spring of [left, right, slack]) spring.stop();
    },
  };
}
