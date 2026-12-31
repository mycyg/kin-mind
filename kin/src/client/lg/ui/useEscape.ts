/* Escape takes one step back, and what lies on top goes first. Whoever can be closed says on which layer it lies. */
import { createContext, useContext, useEffect, useRef } from 'react';
import { hasOpenMenu, paneHasKeyboard } from './menu-controller.js';
import { onSystemBack } from './system-back.js';

/** From the top down. The menu and a field with unfinished words (data-escape="own") look after themselves. */
const LAYERS = ['finder', 'note', 'card', 'outlook', 'voice', 'talk', 'tray', 'question', 'search', 'results', 'room'] as const;
export type EscapeLayer = (typeof LAYERS)[number];

interface Exit {
  readonly rank: number;
  /** Returns false if there was nothing to close after all; then the next one is asked. */
  readonly run: () => void | false;
}

const exits: Exit[] = [];

/** False inside of a page that waits behind the one on show: nothing of it can be closed by a key. */
export const OnShow = createContext(true);

function onKey(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || exits.length === 0) return;
  const target = event.target instanceof Element ? event.target : null;
  const pane = document.querySelector<HTMLElement>('.kin[data-shell="living-glass"]');
  if (pane === null || !paneHasKeyboard(pane) || hasOpenMenu(pane) || target?.closest('[data-escape="own"]')) return;
  const inOrder = [...exits].reverse().sort((a, b) => a.rank - b.rank); // of two on one layer the later one lies on top
  if (inOrder.some((exit) => exit.run() !== false)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

/** While `on`, Escape runs `close`, unless something lies above it. So does a phone's own way back. */
export function useEscape(layer: EscapeLayer, on: boolean, close: () => void | false): void {
  const latest = useRef(close);
  const isOpen = useContext(OnShow) && on;
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return undefined;
    const exit: Exit = { rank: LAYERS.indexOf(layer), run: () => latest.current() };
    if (exits.push(exit) === 1) document.addEventListener('keydown', onKey, true);
    const unwatch = onSystemBack(() => void exit.run());
    return () => {
      unwatch();
      exits.splice(exits.indexOf(exit), 1);
      if (exits.length === 0) document.removeEventListener('keydown', onKey, true);
    };
  }, [layer, isOpen]);
}
