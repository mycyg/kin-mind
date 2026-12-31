/* One menu for the whole app: a pane of glass that grows out of what you touched, and on a phone a sheet that comes up from below.
   React parts reach it through Menu.tsx. It is built by hand inside the pane and never measures anything but the pane. */
import { E, drag, enter, isDomElement, isReducedMotion, leave, release, rubber, stagger, takePress } from './motion.js';
import type { ReleaseHandle } from './motion.js';
import { iconNode } from './icons.js';
import type { IconName } from './icons.js';
import { onSystemBack } from './system-back.js';

/* What a menu holds */

export interface MenuItem {
  readonly label: string;
  /** Handed to onPick and onAim. */
  readonly value?: string | undefined;
  readonly hint?: string | undefined;
  /** Further words the search answers to. */
  readonly also?: string | undefined;
  readonly icon?: IconName | undefined;
  /** Something of one's own before the words: a swatch, a small picture. */
  readonly lead?: Node | (() => Node) | undefined;
  readonly end?: string | undefined;
  readonly danger?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  /** Makes it a switch. */
  readonly checked?: boolean | undefined;
  /** Chosen, where that cannot be read from value. */
  readonly on?: boolean | undefined;
  /** Stays out of the list until the search has this many letters. */
  readonly only?: number | undefined;
  readonly items?: readonly MenuEntry[] | undefined;
  /** What happens when it is chosen; it gets the thing the menu belongs to. */
  readonly run?: ((thing: HTMLElement) => void) | undefined;
}

export interface MenuGroup {
  readonly group: string;
}

export type MenuSeparator = '-';
export type MenuEntry = MenuItem | MenuGroup | MenuSeparator;

export interface MenuPoint {
  readonly x: number;
  readonly y: number;
  /** The thing that was pressed there. */
  readonly on?: Element | undefined;
}

export type MenuAnchor = HTMLElement | MenuPoint;
export type MenuAlign = 'start' | 'end';

export interface MenuOpenOptions {
  readonly items: readonly MenuEntry[];
  readonly title?: string | undefined;
  /** What is chosen now. Giving one makes this a list of choices instead of a list of actions. */
  readonly value?: string | undefined;
  /** true, or the words that stand in the empty field. */
  readonly search?: boolean | string | undefined;
  readonly width?: number | undefined;
  /** Two side by side: short names of one kind, like the months. */
  readonly pairs?: boolean | undefined;
  readonly align?: MenuAlign | undefined;
  /** For a switch, item.checked is what it has just become. */
  readonly onPick?: ((value: string | undefined, item: MenuItem) => void) | undefined;
  /** What one rests on is shown before it is chosen; no item means back to what it was. */
  readonly onAim?: ((value: string | undefined, item?: MenuItem) => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}

export interface MenuHandle {
  readonly id: string;
  readonly node: HTMLElement;
  /** quick: without its way out. */
  readonly close: (quick?: boolean) => void;
}

export interface MenuState {
  readonly open: boolean;
  readonly id: string | null;
  readonly title: string;
  readonly form: 'drop' | 'sheet' | null;
}

const isGroup = (entry: MenuEntry): entry is MenuGroup => typeof entry === 'object' && 'group' in entry;
const isItem = (entry: MenuEntry): entry is MenuItem => typeof entry === 'object' && !('group' in entry);

/* Where it stands */

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface SizeLike {
  readonly width: number;
  readonly height: number;
}

export interface MenuPlacementOptions {
  readonly align?: MenuAlign | undefined;
  /** Between the anchor and the menu. */
  readonly gap?: number | undefined;
  /** Kept free along every edge of the pane. */
  readonly margin?: number | undefined;
  /** Never higher than this, however much room there is. */
  readonly maxHeight?: number | undefined;
  /** Where it goes if both sides have room. */
  readonly prefer?: 'below' | 'above' | undefined;
}

export interface MenuPlacement {
  /** All lengths count from the upper left corner of the pane, as position: absolute inside it does. */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly maxHeight: number;
  readonly side: 'below' | 'above';
  /** transform-origin: the point of the menu that touches its anchor. */
  readonly origin: string;
}

/** The lower bound wins if the two cross. */
const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

/** Under this height a list is no list; it then rather covers its anchor. */
const LEAST_ROOM = 120;

/**
 * Finds the place of a menu, a note or anything else that belongs to an anchor. Pure.
 * Whatever comes in, the result lies inside the pane: the menu itself, and also top + maxHeight.
 */
export function computeMenuPlacement(kinRect: RectLike, anchorRect: RectLike, menuSize: SizeLike, options: MenuPlacementOptions = {}): MenuPlacement {
  const { align = 'start', gap = 7, maxHeight: cap = 620, prefer = 'below' } = options;
  const paneWidth = Math.max(0, kinRect.width);
  const paneHeight = Math.max(0, kinRect.height);
  const margin = clamp(options.margin ?? 12, 0, Math.min(paneWidth, paneHeight) / 2);
  const usable = paneHeight - margin * 2;

  const anchorLeft = anchorRect.left - kinRect.left;
  const anchorTop = anchorRect.top - kinRect.top;
  const anchorRight = anchorLeft + anchorRect.width;
  const anchorBottom = anchorTop + anchorRect.height;

  // an anchor may be scrolled half out of the pane, so the room beside it is never more than the pane itself
  const below = clamp(paneHeight - anchorBottom - gap - margin, 0, usable);
  const above = clamp(anchorTop - gap - margin, 0, usable);
  const want = Math.max(0, Math.min(menuSize.height, cap));
  const [here, there] = prefer === 'below' ? [below, above] : [above, below];
  const other = prefer === 'below' ? 'above' : 'below';
  const side = here >= want || here >= there ? prefer : other;
  const room = Math.max(side === 'below' ? below : above, Math.min(want, LEAST_ROOM, usable));

  const width = Math.min(Math.max(0, menuSize.width), paneWidth - margin * 2);
  const height = Math.min(want, room);
  const left = clamp(align === 'end' ? anchorRight - width : anchorLeft, margin, paneWidth - margin - width);
  const top = clamp(side === 'below' ? anchorBottom + gap : anchorTop - gap - height, margin, paneHeight - margin - height);
  // it hangs from its upper edge: growing later, it may not grow out of the pane
  const maxHeight = Math.max(0, Math.min(cap, room, paneHeight - margin - top));
  const pointer = clamp((anchorLeft + anchorRight) / 2 - left, Math.min(14, width / 2), Math.max(width / 2, width - 14));

  return { left, top, width, height, maxHeight, side, origin: `${pointer.toFixed(0)}px ${side === 'below' ? '0%' : '100%'}` };
}

/* What the parts around it ask */

/** Whether a menu stands open in this pane. It is on top of everything, so Escape is meant for it. */
export function hasOpenMenu(kinEl: HTMLElement): boolean {
  return kinEl.querySelector(':scope > .menu:not([data-gone])') !== null;
}

/** Whether keys are meant for this pane: the focus is in it, or nowhere. A field of the host keeps its own shortcuts. */
export function paneHasKeyboard(kinEl: HTMLElement): boolean {
  const focus = kinEl.ownerDocument.activeElement;
  return focus === null || focus === kinEl.ownerDocument.body || kinEl.contains(focus);
}

/* The controller */

export interface MenuControllerOptions {
  /** Told whenever a menu opens or goes; menuStore.setState fits. */
  readonly onStateChange?: ((state: MenuState) => void) | undefined;
  /** Words of its own, in the language of the pane. */
  readonly labels?: Partial<MenuLabels> | undefined;
}

export interface MenuLabels {
  readonly menu: string;
  readonly find: string;
  readonly findInMenu: string;
  readonly found: string;
  readonly nothing: string;
  readonly back: string;
}

const LABELS: MenuLabels = { menu: '菜单', find: '搜索', findInMenu: '搜索菜单', found: '找到的', nothing: '未找到匹配项', back: '返回' };

export interface HoldOptions {
  /** Press and hold works with a mouse as well. */
  readonly mouse?: boolean | undefined;
  /** thing: the menu stands at the thing itself instead of under the finger. */
  readonly at?: 'point' | 'thing' | undefined;
  readonly width?: number | undefined;
}

export interface MenuController {
  /** Opens a menu, or closes it if it already stands at this anchor (null). */
  readonly open: (anchor: MenuAnchor, options: MenuOpenOptions) => MenuHandle | null;
  /** False if none was open. */
  readonly close: (quick?: boolean) => boolean;
  readonly isOpen: () => boolean;
  /** A menu that belongs to a thing: right click, or press and hold on a phone. Returns the way to stop. */
  readonly on: (root: HTMLElement, selector: string, items: (thing: HTMLElement) => readonly MenuEntry[], title?: (thing: HTMLElement) => string | undefined, options?: HoldOptions) => () => void;
  /** The browser's own dropdowns (select.select) inside the pane open this menu; data-native keeps one as it is. Returns the way to stop. */
  readonly adoptSelects: () => () => void;
  /** Closes what is open. */
  readonly destroy: () => void;
}

interface Row {
  readonly item: MenuItem;
  readonly element: HTMLButtonElement;
}

interface Level {
  readonly title: string;
  readonly items: readonly MenuEntry[];
  readonly parent?: MenuItem;
}

interface ActiveMenu {
  readonly anchor: MenuAnchor;
  readonly node: HTMLElement;
  readonly scrim: HTMLElement | null;
  /** Takes its listeners away and gives the focus back. Runs once. */
  readonly settle: () => void;
}

type Child = Node | string | null;
type Attributes = Readonly<Record<string, string | boolean | null | undefined>>;

/** A pane narrower than this gets the sheet from below. */
const PHONE = 600;
let menuSerial = 0;
/** A thing may lie inside another thing with a menu of its own: the inner one takes the press. */
const heldPresses = new WeakSet<Event>();

export function createMenuController(kinEl: HTMLElement, config: MenuControllerOptions = {}): MenuController {
  const doc = kinEl.ownerDocument;
  const labels: MenuLabels = { ...LABELS, ...config.labels };
  let active: ActiveMenu | null = null;

  function make<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes, ...children: readonly Child[]): HTMLElementTagNameMap[K] {
    const element = doc.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (value === null || value === undefined || value === false) continue;
      element.setAttribute(name, value === true ? '' : value);
    }
    element.append(...children.filter((child): child is Node | string => child !== null));
    return element;
  }

  const glyph = (name: IconName, size = 17): HTMLElement => make('span', { class: 'menu-icon', 'aria-hidden': 'true' }, iconNode(doc, name, size));

  /** Everything at every level, without the levels: what the search looks through. */
  function flatten(entries: readonly MenuEntry[]): MenuEntry[] {
    return entries.flatMap((entry) => (isItem(entry) && entry.items !== undefined ? (entry.disabled ? [] : flatten(entry.items)) : [entry]));
  }

  function open(anchor: MenuAnchor, options: MenuOpenOptions): MenuHandle | null {
    if (active !== null && active.anchor === anchor) {
      close();
      return null;
    }
    close(true);

    const sheet = kinEl.clientWidth < PHONE;
    const element = 'nodeType' in anchor ? anchor : null;
    const pressed = 'nodeType' in anchor ? anchor : (anchor.on ?? null);
    const thing = isDomElement(pressed) ? pressed : kinEl;
    const id = `lg-menu-${++menuSerial}`;
    const title = options.title ?? '';
    const choosing = options.value !== undefined;
    const focusBefore = doc.activeElement;
    const levels: Level[] = [{ title, items: options.items }];
    const switched = new Map<MenuItem, boolean>();

    const lens = make('i', { class: 'menu-lens', 'aria-hidden': 'true' });
    const pairs = options.pairs === true;
    const list = make('div', { class: 'menu-list', 'data-pairs': pairs, id, role: choosing ? 'listbox' : 'menu', tabindex: '-1', 'aria-label': title || labels.menu });
    const head = make('header', { class: 'menu-head' });
    const find =
      options.search === undefined || options.search === false
        ? null
        : make('input', { class: 'menu-find', type: 'search', placeholder: typeof options.search === 'string' ? options.search : labels.find, 'aria-label': labels.findInMenu, autocomplete: 'off', spellcheck: 'false', 'aria-controls': id });
    const pale = pressed?.closest('[data-milk], .sheet[data-off]') != null; // off the record its glass is pale too
    const node = make('div', { class: 'menu glass', 'data-form': sheet ? 'sheet' : 'drop', 'data-milk': pale }, sheet ? make('div', { class: 'menu-grip', 'aria-hidden': 'true' }) : null, head, find, list);
    const scrim = sheet ? make('div', { class: 'menu-scrim' }) : null;
    const keyboard: HTMLElement = find ?? list;

    let rows: Row[] = [];
    let aimed = -1;
    let typed = '';
    let typedAt = 0;
    let trying: ReturnType<typeof setTimeout> | undefined;
    let picking: ReturnType<typeof setTimeout> | undefined;
    let tried = false;
    const undo: Array<() => void> = [];

    const isOn = (item: MenuItem): boolean => {
      if (item.on !== undefined) return item.on;
      if (item.checked !== undefined) return switched.get(item) ?? item.checked;
      return choosing && item.value === options.value;
    };
    const holdsChosen = (item: MenuItem): boolean => (item.items ?? []).some((entry) => isItem(entry) && (entry.items !== undefined ? holdsChosen(entry) : choosing && entry.value === options.value));

    function rowOf(item: MenuItem, index: number): HTMLButtonElement {
      const on = isOn(item);
      const toggles = item.checked !== undefined;
      const lead = item.lead === undefined ? null : typeof item.lead === 'function' ? item.lead() : item.lead;
      const tail = item.items !== undefined ? glyph('chev-right', 15) : toggles || choosing ? make('span', { class: 'menu-tick' }) : null;
      const row = make(
        'button',
        {
          type: 'button',
          class: 'menu-item',
          id: `${id}-${index}`,
          role: toggles ? 'menuitemcheckbox' : choosing ? 'option' : 'menuitem',
          tabindex: '-1',
          disabled: item.disabled,
          'data-danger': item.danger,
          'data-on': on || holdsChosen(item),
          'aria-selected': choosing && !toggles ? String(on) : null,
          'aria-checked': toggles ? String(on) : null,
          'aria-haspopup': item.items !== undefined ? 'true' : null,
        },
        item.icon === undefined ? null : glyph(item.icon),
        lead === null ? null : make('span', { class: 'menu-lead' }, lead),
        make('span', { class: 'menu-text' }, item.label, item.hint === undefined ? null : make('small', {}, item.hint)),
        item.end === undefined ? null : make('span', { class: 'menu-end' }, item.end),
        tail,
      );
      row.addEventListener('pointerenter', (event) => {
        if (event.pointerType !== 'touch') aim(index);
      });
      row.addEventListener('click', () => pick(index));
      return row;
    }

    /** direction: 1 one level down, -1 one level up, 0 in place. */
    function draw(direction: -1 | 0 | 1, parent?: MenuItem): void {
      resetAim();
      const level = levels[levels.length - 1] ?? { title, items: options.items };
      const query = find === null ? '' : find.value.trim().toLowerCase();
      const entries = query === '' ? level.items : flatten(options.items);
      const parts: HTMLElement[] = [];
      let group: string | null = null;
      rows = [];
      for (const entry of entries) {
        if (entry === '-') {
          if (query === '') parts.push(make('hr', {}));
          continue;
        }
        if (isGroup(entry)) {
          group = entry.group;
          continue;
        }
        if (entry.only !== undefined && query.length < entry.only) continue; // too many to stand there: they only answer to words
        if (query !== '' && !`${entry.label} ${entry.hint ?? ''} ${entry.also ?? ''}`.toLowerCase().includes(query)) continue;
        if (group !== null) {
          parts.push(make('div', { class: 'menu-group', role: 'presentation' }, group));
          group = null;
        }
        const row = rowOf(entry, rows.length);
        rows.push({ item: entry, element: row });
        parts.push(row);
      }
      if (rows.length === 0) parts.push(make('p', { class: 'menu-none', role: 'status' }, labels.nothing));

      const deep = levels.length > 1 && query === '';
      const back = deep ? make('button', { type: 'button', class: 'menu-back', 'aria-label': labels.back }, glyph('chev-left', 16)) : null;
      back?.addEventListener('click', () => up());
      const heading = query === '' ? level.title : labels.found;
      head.replaceChildren(...[back, (deep || sheet) && heading !== '' ? make('b', {}, heading) : null].filter((child): child is HTMLElement => child !== null));
      head.hidden = head.childElementCount === 0;

      list.replaceChildren(lens, ...parts);
      aimed = -1;
      lens.style.opacity = '0';
      keyboard.removeAttribute('aria-activedescendant');

      if (query !== '') {
        const starts = (test: (label: string) => boolean): number => rows.findIndex((row) => !row.element.disabled && test(row.item.label.toLowerCase()));
        const exact = starts((label) => label === query);
        const nearest = exact >= 0 ? exact : starts((label) => label.startsWith(query));
        list.scrollTop = 0;
        aim(nearest >= 0 ? nearest : starts(() => true), true);
      } else {
        // the lens is for one of many; a switch has its dot
        let chosen = rows.findIndex((row) => !row.element.disabled && (parent ? row.item === parent : row.item.checked === undefined && row.element.hasAttribute('data-on')));
        if (chosen < 0 && direction === 1) chosen = rows.findIndex((row) => !row.element.disabled);
        const row = rows[chosen]?.element;
        list.scrollTop = row === undefined ? 0 : Math.max(0, row.offsetTop - list.clientHeight / 2 + 20);
        if (chosen >= 0) aim(chosen, true);
      }
      if (direction !== 0) stagger(parts.slice(0, 9), { from: direction > 0 ? 'right' : 'left', distance: 22, scale: 1, spring: 'menu' }, 12);
      if (!sheet && node.isConnected) place();
      else {
        const target = rows[aimed];
        if (target) reveal(target.element);
      }
    }

    /** Only the list itself scrolls: scrollIntoView would move the page of the host along. */
    function reveal(row: HTMLElement): void {
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < list.scrollTop) list.scrollTop = Math.max(0, top - 7);
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 7;
    }

    function aim(index: number, quick = false): void {
      if (active?.node !== node || picking !== undefined) return;
      const row = rows[index];
      if (row === undefined || row.element.disabled) return;
      rows[aimed]?.element.removeAttribute('data-lit');
      aimed = index;
      row.element.setAttribute('data-lit', '');
      const jump = quick || lens.style.opacity === '0';
      if (jump) lens.style.transition = 'none';
      lens.style.transform = `translate(${pairs ? row.element.offsetLeft - lens.offsetLeft : 0}px, ${row.element.offsetTop}px)`;
      if (pairs) lens.style.width = `${row.element.offsetWidth}px`;
      lens.style.height = `${row.element.offsetHeight}px`;
      lens.style.opacity = '1';
      lens.toggleAttribute('data-danger', row.item.danger === true);
      if (jump) {
        void lens.offsetWidth;
        lens.style.transition = '';
      }
      keyboard.setAttribute('aria-activedescendant', row.element.id);
      if (!quick) attempt(row.item);
    }

    function resetAim(): void {
      clearTimeout(trying);
      if (tried) options.onAim?.(undefined);
      tried = false;
    }

    function attempt(item: MenuItem): void {
      if (options.onAim === undefined) return;
      clearTimeout(trying);
      if (item.items !== undefined) return resetAim();
      trying = setTimeout(() => {
        tried = true;
        options.onAim?.(item.value, item);
      }, 160);
    }

    function step(by: 1 | -1): void {
      const total = rows.length;
      let index = aimed < 0 && by < 0 ? 0 : aimed;
      for (let turn = 0; turn < total; turn++) {
        index = (index + by + total) % total;
        const row = rows[index];
        if (row !== undefined && !row.element.disabled) {
          aim(index);
          reveal(row.element);
          return;
        }
      }
    }

    function pick(index: number): void {
      if (active?.node !== node || picking !== undefined) return;
      const row = rows[index];
      if (row === undefined || row.element.disabled) return;
      const { item, element: button } = row;
      if (item.items !== undefined) {
        levels.push({ title: item.label, items: item.items, parent: item });
        if (find !== null) find.value = '';
        draw(1);
        stay();
        return;
      }
      if (item.checked !== undefined) {
        const checked = !(switched.get(item) ?? item.checked);
        switched.set(item, checked);
        button.setAttribute('aria-checked', String(checked));
        button.toggleAttribute('data-on', checked);
        options.onPick?.(item.value, { ...item, checked });
        item.run?.(thing);
        return;
      }
      aim(index, true);
      if (choosing) {
        for (const other of rows) other.element.removeAttribute('data-on');
        button.setAttribute('data-on', '');
      }
      lens.setAttribute('data-pressed', '');
      clearTimeout(trying);
      const done = (): void => {
        if (active?.node !== node) return;
        tried = false;
        close();
        options.onPick?.(item.value, item);
        item.run?.(thing);
      };
      if (isReducedMotion()) done();
      else picking = setTimeout(done, 90);
    }

    function up(): boolean {
      if (levels.length < 2) return false;
      const parent = levels.pop()?.parent;
      if (find) find.value = '';
      draw(-1, parent);
      stay();
      return true;
    }

    /** The row that was pressed is gone; the keyboard goes on from here. On a phone the field would bring its keys up. */
    function stay(): void {
      (sheet ? list : keyboard).focus({ preventScroll: true });
    }

    function isBroken({ element: button }: Row): boolean {
      const words = button.querySelector('.menu-text')?.firstChild;
      if (words == null || words.nodeType !== 3) return false;
      const range = doc.createRange();
      range.selectNodeContents(words);
      return typeof range.getClientRects === 'function' && range.getClientRects().length > 1;
    }

    function place(): void {
      const kinRect = kinEl.getBoundingClientRect();
      const anchorRect: RectLike = 'nodeType' in anchor ? anchor.getBoundingClientRect() : { left: anchor.x, top: anchor.y, width: 0, height: 0 };
      const widest = kinRect.width - 24;
      let width = Math.min(widest, options.width ?? Math.max(anchorRect.width, 208));
      node.style.maxHeight = 'none';
      node.style.width = `${width}px`;
      while (width < Math.min(widest, 320) && rows.some(isBroken)) {
        width = Math.min(widest, width + 14); // a name stays on one line
        node.style.width = `${width}px`;
      }
      const at = computeMenuPlacement(kinRect, anchorRect, { width: node.offsetWidth, height: node.offsetHeight }, { align: options.align, gap: element === null ? 4 : 7 });
      node.style.left = `${at.left}px`;
      node.style.top = `${at.top}px`;
      node.style.maxHeight = `${at.maxHeight}px`;
      node.style.transformOrigin = at.origin;
      node.setAttribute('data-side', at.side);
      // with their width the rows may have wrapped, and only now is the list as high as it will be
      const row = rows[aimed];
      if (row !== undefined) {
        aim(aimed, true);
        reveal(row.element);
      }
    }

    /** On a phone the sheet follows the finger and is let go downwards. Its entries are a handle too: at the top of the list a pull down is for the glass, not for scrolling. */
    function slide(veil: HTMLElement): void {
      let spring: ReleaseHandle | undefined;
      let from = 0;
      let taken = false;
      let height = 0;
      const onTouchStart = (event: TouchEvent): void => {
        from = event.touches[0]?.clientY ?? 0;
        taken = false;
      };
      const onTouchMove = (event: TouchEvent): void => {
        const now = event.touches[0]?.clientY ?? 0;
        if (event.cancelable && (taken || (list.scrollTop <= 0 && now > from))) event.preventDefault();
      };
      list.addEventListener('touchstart', onTouchStart, { passive: true });
      list.addEventListener('touchmove', onTouchMove, { passive: false });
      undo.push(() => {
        spring?.stop();
        list.removeEventListener('touchstart', onTouchStart);
        list.removeEventListener('touchmove', onTouchMove);
      });
      undo.push(
        drag(node, {
          axis: 'y',
          onStart: (event, distance) => {
            height = node.offsetHeight;
            const inList = event.target instanceof Element && event.target.closest('.menu-list') !== null;
            taken = inList ? list.scrollTop <= 0 && distance > 0 : true;
            if (taken) {
              spring?.stop();
              node.getAnimations?.().forEach((animation) => animation.cancel());
            }
            return taken;
          },
          onMove: (distance) => {
            node.style.transform = `translateY(${distance > 0 ? distance : rubber(distance, 120)}px)`;
            veil.style.opacity = String(Math.max(0, 1 - Math.max(0, distance) / height));
          },
          onEnd: (distance, velocity, event) => {
            if (event.type !== 'pointercancel' && (distance > height * 0.38 || velocity > 620)) {
              fall(distance, Math.max(velocity, 300), height, veil);
              return;
            }
            veil.style.opacity = '1';
            spring = release({
              from: distance > 0 ? distance : rubber(distance, 120),
              velocity,
              onUpdate: (y) => {
                node.style.transform = `translateY(${y}px)`;
              },
            });
          },
        }),
      );
    }

    /** Let go: it keeps the speed of the finger until it is below the pane. */
    function fall(from: number, velocity: number, height: number, veil: HTMLElement): void {
      if (active?.node !== node) return;
      active = null;
      settle();
      node.setAttribute('data-gone', '');
      node.style.pointerEvents = 'none';
      veil.style.pointerEvents = 'none';
      veil.style.opacity = '0';
      let handle: ReleaseHandle | null = null;
      const end = (): void => {
        handle?.stop();
        node.remove();
        veil.remove();
      };
      handle = release({
        from,
        to: height + 90,
        velocity,
        k: 180,
        c: 26,
        onUpdate: (y) => {
          node.style.transform = `translateY(${y}px)`;
          if (y > height + 24) end();
        },
        onRest: end,
      });
    }

    function onKey(event: KeyboardEvent): void {
      if (event.isComposing || !paneHasKeyboard(kinEl) || kinEl.querySelector('.finder[data-on]')) return;
      const { key } = event;
      const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
      const take = (): void => {
        event.preventDefault();
        event.stopPropagation();
      };
      const inField = find !== null && doc.activeElement === find;
      const caretFree = !inField || find.value === '';
      const row = rows[aimed];
      if (key === 'Escape') {
        take();
        if (!up()) close();
      } else if (pairs && aimed >= 0 && (key === 'ArrowDown' || key === 'ArrowUp')) {
        take();
        const next = rows[aimed + (key === 'ArrowDown' ? 2 : -2)];
        if (next === undefined) return;
        aim(rows.indexOf(next));
        reveal(next.element);
      } else if (pairs && aimed >= 0 && row?.item.items === undefined && (key === 'ArrowRight' ? aimed % 2 === 0 : key === 'ArrowLeft' && aimed % 2 === 1)) {
        take();
        step(key === 'ArrowRight' ? 1 : -1);
      } else if (key === 'ArrowDown') {
        take();
        step(1);
      } else if (key === 'ArrowUp') {
        take();
        step(-1);
      } else if (key === 'Home' && caretFree) {
        take();
        aimed = -1;
        for (const other of rows) other.element.removeAttribute('data-lit');
        step(1);
      } else if (key === 'End' && caretFree) {
        take();
        rows[aimed]?.element.removeAttribute('data-lit');
        aimed = 0;
        step(-1);
      } else if (key === 'Enter' || (key === ' ' && !inField)) {
        take();
        pick(aimed);
      } else if (key === 'ArrowRight' && caretFree) {
        if (row?.item.items === undefined) return;
        take();
        pick(aimed);
      } else if (key === 'ArrowLeft' && caretFree) {
        take();
        up();
      } else if (key === 'Tab') {
        close();
      } else if (find === null && key.length === 1 && plain) {
        event.stopPropagation();
        const now = event.timeStamp;
        typed = now - typedAt < 700 ? typed + key.toLowerCase() : key.toLowerCase();
        typedAt = now;
        const index = rows.findIndex((other) => !other.element.disabled && other.item.label.toLowerCase().startsWith(typed));
        const target = rows[index];
        if (target !== undefined) {
          aim(index);
          reveal(target.element);
        }
      }
    }

    let settled = false;
    function settle(): void {
      if (settled) return;
      settled = true;
      clearTimeout(picking);
      resetAim();
      for (const stop of undo.splice(0)) stop();
      if (element !== null) {
        element.setAttribute('aria-expanded', 'false');
        element.removeAttribute('data-menu-open');
      }
      if (node.contains(doc.activeElement)) {
        const back = element ?? focusBefore;
        if (back !== null && 'focus' in back) (back as HTMLElement).focus({ preventScroll: true });
      }
      config.onStateChange?.({ open: false, id: null, title: '', form: null });
      options.onClose?.();
    }

    /* it opens */
    if (scrim !== null) {
      scrim.addEventListener('click', () => close());
      kinEl.append(scrim);
    }
    kinEl.append(node);
    active = { anchor, node, scrim, settle };
    draw(0);

    const entries = Array.from(list.querySelectorAll<HTMLElement>('.menu-item, .menu-group')).slice(0, 9);
    if (scrim !== null) {
      node.style.transform = 'translateY(0)';
      if (isReducedMotion()) {
        enter(node);
      } else {
        enter(node, { distance: node.offsetHeight, scale: 1, fade: false });
        stagger(entries, { distance: 14, delay: 60 }, 16);
      }
      slide(scrim);
    } else {
      const above = node.getAttribute('data-side') === 'above';
      if (isReducedMotion() || typeof node.animate !== 'function') {
        enter(node);
      } else {
        node.animate([{ transform: `translateY(${above ? 6 : -6}px) scale(.94)`, opacity: 0 }, { opacity: 1, offset: 0.3 }, { transform: 'none', opacity: 1 }], { ...E.menu });
        stagger(entries, { from: above ? 'below' : 'above', distance: 6, scale: 1, spring: 'menu' }, 11);
      }
    }

    find?.addEventListener('input', () => draw(0));
    stay();
    if (element !== null) {
      element.setAttribute('aria-expanded', 'true');
      element.setAttribute('data-menu-open', '');
    }

    /* and listens until it goes */
    const view = doc.defaultView;
    const onDown = (event: Event): void => {
      const target = event.target instanceof Node ? event.target : null;
      if (node.contains(target) || scrim?.contains(target) === true || element?.contains(target) === true) return;
      close();
    };
    const born = performance.now();
    const onScroll = (event: Event): void => {
      if (sheet || performance.now() - born < 160 || (event.target instanceof Node && node.contains(event.target))) return;
      close();
    };
    doc.addEventListener('keydown', onKey, true);
    undo.push(() => doc.removeEventListener('keydown', onKey, true));
    undo.push(onSystemBack(() => void close()));
    // the press that opened it is still on its way up
    const later = setTimeout(() => {
      doc.addEventListener('pointerdown', onDown, true);
      doc.addEventListener('scroll', onScroll, true);
    }, 0);
    undo.push(() => {
      clearTimeout(later);
      doc.removeEventListener('pointerdown', onDown, true);
      doc.removeEventListener('scroll', onScroll, true);
    });
    const { width: bornWidth, height: bornHeight } = kinEl.getBoundingClientRect();
    if (typeof ResizeObserver === 'function') {
      // it watches the pane, not the window: a host may resize one without the other
      const observer = new ResizeObserver(() => {
        const now = kinEl.getBoundingClientRect();
        const keys = sheet && now.width === bornWidth; // only the keyboard of a phone came up
        if (!keys && (now.width !== bornWidth || now.height !== bornHeight)) close(true);
      });
      observer.observe(kinEl);
      undo.push(() => observer.disconnect());
    } else if (view !== null) {
      const onResize = (): void => {
        close(true);
      };
      view.addEventListener('resize', onResize);
      undo.push(() => view.removeEventListener('resize', onResize));
    }

    config.onStateChange?.({ open: true, id, title, form: sheet ? 'sheet' : 'drop' });
    return {
      id,
      node,
      close: (quick) => {
        if (active?.node === node) close(quick);
      },
    };
  }

  function close(quick = false): boolean {
    if (active === null) return false;
    const { node, scrim, settle } = active;
    active = null;
    settle();
    node.setAttribute('data-gone', '');
    node.style.pointerEvents = 'none';
    if (scrim !== null) {
      scrim.style.opacity = '0';
      scrim.style.pointerEvents = 'none';
    }
    const gone = (): void => {
      node.remove();
      scrim?.remove();
    };
    if (quick || typeof node.animate !== 'function') {
      gone();
    } else if (isReducedMotion()) {
      void leave(node).then(gone);
    } else if (scrim !== null) {
      node
        .animate([{ transform: node.style.transform || 'none' }, { transform: 'translateY(105%)' }], { duration: 230, easing: 'cubic-bezier(.4,0,.7,.2)', fill: 'forwards' })
        .finished.then(gone, gone);
    } else {
      node
        .animate([{ transform: 'none', opacity: 1 }, { transform: 'scale(.955)', opacity: 0 }], { duration: 140, easing: E.leave.easing, fill: 'forwards' })
        .finished.then(gone, gone);
    }
    return true;
  }

  /** The finger that held a thing until its menu came is still down. When it lifts, that is not a click on whatever lies there now. */
  function eatNextClick(): void {
    const swallow = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    const lifted = (): void => {
      doc.removeEventListener('pointerup', lifted, true);
      doc.removeEventListener('pointercancel', lifted, true);
      setTimeout(() => doc.removeEventListener('click', swallow, true), 120);
    };
    doc.addEventListener('click', swallow, true);
    doc.addEventListener('pointerup', lifted, true);
    doc.addEventListener('pointercancel', lifted, true);
  }

  const on: MenuController['on'] = (root, selector, items, title, options = {}) => {
    const { mouse = false, at: where = 'point', width } = options;
    let hold: ReturnType<typeof setTimeout> | undefined;
    let from: readonly [number, number] = [0, 0];

    const show = (thing: HTMLElement, x: number, y: number): void => {
      const entries = items(thing);
      if (entries.length === 0) return;
      thing.setAttribute('data-held', '');
      open(where === 'thing' ? thing : { x, y, on: thing }, { title: title?.(thing), items: entries, width, onClose: () => thing.removeAttribute('data-held') });
    };
    /** What one writes in keeps the menu of the system: it can paste. */
    const thingAt = (event: Event): HTMLElement | null =>
      event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]') === null ? event.target.closest<HTMLElement>(selector) : null;
    const drop = (): void => {
      clearTimeout(hold);
      hold = undefined;
    };
    const onContext = (event: MouseEvent): void => {
      const thing = event.defaultPrevented ? null : thingAt(event);
      if (thing === null) return;
      event.preventDefault();
      drop();
      if (thing.hasAttribute('data-held')) return;
      const box = thing.getBoundingClientRect();
      const byKey = event.clientX === 0 && event.clientY === 0;
      show(thing, byKey ? box.left + 20 : event.clientX, byKey ? box.bottom - 6 : event.clientY);
    };
    const onPress = (event: PointerEvent): void => {
      if (event.button !== 0 || (event.pointerType !== 'touch' && !mouse) || heldPresses.has(event)) return;
      const thing = thingAt(event);
      if (thing === null) return;
      heldPresses.add(event);
      drop();
      from = [event.clientX, event.clientY];
      hold = setTimeout(() => {
        hold = undefined;
        doc.defaultView?.navigator.vibrate?.(8);
        eatNextClick();
        takePress(doc);
        show(thing, from[0], from[1]);
      }, 430);
    };
    const onTravel = (event: PointerEvent): void => {
      if (hold !== undefined && Math.hypot(event.clientX - from[0], event.clientY - from[1]) > 8) drop();
    };

    root.addEventListener('contextmenu', onContext);
    root.addEventListener('pointerdown', onPress);
    // on the document: a swipe may have taken the finger away from root
    doc.addEventListener('pointermove', onTravel, true);
    doc.addEventListener('pointerup', drop, true);
    doc.addEventListener('pointercancel', drop, true);
    return () => {
      drop();
      root.removeEventListener('contextmenu', onContext);
      root.removeEventListener('pointerdown', onPress);
      doc.removeEventListener('pointermove', onTravel, true);
      doc.removeEventListener('pointerup', drop, true);
      doc.removeEventListener('pointercancel', drop, true);
    };
  };

  function openSelect(select: HTMLSelectElement): void {
    const items: MenuEntry[] = [];
    const add = (option: HTMLOptionElement): void => {
      items.push({ value: option.value, label: (option.textContent ?? '').trim(), hint: option.getAttribute('data-hint') ?? undefined, disabled: option.disabled });
    };
    for (const child of Array.from(select.children)) {
      if (child instanceof HTMLOptGroupElement) {
        items.push({ group: child.label });
        for (const option of child.querySelectorAll('option')) add(option);
      } else if (child instanceof HTMLOptionElement && !child.hidden && !(child.disabled && child.value === '')) {
        add(child);
      }
    }
    const title = select.getAttribute('aria-label') ?? select.labels[0]?.firstChild?.textContent?.trim() ?? '';
    open(select, {
      title,
      items,
      value: select.value,
      search: items.length > 12,
      onPick: (value) => {
        if (value === undefined || (select.value === value && select.selectedIndex >= 0)) return;
        select.value = value;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
      },
    });
  }

  const adoptSelects: MenuController['adoptSelects'] = () => {
    const ours = (event: Event): HTMLSelectElement | null => {
      const select = event.target instanceof Element ? event.target.closest<HTMLSelectElement>('select.select') : null;
      return select !== null && !select.disabled && !select.hasAttribute('data-native') ? select : null;
    };
    let touched: readonly [number, number] | null = null;
    const onMouse = (event: MouseEvent): void => {
      const select = ours(event);
      if (select === null || event.button !== 0) return;
      event.preventDefault();
      select.focus({ preventScroll: true });
      openSelect(select);
    };
    const onTouchStart = (event: TouchEvent): void => {
      const touch = event.touches[0];
      touched = touch !== undefined && ours(event) !== null ? [touch.clientX, touch.clientY] : null;
    };
    const onTouchEnd = (event: TouchEvent): void => {
      const select = ours(event);
      const touch = event.changedTouches[0];
      if (select === null || touch === undefined || touched === null) return;
      if (Math.hypot(touch.clientX - touched[0], touch.clientY - touched[1]) >= 10) return;
      event.preventDefault();
      openSelect(select);
    };
    const onSelectKey = (event: KeyboardEvent): void => {
      const select = ours(event);
      if (select === null || active !== null || !['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      openSelect(select);
    };
    kinEl.addEventListener('mousedown', onMouse, true);
    kinEl.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    kinEl.addEventListener('touchend', onTouchEnd, { capture: true, passive: false });
    kinEl.addEventListener('keydown', onSelectKey, true);
    return () => {
      kinEl.removeEventListener('mousedown', onMouse, true);
      kinEl.removeEventListener('touchstart', onTouchStart, true);
      kinEl.removeEventListener('touchend', onTouchEnd, true);
      kinEl.removeEventListener('keydown', onSelectKey, true);
    };
  };

  return {
    open,
    close,
    isOpen: () => active !== null,
    on,
    adoptSelects,
    destroy: () => {
      close(true);
    },
  };
}
