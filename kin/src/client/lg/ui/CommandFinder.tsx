/* Anything, by name. Cmd or Ctrl+K opens it over the pane, and only over the pane.
   Whether it is open stands in navStore.finderOpen, so any button can open it. It wears the parts of the menu (menu.css). */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, RefObject } from 'react';
import { navStore, setFinderOpen, useStore } from '../store.js';
import { GlassIcon, IconButton } from './Controls.js';
import type { IconName } from './icons.js';
import { paneHasKeyboard } from './Menu.js';
import { isDomElement, paneOf, pull, release, rubber } from './motion.js';
import type { ReleaseHandle } from './motion.js';
import { useEscape } from './useEscape.js';

export interface FinderItem {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  /** Things of one group stand together, in the order in which their groups first appear. */
  readonly group?: string | undefined;
  /** Further words it answers to: other names, pinyin. */
  readonly keywords?: string | undefined;
  readonly icon?: IconName | undefined;
  /** What a task is doing, as a point of colour instead of a sign. */
  readonly state?: 'needs' | 'running' | 'done' | 'away' | undefined;
  /** Stays out of the list until so many letters have been typed: there are too many of its kind to stand there. */
  readonly only?: number | undefined;
  /** At the far end: a shortcut, a count. */
  readonly end?: string | undefined;
  readonly run: () => void;
}

export interface FinderSection {
  readonly group: string;
  readonly items: readonly FinderItem[];
}

export interface CommandFinderLabels {
  readonly finder: string;
  readonly placeholder: string;
  readonly nothing: string;
}

const LABELS: CommandFinderLabels = { finder: '全局搜索', placeholder: '找页面、事情或设置', nothing: '未找到匹配项' };

export interface CommandFinderProps {
  readonly kinRef: RefObject<HTMLElement | null>;
  readonly items: readonly FinderItem[];
  readonly labels?: Partial<CommandFinderLabels> | undefined;
}

/**
 * Every word that was typed has to occur somewhere. What begins with them comes first in its group;
 * otherwise the order stays as it was given. Pure.
 */
export function filterFinderItems(items: readonly FinderItem[], query: string): FinderSection[] {
  const asked = query.trim().toLowerCase();
  const words = asked.split(/\s+/).filter((word) => word !== '');
  const sections = new Map<string, { first: FinderItem[]; rest: FinderItem[] }>();
  for (const item of items) {
    if (item.only !== undefined && asked.length < item.only) continue;
    const label = item.label.toLowerCase();
    const all = `${label} ${item.hint ?? ''} ${item.keywords ?? ''} ${item.group ?? ''}`.toLowerCase();
    if (!words.every((word) => all.includes(word))) continue;
    const group = item.group ?? '';
    const section = sections.get(group) ?? { first: [], rest: [] };
    sections.set(group, section);
    (asked !== '' && label.startsWith(asked) ? section.first : section.rest).push(item);
  }
  return Array.from(sections, ([group, { first, rest }]) => ({ group, items: [...first, ...rest] }));
}

let finderSerial = 0;

export function CommandFinder({ kinRef, items, labels }: CommandFinderProps) {
  const text: CommandFinderLabels = { ...LABELS, ...labels };
  const open = useStore(navStore, (state) => state.finderOpen);
  const [uid] = useState<string>(() => `lg-finder-${++finderSerial}`);
  const [query, setQuery] = useState<string>('');
  const [aimed, setAimed] = useState<number>(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lensRef = useRef<HTMLElement | null>(null);

  const sections = useMemo(() => filterFinderItems(items, query), [items, query]);
  const flat = useMemo(() => sections.flatMap((section) => section.items), [sections]);
  // the list may have become shorter since something was aimed at
  const active = Math.min(aimed, flat.length - 1);
  const optionId = (index: number): string => `${uid}-${index}`;

  /* out of sight, out of reach; open, it has the keyboard, and it gives it back */
  useLayoutEffect(() => {
    if (!open) {
      setQuery('');
      setAimed(0);
    }
    const root = rootRef.current;
    if (!isDomElement(root)) return undefined;
    (root as HTMLElement & { inert: boolean }).inert = !open;
    if (!open) return undefined;
    const doc = root.ownerDocument;
    const before = doc.activeElement;
    fieldRef.current?.focus({ preventScroll: true });
    fieldRef.current?.select(); // words left over from last time give way to new ones
    return () => {
      const now = doc.activeElement;
      const lost = now === null || now === doc.body || root.contains(now);
      if (lost && isDomElement(before) && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [open]);

  /* the lens lies under what is aimed at; only the list itself scrolls */
  useLayoutEffect(() => {
    const list = listRef.current;
    const lens = lensRef.current;
    if (!isDomElement(list) || !isDomElement(lens)) return;
    const row = list.querySelector<HTMLElement>('[data-lit]');
    if (row === null) {
      lens.style.opacity = '0';
      return;
    }
    const jump = lens.style.opacity !== '1';
    if (jump) lens.style.transition = 'none';
    lens.style.transform = `translateY(${row.offsetTop}px)`;
    lens.style.height = `${row.offsetHeight}px`;
    lens.style.opacity = '1';
    if (jump) {
      void lens.offsetWidth;
      lens.style.transition = '';
    }
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (active === 0) list.scrollTop = 0;
    else if (top < list.scrollTop) list.scrollTop = top - 7;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 7;
  }, [active, flat, open]);

  const close = useCallback((): void => {
    setFinderOpen(false);
  }, []);

  useEscape('finder', open, close);

  /* a finger pulls it away, by its head or where the list has nothing above */
  useEffect(() => {
    const node = listRef.current?.parentElement;
    if (!open || !isDomElement(node)) return undefined;
    let y = 0;
    let gliding: ReleaseHandle | null = null;
    const move = (to: number): void => {
      y = to;
      node.style.transform = to === 0 ? '' : `translateY(${(to > 0 ? to : -rubber(-to, 60)).toFixed(1)}px)`;
    };
    node.style.transition = '';
    move(0);
    const stop = pull(node, {
      may: (way, event) => way > 0 && !(listRef.current?.contains(event.target as Node) && (listRef.current.scrollTop > 0)),
      start: () => {
        gliding?.stop();
        node.style.transition = 'none';
      },
      move,
      end: (_way, velocity) => {
        const away = y > node.offsetHeight * 0.28 || velocity > 600;
        if (away) close();
        gliding = release({ from: y, to: away ? node.offsetHeight + 60 : 0, velocity, k: 190, c: 27, onUpdate: move });
      },
    });
    return stop;
  }, [open, close]);

  useEffect(() => {
    const kin = paneOf(kinRef, rootRef.current);
    if (kin === null) return undefined;
    const doc = kin.ownerDocument;
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing) return;
      if (!paneHasKeyboard(kin)) return; // a field of the host keeps its own Cmd+K
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (navStore.getSnapshot().finderOpen) close();
      else setFinderOpen(true);
    };
    doc.addEventListener('keydown', onKey, true);
    return () => doc.removeEventListener('keydown', onKey, true);
  }, [kinRef, close]);

  const pick = (item: FinderItem | undefined): void => {
    if (item === undefined) return;
    close();
    item.run();
  };

  const onFieldChange = (event: ChangeEvent<HTMLInputElement>): void => {
    setQuery(event.target.value);
    setAimed(0);
  };

  const onFinderKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!open || event.nativeEvent?.isComposing) return; // Enter still belongs to the input method
    const total = flat.length;
    if (event.key === 'ArrowDown') setAimed(total === 0 ? 0 : (active + 1) % total);
    else if (event.key === 'ArrowUp') setAimed(total === 0 ? 0 : (active - 1 + total) % total);
    else if (event.key === 'Enter') pick(flat[active]);
    else if (event.key !== 'Tab') return; // Tab has nowhere else to go in here
    event.preventDefault();
    event.stopPropagation();
  };

  let index = -1;
  return (
    <div ref={rootRef} className="finder" data-on={open ? '' : undefined} onKeyDown={onFinderKey}>
      <div className="finder-scrim" aria-hidden="true" onClick={close} />
      <div className="menu glass" data-finder="" data-form="drop" role="dialog" aria-modal="true" aria-label={text.finder}>
        <div className="finder-head">
        <input
          ref={fieldRef}
          className="menu-find well"
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${uid}-list`}
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          aria-autocomplete="list"
          aria-label={text.finder}
          placeholder={text.placeholder}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={onFieldChange}
        />
        <IconButton name="close" size={16} label={query === '' ? '关闭' : '清空'} onClick={() => {
          if (query === '') return close();
          setQuery('');
          setAimed(0);
          fieldRef.current?.focus({ preventScroll: true });
        }} />
        </div>
        <div ref={listRef} className="menu-list" id={`${uid}-list`} role="listbox" aria-label={text.finder}>
          <i ref={lensRef} className="menu-lens" aria-hidden="true" />
          {sections.map((section) => (
            <div key={section.group} role="group" aria-label={section.group === '' ? undefined : section.group}>
              {section.group === '' ? null : (
                <div className="menu-group" aria-hidden="true">
                  {section.group}
                </div>
              )}
              {section.items.map((item) => {
                index += 1;
                const own = index;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="menu-item"
                    id={optionId(own)}
                    role="option"
                    tabIndex={-1}
                    aria-selected={own === active}
                    data-lit={own === active ? '' : undefined}
                    onPointerMove={() => {
                      if (own !== active) setAimed(own);
                    }}
                    onClick={() => pick(item)}
                  >
                    {item.icon === undefined && item.state === undefined ? null : (
                      <span className="menu-icon" aria-hidden="true">
                        {item.state === undefined ? <GlassIcon name={item.icon!} size={17} /> : <i className="menu-state" data-s={item.state} />}
                      </span>
                    )}
                    <span className="menu-text">
                      {item.label}
                      {item.hint === undefined ? null : <small>{item.hint}</small>}
                    </span>
                    {item.end === undefined ? null : <span className="menu-end">{item.end}</span>}
                  </button>
                );
              })}
            </div>
          ))}
          {flat.length === 0 ? (
            <p className="menu-none" role="status">
              {text.nothing}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
