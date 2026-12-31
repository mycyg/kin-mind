/* How glass moves in this app, in one place, so that every page moves alike.

   1. Things come from where they were touched and go back there.
   2. Glass moves as one body: it travels, it does not flash.
   3. A finger always wins: drags follow it exactly, and whatever it lets go of keeps its speed.
   4. Short: 120 to 460 ms.
   5. With reduced motion everything still changes, quietly.

   Importing this touches neither window nor document. Without a DOM, or without the Web Animations
   API, everything still ends where it should; it is only not animated on the way. */

/* Curves */

export interface Curve {
  readonly duration: number;
  readonly easing: string;
}

export type SpringName = 'sheet' | 'lens' | 'menu' | 'settle' | 'leave';

const LINEAR: boolean = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('transition-timing-function', 'linear(0, 1)');

/** The curves are samples of real springs. sheet: heavy glass. lens: a drop that slides. menu: small and light. settle: no overshoot. */
export const E: Readonly<Record<SpringName, Curve>> = {
  sheet: { duration: 450, easing: LINEAR ? 'linear(0, .181 10%, .476 20%, .714 30%, .866 40%, .948 50%, .986 60%, 1.001 70%, 1.005 80%, 1.004 90%, 1)' : 'cubic-bezier(.24,1.02,.38,1)' },
  lens: { duration: 500, easing: LINEAR ? 'linear(0, .215 10%, .562 20%, .823 30%, .965 40%, 1.021 50%, 1.03 60%, 1.022 70%, 1.012 80%, 1.004 90%, 1)' : 'cubic-bezier(.3,1.22,.42,1)' },
  menu: { duration: 340, easing: LINEAR ? 'linear(0, .243 10%, .612 20%, .862 30%, .981 40%, 1.018 50%, 1.018 60%, 1.009 70%, 1.003 80%, 1)' : 'cubic-bezier(.28,1.16,.42,1)' },
  settle: { duration: 280, easing: 'cubic-bezier(.22,1,.36,1)' },
  leave: { duration: 170, easing: 'cubic-bezier(.4,0,.8,.4)' },
};

/** Asked each time and never remembered: a person may change it while the page is open. */
export function isReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/* Ground */

/** Headless hosts may implement measurement and focus without being DOM nodes. */
export function isDomElement(value: unknown): value is HTMLElement {
  const node = value as HTMLElement | null;
  return node?.nodeType === 1 && node.ownerDocument != null && node.style != null && typeof node.getBoundingClientRect === 'function';
}

/**
 * The pane a part stands in. React attaches the ref of a parent only after the layout effects of its
 * children, so on the first run kinRef is still empty; the element itself already hangs in its place.
 */
export function paneOf(kinRef: { readonly current: HTMLElement | null }, node: HTMLElement | null): HTMLElement | null {
  if (isDomElement(kinRef.current)) return kinRef.current;
  return isDomElement(node) && typeof node.closest === 'function' ? node.closest<HTMLElement>('[data-shell="living-glass"]') : null;
}

function play(el: Element, frames: Keyframe[], options: KeyframeAnimationOptions): Animation | null {
  return el.animate?.(frames, options) ?? null;
}

/** Ends when the animation does, also when something else has cut it short. */
function ended(animation: Animation | null): Promise<void> {
  if (animation === null) return Promise.resolve();
  return animation.finished.then(
    () => undefined,
    () => undefined,
  );
}

/** Stops whatever el is doing and lets go of anything an earlier animation still holds. */
export function still(el: Element): void {
  if (typeof el.getAnimations !== 'function') return;
  for (const animation of el.getAnimations()) animation.cancel();
}

/* Coming and going */

export type Direction = 'below' | 'above' | 'left' | 'right' | 'here';
/** A point in the window, or an element whose middle is meant. */
export type Origin = Element | readonly [x: number, y: number];

const WAY: Readonly<Record<Direction, readonly [number, number]>> = { below: [0, 1], above: [0, -1], left: [-1, 0], right: [1, 0], here: [0, 0] };

function originOf(el: Element, origin: Origin): string {
  const own = el.getBoundingClientRect();
  let x: number;
  let y: number;
  if ('getBoundingClientRect' in origin) {
    const other = origin.getBoundingClientRect();
    x = other.left + other.width / 2;
    y = other.top + other.height / 2;
  } else {
    [x, y] = origin;
  }
  return `${(x - own.left).toFixed(0)}px ${(y - own.top).toFixed(0)}px`;
}

export interface EnterOptions {
  readonly from?: Direction | undefined;
  readonly distance?: number | undefined;
  readonly scale?: number | undefined;
  /** What it grows out of. */
  readonly origin?: Origin | undefined;
  readonly delay?: number | undefined;
  readonly spring?: SpringName | undefined;
  readonly fade?: boolean | undefined;
}

/** el arrives. */
export function enter(el: HTMLElement, options: EnterOptions = {}): Animation | null {
  const { from = 'below', distance = 18, scale = 0.985, origin, delay = 0, spring = 'sheet', fade = true } = options;
  if (isReducedMotion()) return play(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 160, delay, fill: 'backwards' });
  const [x, y] = WAY[from];
  if (origin !== undefined) el.style.transformOrigin = originOf(el, origin);
  const start: Keyframe = { transform: `translate(${x * distance}px,${y * distance}px) scale(${origin === undefined ? scale : Math.min(scale, 0.93)})` };
  const rest: Keyframe = { transform: 'none', opacity: 1 };
  const frames: Keyframe[] = fade ? [{ ...start, opacity: 0 }, { opacity: 1, offset: 0.38 }, rest] : [start, rest];
  return play(el, frames, { ...E[spring], delay, fill: 'backwards' });
}

export interface LeaveOptions {
  readonly to?: Direction | undefined;
  readonly distance?: number | undefined;
  readonly scale?: number | undefined;
  readonly origin?: Origin | undefined;
}

/** el goes. The promise ends when it is gone; remove or hide it then. */
export function leave(el: HTMLElement, options: LeaveOptions = {}): Promise<void> {
  const { to = 'below', distance = 12, scale = 0.985, origin } = options;
  if (isReducedMotion()) return ended(play(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: 'forwards' }));
  const [x, y] = WAY[to];
  if (origin !== undefined) el.style.transformOrigin = originOf(el, origin);
  const gone: Keyframe = { transform: `translate(${x * distance}px,${y * distance}px) scale(${origin === undefined ? scale : Math.min(scale, 0.94)})`, opacity: 0 };
  return ended(play(el, [{ transform: 'none', opacity: 1 }, gone], { ...E.leave, fill: 'forwards' }));
}

/** Several things arrive one after another. Never more than eight steps, or it becomes a parade. */
export function stagger(nodes: Iterable<HTMLElement>, options: EnterOptions = {}, step = 26): Array<Animation | null> {
  const first = options.delay ?? 0;
  return Array.from(nodes, (node, index) => enter(node, { ...options, delay: first + Math.min(index, 8) * step }));
}

/* Travelling */

export interface FlipOptions {
  readonly spring?: SpringName | undefined;
  /** Whether new ones arrive (true) or simply are there. */
  readonly enters?: boolean | undefined;
}

/**
 * Run a change to the page; everything matching selector travels from where it was to where it is now.
 * Give the nodes data-key or an id. New ones arrive, the rest move.
 */
export function flip(root: ParentNode, selector: string, change: () => void, options: FlipOptions = {}): void {
  const { spring = 'sheet', enters = true } = options;
  const keyOf = (node: HTMLElement): string => node.getAttribute('data-key') ?? node.id;
  const before = new Map<string, DOMRect>();
  for (const node of root.querySelectorAll<HTMLElement>(selector)) before.set(keyOf(node), node.getBoundingClientRect());
  change();
  if (isReducedMotion()) return;
  let arrived = 0;
  for (const node of root.querySelectorAll<HTMLElement>(selector)) {
    const was = before.get(keyOf(node));
    if (was === undefined) {
      if (enters && before.size > 0) enter(node, { delay: Math.min(arrived++, 6) * 26 });
      continue;
    }
    const is = node.getBoundingClientRect();
    const dx = was.left - is.left;
    const dy = was.top - is.top;
    if (Math.abs(dx) + Math.abs(dy) > 1) play(node, [{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { ...E[spring] });
  }
}

export interface MorphOptions {
  readonly spring?: SpringName | undefined;
  /** The other way round: `to` folds back into the place and the shape of `from`. */
  readonly back?: boolean | undefined;
}

/**
 * One piece of glass becomes another: `to` starts in the place and the shape of `from`.
 * Both must be in the page; hide `from` yourself (visibility) while it is lent.
 * After a way back the last frame is held, so that nothing flashes before `to` is taken away; still(to) lets go of it.
 */
export function morph(from: HTMLElement, to: HTMLElement, options: MorphOptions = {}): Promise<void> {
  const { spring = 'sheet', back = false } = options;
  const a = from.getBoundingClientRect();
  const b = to.getBoundingClientRect();
  if (isReducedMotion() || a.width === 0 || b.width === 0) return back ? leave(to) : ended(enter(to));
  const radius = (el: Element): number => Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  const dx = Math.min(0, a.left - b.left) + Math.max(0, a.right - b.right);
  const dy = Math.min(0, a.top - b.top) + Math.max(0, a.bottom - b.bottom);
  const start: Keyframe = {
    clipPath: `inset(${a.top - b.top - dy}px ${b.right + dx - a.right}px ${b.bottom + dy - a.bottom}px ${a.left - b.left - dx}px round ${radius(from)}px)`,
    transform: `translate(${dx}px,${dy}px)`,
  };
  const rest: Keyframe = { clipPath: `inset(0px 0px 0px 0px round ${radius(to)}px)`, transform: 'none' };
  return ended(back ? play(to, [rest, start], { duration: 320, easing: E.settle.easing, fill: 'forwards' }) : play(to, [start, rest], { ...E[spring] }));
}

/* Words and numbers */

const pendingText = new WeakMap<HTMLElement, string>();

/**
 * Words give way to other words: the old ones lift, the new ones settle.
 * Only for an element whose text is written from outside React; React must not own that text as well.
 */
export function swap(el: HTMLElement, text: string): void {
  if ((pendingText.get(el) ?? el.textContent) === text) return;
  pendingText.delete(el);
  if (isReducedMotion() || !el.isConnected || el.textContent === text || typeof el.animate !== 'function') {
    still(el);
    el.textContent = text;
    return;
  }
  pendingText.set(el, text);
  still(el);
  const lift = el.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'translateY(-.35em)' },
    ],
    { duration: 110, easing: 'ease-in' },
  );
  const settle = (animated: boolean): void => {
    if (pendingText.get(el) !== text) return; // newer words are on their way
    pendingText.delete(el);
    el.textContent = text;
    if (animated) play(el, [{ opacity: 0, transform: 'translateY(.45em)' }, { opacity: 1, transform: 'none' }], { ...E.settle });
  };
  lift.finished.then(
    () => settle(true),
    () => settle(false),
  );
}

export interface CountOptions {
  readonly ms?: number | undefined;
  readonly say?: ((value: number) => string) | undefined;
}

const countRuns = new WeakMap<HTMLElement, number>();
let countSerial = 0;

/** A number walks to its new value. */
export function count(el: HTMLElement, to: number, options: CountOptions = {}): void {
  const { ms = 520, say = (value: number) => String(Math.round(value)) } = options;
  const from = Number.parseFloat(el.textContent ?? '') || 0;
  const run = ++countSerial;
  countRuns.set(el, run);
  if (isReducedMotion() || from === to || ms <= 0 || typeof requestAnimationFrame !== 'function') {
    el.textContent = say(to);
    return;
  }
  const began = performance.now();
  const step = (now: number): void => {
    if (countRuns.get(el) !== run) return;
    const k = Math.min(1, Math.max(0, (now - began) / ms));
    const eased = 1 - (1 - k) ** 3;
    el.textContent = say(from + (to - from) * eased);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* Under the finger */

export interface ReleaseOptions {
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  /** Units per second, as drag() hands it over. */
  readonly velocity?: number | undefined;
  /** Stiffness. */
  readonly k?: number | undefined;
  /** Damping. */
  readonly c?: number | undefined;
  readonly onUpdate: (value: number) => void;
  readonly onRest?: (() => void) | undefined;
}

export interface ReleaseHandle {
  /** Holds it where it is and says where that was and how fast it went. */
  readonly stop: () => { readonly x: number; readonly v: number };
  /** Sends it somewhere else, at the speed it has. */
  readonly to: (goal: number) => void;
}

/** A spring that starts with the speed the finger had. */
export function release(options: ReleaseOptions): ReleaseHandle {
  const { from = 0, to = 0, velocity = 0, k = 260, c = 28, onUpdate, onRest } = options;

  if (isReducedMotion() || typeof requestAnimationFrame !== 'function') {
    let at = to;
    onUpdate(at);
    onRest?.();
    return {
      stop: () => ({ x: at, v: 0 }),
      to: (goal) => {
        at = goal;
        onUpdate(at);
        onRest?.();
      },
    };
  }

  let x = from;
  let v = velocity;
  let goal = to;
  let on = true;
  let queued = true;
  let last = performance.now();
  const step = (now: number): void => {
    queued = false;
    if (!on) return;
    let dt = Math.min(0.08, Math.max(0, (now - last) / 1000));
    last = now;
    for (; dt > 0; dt -= 0.004) {
      const h = Math.min(0.004, dt);
      v += (-k * (x - goal) - c * v) * h;
      x += v * h;
    }
    if (Math.abs(x - goal) < 0.3 && Math.abs(v) < 8) {
      x = goal;
      v = 0;
      on = false;
      onUpdate(x);
      onRest?.();
      return;
    }
    onUpdate(x);
    if (on && !queued) {
      queued = true;
      requestAnimationFrame(step);
    }
  };
  requestAnimationFrame(step);

  return {
    stop: () => {
      on = false;
      return { x, v };
    },
    to: (next) => {
      goal = next;
      if (on) return;
      on = true;
      last = performance.now();
      if (!queued) {
        queued = true;
        requestAnimationFrame(step);
      }
    },
  };
}

export interface DragOptions {
  readonly axis?: 'x' | 'y' | undefined;
  /** Only a press on something matching this begins a drag. */
  readonly handle?: string | undefined;
  /** Return false to refuse. */
  readonly onStart?: ((event: PointerEvent, distance: number) => boolean | void) | undefined;
  readonly onMove?: ((distance: number, event: PointerEvent) => void) | undefined;
  /** velocity in px per second, 0 if the finger had come to rest first or the gesture was taken away. */
  readonly onEnd?: ((distance: number, velocity: number, event: PointerEvent) => void) | undefined;
}

/** A menu has opened under the press that is going on: it belongs to the menu, and no hand goes on with it. */
let isTaken = false;
export function takePress(doc: Document): void {
  isTaken = true;
  const free = (): void => {
    isTaken = false;
    for (const kind of ['pointerup', 'pointercancel', 'pointerdown']) doc.removeEventListener(kind, free, true);
  };
  for (const kind of ['pointerup', 'pointercancel', 'pointerdown']) doc.addEventListener(kind, free, true);
}

/**
 * Follow a finger or mouse on one axis, exactly, and hand over its speed.
 * The first 6 px decide whether it is this gesture or a scroll. Returns the way to stop listening.
 */
export function drag(el: HTMLElement, options: DragOptions): () => void {
  const { axis = 'x', handle, onStart, onMove, onEnd } = options;
  const view = el.ownerDocument.defaultView;
  if (view === null) return () => undefined;

  let id: number | null = null;
  let startX = 0;
  let startY = 0;
  let pressed: PointerEvent;
  let on = false;
  let trail: Array<readonly [time: number, distance: number]> = [];
  const main = (event: PointerEvent): number => (axis === 'x' ? event.clientX - startX : event.clientY - startY);
  const cross = (event: PointerEvent): number => (axis === 'x' ? event.clientY - startY : event.clientX - startX);

  const swallow = (event: Event): void => {
    event.stopPropagation();
    event.preventDefault();
  };

  // on the window: a quick flick leaves a small handle before it is 6 px old
  const listen = (): void => {
    view.addEventListener('pointermove', move);
    view.addEventListener('pointerup', end);
    view.addEventListener('pointercancel', end);
  };
  const unlisten = (): void => {
    view.removeEventListener('pointermove', move);
    view.removeEventListener('pointerup', end);
    view.removeEventListener('pointercancel', end);
  };

  function down(event: PointerEvent): void {
    if (event.button !== 0 || id !== null) return;
    if (handle !== undefined && !(event.target instanceof Element && event.target.closest(handle) !== null)) return;
    id = event.pointerId;
    pressed = event;
    startX = event.clientX;
    startY = event.clientY;
    on = false;
    trail = [[event.timeStamp, 0]];
    listen();
  }

  function move(event: PointerEvent): void {
    if (event.pointerId !== id) return;
    const distance = main(event);
    if (!on) {
      const aside = Math.abs(cross(event));
      if (isTaken || (aside > 8 && aside > Math.abs(distance))) {
        id = null;
        unlisten();
        return;
      }
      if (Math.abs(distance) < 6) return;
      if (onStart?.(pressed, distance) === false) {
        id = null;
        unlisten();
        return;
      }
      on = true;
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // the pointer is already gone; the window still hears the end of it
      }
    }
    trail.push([event.timeStamp, distance]);
    if (trail.length > 6) trail.shift();
    onMove?.(distance, event);
  }

  function end(event: PointerEvent): void {
    if (event.pointerId !== id) return;
    id = null;
    unlisten();
    if (!on) return;
    on = false;
    const first = trail[0];
    const final = trail[trail.length - 1];
    if (first === undefined || final === undefined) return;
    const moving = final[0] > first[0] && event.timeStamp - final[0] < 90;
    const velocity = moving && event.type !== 'pointercancel' ? ((final[1] - first[1]) / (final[0] - first[0])) * 1000 : 0;
    // the click that follows belongs to the drag
    if (event.type !== 'pointercancel') {
      el.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => el.removeEventListener('click', swallow, true), 60);
    }
    onEnd?.(final[1], velocity, event);
  }

  el.addEventListener('pointerdown', down);
  return () => {
    if (id !== null && el.hasPointerCapture?.(id)) el.releasePointerCapture(id);
    id = null;
    on = false;
    unlisten();
    el.removeEventListener('pointerdown', down);
    el.removeEventListener('click', swallow, true);
  };
}

/** Past the end things follow more and more slowly, like glass on a rubber foot. Never further than size. */
export function rubber(over: number, size: number): number {
  if (size <= 0) return 0;
  return (over * size * 0.55) / (size + 0.55 * Math.abs(over));
}

/* Pulling by the content */

export interface PullOptions {
  /** Whether this pull is meant for the glass and not for scrolling. distance is positive downwards. */
  readonly may: (distance: number, event: TouchEvent) => boolean;
  readonly start: () => void;
  readonly move: (distance: number) => void;
  /** velocity in px per second, 0 if the finger had come to rest first. */
  readonly end: (distance: number, velocity: number) => void;
}

/** Under a finger something that scrolls is also a handle: where its words end, the glass moves instead. Returns the way to stop listening. */
export function pull(node: HTMLElement, { may, start, move, end }: PullOptions): () => void {
  let at: { readonly x: number; readonly y: number; on: boolean; from: number; trail: Array<readonly [time: number, distance: number]> } | null = null;
  const onStart = (event: TouchEvent): void => {
    const touch = event.touches[0];
    at = touch && event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, on: false, from: 0, trail: [] } : null;
  };
  const onMove = (event: TouchEvent): void => {
    const touch = event.touches[0];
    if (at === null || touch === undefined) return;
    const distance = touch.clientY - at.y;
    if (!at.on) {
      const aside = Math.abs(touch.clientX - at.x);
      if (Math.hypot(aside, distance) < 7) return;
      if (isTaken || !event.cancelable || aside > Math.abs(distance) || !may(distance, event)) {
        at = null;
        return;
      }
      at.on = true;
      at.from = distance;
      start();
    }
    event.preventDefault();
    at.trail.push([event.timeStamp, distance]);
    if (at.trail.length > 6) at.trail.shift();
    move(distance - at.from);
  };
  const onEnd = (event: TouchEvent): void => {
    const done = at;
    at = null;
    const [first, last] = [done?.trail[0], done?.trail.at(-1)];
    if (!done?.on || first === undefined || last === undefined) return;
    const moving = last[0] > first[0] && event.timeStamp - last[0] < 90;
    end(last[1] - done.from, moving ? ((last[1] - first[1]) / (last[0] - first[0])) * 1000 : 0);
  };
  node.addEventListener('touchstart', onStart, { passive: true });
  node.addEventListener('touchmove', onMove, { passive: false });
  node.addEventListener('touchend', onEnd);
  node.addEventListener('touchcancel', onEnd);
  return () => {
    node.removeEventListener('touchstart', onStart);
    node.removeEventListener('touchmove', onMove);
    node.removeEventListener('touchend', onEnd);
    node.removeEventListener('touchcancel', onEnd);
  };
}

/** A finger that was held lifts over what has opened under it by then, and the browser gives its click to that. It is meant for nobody. */
export function swallowClick(view: Window): void {
  const swallow = (event: Event): void => {
    event.stopPropagation()
    event.preventDefault()
  }
  const end = (): void => void setTimeout(() => view.removeEventListener('click', swallow, true), 60)
  view.addEventListener('click', swallow, true)
  for (const name of ['pointerup', 'pointercancel']) view.addEventListener(name, end, { once: true })
}
