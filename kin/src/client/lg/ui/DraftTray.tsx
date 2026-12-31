/* Try before you save. A setting is tried at once and lands here; it is written down only when one says so.
   The tray belongs to no page: whatever stages a draft (store.stageDraft) puts it here. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { commitAllDrafts, discardAllDrafts, draftStore, pushToast, undoDraft, useStore } from '../store.js';
import type { DraftEntry } from '../store.js';
import { GlassButton, GlassIcon } from './Controls.js';
import { paneHasKeyboard } from './Menu.js';
import { isDomElement, isReducedMotion, paneOf } from './motion.js';
import { useEscape } from './useEscape.js';
import { useFlip } from './useFlip.js';

export interface DraftTrayLabels {
  readonly tray: string;
  readonly pending: (count: number) => string;
  readonly undo: string;
  readonly undoOne: (label: string) => string;
  readonly discard: string;
  readonly save: string;
  readonly saved: string;
  readonly failed: (count: number) => string;
}

const LABELS: DraftTrayLabels = {
  tray: '未保存的更改',
  pending: (count) => `已修改 ${count} 处`,
  undo: '撤销',
  undoOne: (label) => `撤销：${label}`,
  discard: '全部撤销',
  save: '保存',
  saved: '已保存',
  failed: (count) => (count === 1 ? '保存失败' : `有 ${count} 处保存失败`),
};

export interface DraftTrayProps {
  readonly kinRef: RefObject<HTMLElement | null>;
  readonly labels?: Partial<DraftTrayLabels> | undefined;
  /** How a value reads. An entry that brings its own words (DraftEntry.say) needs none. */
  readonly describe?: ((value: unknown, entry: DraftEntry) => string | undefined) | undefined;
}

type Phase = 'idle' | 'saving' | 'saved';

/** How long the last word stands before the tray goes down. */
const SAVED_FOR = 1500;
/** More than this is not a value any more but a text. */
const LONG = 22;

/** Undefined for what has no words: an object, a text, a code. */
function plainWords(value: unknown): string | undefined {
  if (value === true) return '开启';
  if (value === false) return '关闭';
  if (value === null || value === undefined || value === '') return '未填写';
  if (typeof value === 'number') return String(Math.round(value * 100) / 100);
  if (Array.isArray(value)) return value.length === 0 ? '未填写' : value.every((item) => typeof item === 'string') ? value.join('、') : undefined;
  if (typeof value !== 'string' || /[\w-]*[_/{}]|^[a-z][\w-]*$/i.test(value)) return undefined;
  return value;
}

const listOf = (state: Readonly<Record<string, DraftEntry>>): DraftEntry[] => Object.values(state);

export function DraftTray({ kinRef, labels, describe }: DraftTrayProps) {
  const text: DraftTrayLabels = { ...LABELS, ...labels };
  const waiting = useStore(draftStore, listOf);
  const [expanded, setExpanded] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const shown = waiting.length > 0 || phase !== 'idle';
  // while it leaves it goes on saying what it said
  const last = useRef<{ entries: readonly DraftEntry[]; stands: Phase }>({ entries: waiting, stands: phase });
  if (shown) last.current = { entries: waiting.length > 0 ? waiting : last.current.entries, stands: phase };
  const { entries, stands } = last.current;
  const trayRef = useRef<HTMLDivElement | null>(null);
  const foldRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const headRef = useRef<HTMLButtonElement | null>(null);
  const latestSave = useRef(0);
  const failedText = useRef(text.failed);

  const count = waiting.length;
  const single = entries.length === 1 ? entries[0] : undefined;
  const listed = expanded && count > 1 && phase === 'idle';
  useFlip(listRef, 'li', { enters: false });

  useLayoutEffect(() => {
    failedText.current = text.failed;
  });

  const save = useCallback((): void => {
    if (Object.keys(draftStore.getSnapshot()).length === 0) return;
    const request = ++latestSave.current;
    setExpanded(false);
    setPhase('saving');
    void commitAllDrafts().then(({ failed }) => {
      const conflict = failed.find(({ entry, reason }) => entry.key.startsWith('people:') && (reason as { status?: number })?.status === 409);
      if (conflict && conflict.reason instanceof Error) pushToast({ message: conflict.reason.message, tone: 'warn' });
      else if (failed.length > 0) pushToast({ message: failedText.current(failed.length), tone: 'bad', action: { label: '再试一次', run: () => save() } });
      if (latestSave.current !== request) return;
      setPhase(failed.length > 0 || Object.keys(draftStore.getSnapshot()).length > 0 ? 'idle' : 'saved');
    });
  }, []);

  useEffect(() => {
    if (phase !== 'saved') return undefined;
    const timer = setTimeout(() => setPhase('idle'), SAVED_FOR);
    return () => clearTimeout(timer);
  }, [phase]);

  /* out of sight, out of reach */
  useLayoutEffect(() => {
    if (count > 0 && phase !== 'idle') setPhase('idle');
    if (count < 2) setExpanded(false);
    if (isDomElement(trayRef.current)) trayRef.current.inert = !shown;
    if (isDomElement(foldRef.current)) foldRef.current.inert = !listed;
  }, [count, phase, listed, shown]);

  /* what one is writing steps up out of its way */
  useEffect(() => {
    const field = document.activeElement;
    if (!shown || !isDomElement(field) || !field.matches('input, textarea, select') || trayRef.current?.contains(field)) return;
    field.scrollIntoView({ block: 'nearest', behavior: isReducedMotion() ? 'auto' : 'smooth' });
  }, [shown]);

  useEscape('tray', listed, () => {
    if (foldRef.current?.contains(document.activeElement)) headRef.current?.focus({ preventScroll: true });
    setExpanded(false);
  });

  /* Cmd or Ctrl+S saves, from any page. With nothing on the tray the keys stay with the host. */
  useEffect(() => {
    const kin = paneOf(kinRef, trayRef.current);
    if (kin === null) return undefined;
    const doc = kin.ownerDocument;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 's' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing) return;
      if (!paneHasKeyboard(kin) || Object.keys(draftStore.getSnapshot()).length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) save();
    };
    doc.addEventListener('keydown', onKey, true);
    return () => doc.removeEventListener('keydown', onKey, true);
  }, [kinRef, save]);

  /** From what to what, as far as both have words. */
  const change = (entry: DraftEntry): string => {
    const say = (value: unknown): string | undefined => {
      const words = entry.say?.(value) ?? describe?.(value, entry) ?? plainWords(value);
      return words !== undefined && words.length > LONG ? undefined : words;
    };
    const [before, after] = [say(entry.before), say(entry.after)];
    if (after === undefined) return '已修改';
    return before === undefined || before === after ? after : `${before} → ${after}`;
  };

  const heading = stands === 'saved' ? text.saved : stands === 'saving' ? '正在保存' : single === undefined ? text.pending(entries.length) : single.label;
  const under = stands !== 'idle' ? null : single === undefined ? entries.map((entry) => entry.label).join('、') : change(single);
  const words = (
    <span>
      <b>{heading}</b>
      {under === null ? null : <small>{under}</small>}
    </span>
  );
  return (
    <div ref={trayRef} className="tray glass" role="region" aria-label={text.tray} data-on={shown ? '' : undefined} data-saved={stands === 'saved' ? '' : undefined}>
      <div ref={foldRef} className="fold" data-open={listed ? '' : undefined}>
        <div>
          <ul className="tray-list" ref={listRef}>
            {entries.map((entry) => (
              <li key={entry.key} data-key={entry.key}>
                <span className="tray-item">
                  {entry.label}
                  <small>{change(entry)}</small>
                </span>
                <GlassButton tone="bare" ariaLabel={text.undoOne(entry.label)} onClick={() => undoDraft(entry.key)}>
                  {text.undo}
                </GlassButton>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="tray-row">
        {count > 1 && phase === 'idle' ? (
          <button ref={headRef} type="button" className="tray-text" aria-expanded={listed} onClick={() => setExpanded((was) => !was)}>
            {words}
            <GlassIcon name="chev-up" size={15} />
          </button>
        ) : (
          <div className="tray-text" role="status">
            {words}
          </div>
        )}
        <GlassButton tone="bare" disabled={stands !== 'idle'} onClick={discardAllDrafts}>
          {single === undefined ? text.discard : text.undo}
        </GlassButton>
        <GlassButton tone="solid" disabled={stands !== 'idle'} busy={stands === 'saving'} onClick={save}>
          {text.save}
        </GlassButton>
      </div>
    </div>
  );
}
