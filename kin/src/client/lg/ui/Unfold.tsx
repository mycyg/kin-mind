/* A card opens out of itself, and folds back into itself. As long as it is open, everything behind it is out of reach.
   How it travels is written in unfold-body.ts. */
import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './Controls.js';
import { isDomElement, paneOf } from './motion.js';
import { takeUp } from './take-up.js';
import { createUnfold } from './unfold-body.js';
import type { UnfoldBody } from './unfold-body.js';
import { useEscape } from './useEscape.js';

export interface UnfoldProps {
  readonly kinRef: RefObject<HTMLElement | null>;
  readonly open: boolean;
  /** The card it comes from. Without one it rises from below. */
  readonly sourceEl: HTMLElement | null;
  /** Called on Escape, on a press beside it, when it is pulled down, and by its own key. */
  readonly onClose: () => void;
  /** Called when it has folded back and is gone from the page. */
  readonly onClosed?: (() => void) | undefined;
  /** It was caught while it folded back and turns round: set `open` again. Without it, it cannot be caught. */
  readonly onReopen?: (() => void) | undefined;
  /** Its name for a screen reader. */
  readonly label: string;
  readonly closeLabel?: string | undefined;
  /** How wide it may become in the middle of the pane. An instrument on the first page takes the room beside the bead instead. */
  readonly width?: number | undefined;
  /** Another stock of glass: "dream" is the sky of a night. */
  readonly stock?: 'dream' | undefined;
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}

export function Unfold(props: UnfoldProps) {
  const { open, kinRef, onClosed } = props;
  // it stays in the page after open has gone false, until it has folded back
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);

  /* It lies over the whole pane, not inside the page it was written in; only a modal dialog keeps what belongs to it. */
  const markRef = useRef<HTMLSpanElement | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const mark = markRef.current;
    if (present && isDomElement(mark)) setHost(mark.closest<HTMLElement>('dialog[open]') ?? paneOf(kinRef, mark));
  }, [present, kinRef]);

  if (!open && !present) return null;
  const card = (
    <UnfoldedCard
      {...props}
      onGone={() => {
        setPresent(false);
        onClosed?.();
      }}
    />
  );
  return (
    <>
      <span ref={markRef} hidden />
      {host === null ? null : createPortal(card, host)}
    </>
  );
}

type Inertable = HTMLElement & { inert: boolean };

function UnfoldedCard({ kinRef, open, sourceEl, onClose, onGone, onReopen, label, closeLabel = '关闭', width = 680, stock, className, children }: UnfoldProps & { readonly onGone: () => void }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const glassRef = useRef<UnfoldBody | null>(null);
  const openedFrom = useRef<Element | null>(null);
  const latest = useRef({ onClose, onGone });

  useLayoutEffect(() => {
    latest.current = { onClose, onGone };
  });

  useLayoutEffect(() => {
    const [root, shell, body] = [rootRef.current, shellRef.current, bodyRef.current];
    const kin = paneOf(kinRef, root);
    if (!isDomElement(root) || !isDomElement(shell) || !isDomElement(body) || kin === null) return undefined;
    const glass = createUnfold({ kin, root, shell, body }, { width, onClose: () => latest.current.onClose(), onGone: () => latest.current.onGone() });
    glassRef.current = glass;
    return () => {
      glassRef.current = null;
      glass.destroy();
    };
  }, [kinRef, width]);

  const shown = useRef(false);
  useLayoutEffect(() => {
    const glass = glassRef.current;
    if (glass === null) return;
    if (open && !shown.current) glass.open(sourceEl);
    else if (open) glass.reopen();
    else glass.close();
    shown.current = true;
  }, [open, sourceEl]);

  /* what lies behind it is out of reach, and in reach again the moment it begins to fold back */
  useLayoutEffect(() => {
    const root = rootRef.current;
    const parent = root?.parentElement;
    if (!open || !isDomElement(root) || !parent) return undefined;
    const doc = root.ownerDocument;
    openedFrom.current ??= doc.activeElement;
    const behind = ([...parent.children] as Inertable[]).filter((node) => node !== root && !node.inert && !node.matches('.toasts, .menu, .menu-scrim'));
    for (const node of behind) node.inert = true;
    takeUp(shellRef.current?.querySelector<HTMLElement>('[data-autofocus]') ?? shellRef.current);
    return () => {
      for (const node of behind) node.inert = false;
    };
  }, [open]);

  /* gone: the focus is where it was, unless something else has claimed it */
  useLayoutEffect(() => {
    const root = rootRef.current;
    return () => {
      const before = openedFrom.current;
      if (!isDomElement(root) || !isDomElement(before) || !before.isConnected) return;
      const now = root.ownerDocument.activeElement;
      if (now === null || now === root.ownerDocument.body || root.contains(now)) before.focus({ preventScroll: true });
    };
  }, []);

  useEscape('card', open, onClose);

  return (
    <div ref={rootRef} className="unfold">
      <div className="unfold-scrim" aria-hidden="true" onClick={onClose} />
      <div
        ref={shellRef}
        className={className === undefined ? 'unfold-shell glass' : `unfold-shell glass ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-stock={stock}
        tabIndex={-1}
        onPointerDownCapture={(event) => {
          if (open || !onReopen || event.button !== 0 || (event.target instanceof Element && event.target.closest('.unfold-close'))) return;
          event.preventDefault();
          onReopen();
        }}
      >
        <div className="unfold-grip" aria-hidden="true" />
        <IconButton name="close" label={closeLabel} className="unfold-close" onClick={onClose} />
        <div ref={bodyRef} className="unfold-body">
          {children}
        </div>
      </div>
    </div>
  );
}
