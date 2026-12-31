/* What the parts of Living Glass have to know about each other: small stores with subscribers, read through useSyncExternalStore.
   No context and no provider, so the pieces may be rendered through one root or several and all of them see the same state. */
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { IconName } from './ui/icons.js';

/* The store */

export type StoreListener = () => void;

/** A whole state, a part of one, or a function of the one before. */
export type StoreUpdate<T> = T | Partial<T> | ((previous: T) => T | Partial<T>);

export interface Store<T> {
  readonly getSnapshot: () => T;
  /** Parts of a plain object are merged into it. Anything else, or replace = true, takes its place. */
  readonly setState: (update: StoreUpdate<T>, replace?: boolean) => void;
  /** Returns the way to stop listening. */
  readonly subscribe: (listener: StoreListener) => () => void;
  /** Back to what it was created with. */
  readonly reset: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function createStore<T>(initial: T): Store<T> {
  let state: T = initial;
  const listeners = new Set<StoreListener>();

  const commit = (next: T): void => {
    if (Object.is(next, state)) return;
    state = next;
    // a copy: a listener may subscribe or leave while it is being told
    for (const listener of Array.from(listeners)) listener();
  };

  return {
    getSnapshot: () => state,
    setState: (update, replace = false) => {
      const next: unknown = typeof update === 'function' ? (update as (previous: T) => T | Partial<T>)(state) : update;
      const current: unknown = state;
      if (replace || !isPlainObject(current) || !isPlainObject(next)) {
        commit(next as T);
        return;
      }
      const changed = Object.keys(next).some((key) => !Object.hasOwn(current, key) || !Object.is(current[key], next[key]));
      if (changed) commit({ ...current, ...next } as unknown as T);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset: () => commit(initial),
  };
}

/** The same thing, looked at one level deep: enough for a selector that builds a list or a small object. */
export function shallowEqual<S>(a: S, b: S): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const left: Record<string, unknown> = a;
  const right: Record<string, unknown> = b;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && Object.is(left[key], right[key]));
}

/**
 * Reads one part of a store and renders again only when that part changes.
 * useSyncExternalStore insists on the very same value as long as nothing changed, so the last
 * selection is remembered. That makes selectors that build a new list each time safe as well.
 */
export function useStore<T, S>(store: Store<T>, selector: (state: T) => S, isEqual: (a: S, b: S) => boolean = shallowEqual): S {
  const last = useRef<{ store: Store<T>; value: S } | null>(null);
  // Concurrent renders can read different selectors alternately. Each reader owns its snapshot.
  const getSelection = useMemo(() => {
    let cached: { state: T; value: S } | undefined;
    return (): S => {
      const state = store.getSnapshot();
      if (cached && Object.is(cached.state, state)) return cached.value;
      const selected = selector(state);
      const known = cached ?? (last.current?.store === store ? last.current : null);
      const value = known && isEqual(known.value, selected) ? known.value : selected;
      cached = { state, value };
      return value;
    };
  }, [store, selector, isEqual]);
  const value = useSyncExternalStore(store.subscribe, getSelection, getSelection);
  useLayoutEffect(() => {
    last.current = { store, value };
  }, [store, value]);
  return value;
}

/* Where one is */

export type ViewName = 'presence' | 'almanac' | 'studio' | 'settings';
/** line: the field stands open above the dock. bead: it has closed to her small bead beside it. */
export type Posture = 'line' | 'bead';
export type SheetDetent = 'peek' | 'half' | 'full';
/** Something a page should do as soon as one stands there, asked for from somewhere else. */
export type Errand = 'new-task' | 'new-letter';

export interface NavState {
  readonly view: ViewName;
  readonly posture: Posture;
  readonly sheetDetent: SheetDetent;
  /** As long as one holds, the glass steps aside and only the place is there. */
  readonly outlook: boolean;
  readonly finderOpen: boolean;
  /** The card that is unfolded, if one is. */
  readonly unfoldId: string | null;
  readonly errand: Errand | null;
}

export const navStore: Store<NavState> = createStore<NavState>({
  view: 'presence',
  posture: 'line',
  sheetDetent: 'peek',
  outlook: false,
  finderOpen: false,
  unfoldId: null,
  errand: null,
});

/** Goes to a page. What lay over the old one does not come along. */
export function navigate(view: ViewName): void {
  navStore.setState({
    view,
    posture: view === 'presence' ? 'line' : 'bead',
    sheetDetent: 'peek',
    outlook: false,
    finderOpen: false,
    unfoldId: null,
  });
}

export function setSheetDetent(sheetDetent: SheetDetent): void {
  navStore.setState({ sheetDetent });
}

export function setOutlook(outlook: boolean): void {
  navStore.setState({ outlook });
}

export function setFinderOpen(finderOpen: boolean): void {
  navStore.setState({ finderOpen });
}

export function setUnfold(unfoldId: string | null): void {
  navStore.setState({ unfoldId });
}

/** The dock and the finder ask for it; the part that can do it takes it with useErrand. */
export function askFor(errand: Errand): void {
  navStore.setState({ errand });
}

/** Whether somebody waits for it. A page opens the right room on it and leaves the errand to the part inside. */
export function useAsked(errand: Errand): boolean {
  return useStore(navStore, (state) => state.errand === errand);
}

/** Runs `run` once, whenever this errand is asked for, also if it was asked for before this part was there. */
export function useErrand(errand: Errand, run: () => void): void {
  const asked = useAsked(errand);
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    if (!asked) return;
    navStore.setState({ errand: null });
    latest.current();
  }, [asked]);
}

/* The place */

export type SurfaceMode = 'clear' | 'frosted' | 'solid';
export type WebGLState = 'on' | 'off';
export type MotionMode = 'living' | 'calm' | 'still';

export interface AmbientState {
  readonly scene: string;
  readonly weather: string;
  readonly surface: SurfaceMode;
  /** "on" only while the world canvas has a working WebGL2 context; the stylesheets draw the glass otherwise. */
  readonly webgl: WebGLState;
  readonly motion: MotionMode;
  /** What was kept by hand (a scene, an hour), or null while the place follows the real one. */
  readonly keptLabel: string | null;
}

export const ambientStore: Store<AmbientState> = createStore<AmbientState>({
  scene: 'default',
  weather: 'clear',
  surface: 'clear',
  webgl: 'off',
  motion: 'living',
  keptLabel: null,
});

/* Tried, and not kept yet */

export interface DraftEntry {
  readonly key: string;
  readonly label: string;
  readonly before: unknown;
  readonly after: unknown;
  /** The page it was made on, where its light burns while one is elsewhere. Without it: settings. */
  readonly page?: ViewName | undefined;
  /** How a value of this setting is said on the save bar, in the words of its own control: 'frosted' is 「磨砂」. */
  readonly say?: ((value: unknown) => string | undefined) | undefined;
  /** Puts the old value back where it is shown. */
  readonly onUndo?: ((entry: DraftEntry) => void) | undefined;
  /** Writes the new value down. May take its time; a rejection brings the draft back. */
  readonly onCommit?: ((entry: DraftEntry) => void | Promise<unknown>) | undefined;
}

export type DraftState = Readonly<Record<string, DraftEntry>>;

export interface DraftFailure {
  readonly entry: DraftEntry;
  readonly reason: unknown;
}

export interface DraftCommit {
  readonly committed: readonly DraftEntry[];
  readonly failed: readonly DraftFailure[];
}

export const draftStore: Store<DraftState> = createStore<DraftState>({});

function withoutDraft(state: DraftState, key: string): DraftState {
  return Object.fromEntries(Object.entries(state).filter(([name]) => name !== key));
}

/**
 * Puts a change on the tray. Trying a second value for the same key keeps the first "before" and
 * the way back to it; coming back to that value takes the draft off the tray again.
 */
export function stageDraft(entry: DraftEntry): void {
  const state = draftStore.getSnapshot();
  const known = Object.hasOwn(state, entry.key) ? state[entry.key] : undefined;
  const next: DraftEntry = known === undefined ? entry : { ...entry, before: known.before, onUndo: known.onUndo ?? entry.onUndo };
  if (Object.is(next.before, next.after)) {
    if (known) draftStore.setState(withoutDraft(state, entry.key), true);
    return;
  }
  draftStore.setState({ [entry.key]: next });
}

/** Takes one change back. False if there was none by that name. */
export function undoDraft(key: string): boolean {
  const state = draftStore.getSnapshot();
  const entry = state[key];
  if (!Object.hasOwn(state, key) || entry === undefined) return false;
  draftStore.setState(withoutDraft(state, key), true);
  entry.onUndo?.(entry);
  return true;
}

/** Takes everything back, the latest first. */
export function discardAllDrafts(): void {
  const entries = Object.values(draftStore.getSnapshot());
  if (entries.length === 0) return;
  draftStore.setState({}, true);
  for (const entry of entries.reverse()) entry.onUndo?.(entry);
}

/** A change that could not be written down goes back on the tray, unless a newer one is already lying there. */
function restoreDraft(entry: DraftEntry): void {
  const state = draftStore.getSnapshot();
  const newer = Object.hasOwn(state, entry.key) ? state[entry.key] : undefined;
  if (newer && Object.is(newer.after, entry.before)) {
    draftStore.setState(withoutDraft(state, entry.key), true);
    return;
  }
  draftStore.setState({ [entry.key]: newer === undefined ? entry : { ...newer, before: entry.before, onUndo: entry.onUndo ?? newer.onUndo } });
}

// Writes to one setting must reach storage in order. Unrelated settings save independently.
const saving = new Map<string, Promise<DraftFailure | null>>();

function saveDraft(entry: DraftEntry): Promise<DraftFailure | null> {
  const previous = saving.get(entry.key);
  const attempt = async (): Promise<DraftFailure | null> => {
    const failed = previous && await previous;
    if (failed) entry = { ...entry, before: failed.entry.before, onUndo: failed.entry.onUndo ?? entry.onUndo };
    try {
      await entry.onCommit?.(entry);
      return null;
    } catch (reason) {
      return { entry, reason };
    }
  };
  const pending = attempt();
  saving.set(entry.key, pending);
  return pending;
}

/** Keeps everything. The tray is empty at once; the promise tells what really happened and never rejects. */
export function commitAllDrafts(): Promise<DraftCommit> {
  const entries = Object.values(draftStore.getSnapshot());
  if (entries.length === 0) return Promise.resolve({ committed: [], failed: [] });
  draftStore.setState({}, true);

  const attempts = entries.map(saveDraft);
  return Promise.all(attempts).then((results) => {
    const committed: DraftEntry[] = [];
    const failed: DraftFailure[] = [];
    results.forEach((result, index) => {
      const entry = entries[index];
      if (entry === undefined) return;
      if (saving.get(entry.key) === attempts[index]) {
        saving.delete(entry.key);
        if (result) restoreDraft(result.entry);
      }
      if (result === null) committed.push(entry);
      else failed.push(result);
    });
    return { committed, failed };
  });
}

/* Words from above */

export type ToastTone = 'info' | 'ok' | 'warn' | 'bad';

export interface ToastAction {
  readonly label: string;
  readonly run: () => void;
}

export interface ToastInput {
  readonly undoUntil?: number;
  readonly message: string;
  /** Give one to replace a notice that is still standing instead of adding another. */
  readonly id?: string | undefined;
  readonly tone?: ToastTone | undefined;
  /** A sign before the words. Without one only a warning carries a sign. */
  readonly icon?: IconName | undefined;
  readonly action?: ToastAction | undefined;
  /** Milliseconds until it goes. 0 keeps it until it is dismissed; left out, the host decides. */
  readonly duration?: number | undefined;
}

export interface ToastItem extends ToastInput {
  readonly id: string;
  readonly tone: ToastTone;
}

export interface ToastState {
  readonly items: readonly ToastItem[];
}

/** More than two at once is a wall, not a notice; the oldest gives way. */
const MAX_TOASTS = 2;
let toastSerial = 0;

export const toastStore: Store<ToastState> = createStore<ToastState>({ items: [] });

/** Returns the id, for dismissToast. The same words said twice stand there once. */
export function pushToast(input: string | ToastInput): string {
  const given: ToastInput = typeof input === 'string' ? { message: input } : input;
  const same = given.action ? undefined : toastStore.getSnapshot().items.find((other) => other.message === given.message && other.action?.label === given.action?.label);
  const item: ToastItem = { ...given, id: given.id ?? same?.id ?? `toast-${++toastSerial}`, tone: given.tone ?? 'info' };
  toastStore.setState(({ items }) => {
    const standing = items.some((other) => other.id === item.id);
    const next = standing ? items.map((other) => (other.id === item.id ? item : other)) : [...items, item];
    // An undo remains reachable even when ordinary notices overflow.
    return { items: next.filter((notice, i) => notice.action?.label === '撤销' || i >= next.length - MAX_TOASTS) };
  });
  return item.id;
}

export function dismissToast(id: string): void {
  toastStore.setState(({ items }) => (items.some((item) => item.id === id) ? { items: items.filter((item) => item.id !== id) } : { items }));
}

/* The menu, as the components see it */

export interface MenuMirror {
  readonly open: boolean;
  readonly id: string | null;
  readonly title: string;
  readonly form: 'drop' | 'sheet' | null;
}

/** The menu is built by hand and knows nothing of React; a part that has to know whether one is open reads it here. */
export const menuStore: Store<MenuMirror> = createStore<MenuMirror>({ open: false, id: null, title: '', form: null });

/** What can still be taken back. A change is pending as long as it is in here, so whoever takes it out is the only one to act on it. */
const pendingChanges = new Set<{ readonly timer: ReturnType<typeof setTimeout>; readonly commit: () => void }>()
let watchingUnload = false

/** Once for all changes, with the first one. Outside a browser there is no page to leave. */
function watchUnload(): void {
  if (watchingUnload || typeof globalThis.addEventListener !== 'function') return
  watchingUnload = true
  const flush = (): void => { flushPendingChanges() }
  globalThis.addEventListener('pagehide', flush)
  globalThis.addEventListener('beforeunload', flush)
}

/** The page is going away, and its timers with it: what is still pending happens now. Returns how many there were, also counting those that failed. */
export function flushPendingChanges(): number {
  let flushed = 0
  // a copy: a change may defer or cancel another one while it is being made
  for (const change of Array.from(pendingChanges)) {
    if (!pendingChanges.delete(change)) continue
    clearTimeout(change.timer)
    flushed++
    try {
      change.commit()
    } catch (error) {
      console.error('A pending change failed while the page was closing', error)
    }
  }
  return flushed
}

/**
 * A pending change owns its deadline, even if its view has already gone away.
 * If the page goes away first, `onUnload` takes the place of `run`: a request has to outlive the page there (keepalive, sendBeacon).
 */
export function deferChange(run: () => void, ms = 6000, options?: { readonly onUnload?: () => void }) {
  const requestId = crypto.randomUUID()
  const undoUntil = Date.now() + ms
  const change = {
    timer: setTimeout(() => {
      if (pendingChanges.delete(change)) run()
    }, ms),
    commit: () => options?.onUnload ? options.onUnload() : run(),
  }
  pendingChanges.add(change)
  watchUnload()
  return { requestId, undoUntil, cancel() {
    if (Date.now() >= undoUntil || !pendingChanges.delete(change)) return false
    clearTimeout(change.timer)
    return true
  } }
}
