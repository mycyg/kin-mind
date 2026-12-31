/* The one menu, for React: a provider around the pane, the quiet "···" button, and menus that belong to a thing. */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { menuStore } from '../store.js';
import { IconButton } from './Controls.js';
import { createMenuController } from './menu-controller.js';
import type { HoldOptions, MenuAnchor, MenuController, MenuEntry, MenuHandle, MenuItem, MenuOpenOptions } from './menu-controller.js';
import { isDomElement } from './motion.js';

export { computeMenuPlacement, hasOpenMenu, paneHasKeyboard } from './menu-controller.js';
export type { MenuAlign, MenuPoint, RectLike } from './menu-controller.js';
export type { HoldOptions, MenuAnchor, MenuEntry, MenuHandle, MenuItem };

/** What stands in a menu: { label, icon, hint, end, checked, items, danger, run }, { group: '…' } and '-' for a line. What does not apply may be false or null. */
export type MenuList = readonly (MenuEntry | false | null | undefined)[];

export interface MenuApi {
  /** Opens a menu at an element, or closes the one that stands there. A chosen entry runs its own `run`. */
  readonly open: (anchor: MenuAnchor, options: Omit<MenuOpenOptions, 'items'> & { readonly items: MenuList }) => MenuHandle | null;
  readonly close: () => boolean;
  readonly isOpen: () => boolean;
  /** For a part that listens by itself; useHeld is the easier way. */
  readonly on: (root: HTMLElement, selector: string, items: (thing: HTMLElement) => MenuList, title?: (thing: HTMLElement) => string | undefined, options?: HoldOptions) => () => void;
}

/** Leaves out what does not apply, and the lines and headings that then stand alone. */
export function tidyMenu(list: MenuList): MenuEntry[] {
  const out: MenuEntry[] = [];
  let waiting: MenuEntry | null = null;
  for (const entry of list) {
    if (!entry) continue;
    if (entry === '-' || 'group' in entry) {
      if (entry !== '-' || out.length > 0) waiting = entry;
      continue;
    }
    if (waiting !== null) out.push(waiting);
    waiting = null;
    out.push(typeof entry.items === 'undefined' ? entry : { ...entry, items: tidyMenu(entry.items) });
  }
  return out;
}

/** Outside of a pane nothing opens. */
const NONE: MenuApi = { open: () => null, close: () => false, isOpen: () => false, on: () => () => undefined };
const MenuContext = createContext<MenuApi>(NONE);

export function useMenu(): MenuApi {
  return useContext(MenuContext);
}

export interface MenuProviderProps {
  readonly kinRef: RefObject<HTMLElement | null>;
  readonly children?: ReactNode;
}

/** One per pane. It also turns every <select className="select"> in it into this menu. */
export function MenuProvider({ kinRef, children }: MenuProviderProps) {
  const made = useRef<{ readonly kin: HTMLElement; readonly menu: MenuController } | null>(null);
  const [api, controller] = useMemo(() => {
    /** The pane is there only once the first render is on the page. */
    const now = (): MenuController | null => {
      const kin = kinRef.current;
      if (!isDomElement(kin)) return null;
      if (made.current?.kin !== kin) {
        made.current?.menu.destroy();
        made.current = { kin, menu: createMenuController(kin, { onStateChange: (state) => menuStore.setState(state) }) };
      }
      return made.current.menu;
    };
    const menu: MenuApi = {
      open: (anchor, options) => now()?.open(anchor, { ...options, items: tidyMenu(options.items) }) ?? null,
      close: () => made.current?.menu.close() ?? false,
      isOpen: () => made.current?.menu.isOpen() ?? false,
      on: (root, selector, items, title, options) => now()?.on(root, selector, (thing) => tidyMenu(items(thing)), title, options) ?? (() => undefined),
    };
    return [menu, now] as const;
  }, [kinRef]);

  useEffect(() => {
    const stop = controller()?.adoptSelects();
    return () => {
      stop?.();
      made.current?.menu.destroy();
      made.current = null;
    };
  }, [controller]);

  return <MenuContext.Provider value={api}>{children}</MenuContext.Provider>;
}

export interface MoreProps {
  /** What can be done here, for somebody who cannot see the dots: 「这条记忆」. */
  readonly label: string;
  readonly items: MenuList | (() => MenuList);
  /** The heading of the sheet on a phone; the label by default. */
  readonly title?: string | undefined;
  readonly align?: 'start' | 'end' | undefined;
  readonly width?: number | undefined;
  readonly size?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

/** The quiet "···" at the end of a row. */
export function More({ label, items, title = label, align = 'end', width, size = 17, disabled, className }: MoreProps) {
  const menu = useMenu();
  return (
    <IconButton
      name="more"
      label={label}
      menu
      size={size}
      disabled={disabled}
      className={className === undefined ? 'more' : `more ${className}`}
      onClick={(event) => {
        event.stopPropagation();
        if (event.detail > 1) return; // the second half of a double click: it may have begun on something else
        menu.open(event.currentTarget, { items: typeof items === 'function' ? items() : items, title, align, width });
      }}
    />
  );
}

/**
 * The menus of things: right click, or press and hold on a phone, on whatever matches `selector` inside `ref`.
 * An empty list means this thing has none.
 */
export function useHeld(ref: RefObject<HTMLElement | null>, selector: string, itemsOf: (thing: HTMLElement) => MenuList, titleOf?: (thing: HTMLElement) => string | undefined, options?: HoldOptions): void {
  const menu = useMenu();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const latest = useRef({ itemsOf, titleOf });
  useEffect(() => {
    latest.current = { itemsOf, titleOf };
    if (ref.current !== root) setRoot(ref.current); // the list may have come later than the part that holds the ref
  });
  const { mouse, at, width } = options ?? {};
  useEffect(() => {
    if (!isDomElement(root)) return undefined;
    return menu.on(root, selector, (thing) => latest.current.itemsOf(thing), (thing) => latest.current.titleOf?.(thing), { mouse, at, width });
  }, [menu, root, selector, mouse, at, width]);
}
