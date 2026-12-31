/* The conversation, always there, at one of three heights: only the field, half of the page, the whole page.
   What is inside is never unmounted; at peek it is only out of reach. How it moves is written in sheet.ts. */
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import type { Posture, SheetDetent } from '../store.js';
import { isDomElement, paneOf } from './motion.js';
import { isThumb } from './pane.js';
import { createSheet } from './sheet.js';
import type { SheetBody, SheetProgress } from './sheet.js';
import { useEscape } from './useEscape.js';

export type { SheetProgress };

const DETENTS: readonly SheetDetent[] = ['peek', 'half', 'full'];

export interface GlassSheetProps {
  readonly kinRef: RefObject<HTMLElement | null>;
  /** Controlled: the sheet asks for a change through onDetentChange and expects to be given it. */
  readonly detent: SheetDetent;
  readonly onDetentChange: (next: SheetDetent) => void;
  /** Its name for a screen reader. */
  readonly label: string;
  /** line: the field stands open over the dock. bead: it has closed to her small bead. */
  readonly posture?: Posture | undefined;
  /** Off the record: the glass is frosted over and the words turn dark. */
  readonly off?: boolean | undefined;
  /** Talking aloud: the page steps back, the glass draws together to a caption and shows `voice`. */
  readonly aloud?: boolean | undefined;
  /** Head and transcript. Stays mounted at every height. */
  readonly children?: ReactNode;
  /** The field (.composer). Within reach at every height. */
  readonly footer?: ReactNode;
  /** Her small bead (<SmallBead>), shown while posture is "bead". */
  readonly bead?: ReactNode;
  readonly voice?: ReactNode;
  readonly className?: string | undefined;
  /** What each height is called. */
  readonly detentLabels?: Readonly<Record<SheetDetent, string>> | undefined;
  readonly gripLabel?: string | undefined;
  /** Every frame it moves. */
  readonly onProgress?: ((progress: SheetProgress) => void) | undefined;
}

const DETENT_LABELS: Readonly<Record<SheetDetent, string>> = { peek: '收起', half: '半屏', full: '满屏' };

export function GlassSheet({
  kinRef,
  detent,
  onDetentChange,
  label,
  posture = 'line',
  off = false,
  aloud = false,
  children,
  footer,
  bead,
  voice,
  className,
  detentLabels = DETENT_LABELS,
  gripLabel = '对话的高度',
  onProgress,
}: GlassSheetProps) {
  const sheetRef = useRef<HTMLElement | null>(null);
  const gripRef = useRef<HTMLDivElement | null>(null);
  const planeRef = useRef<HTMLDivElement | null>(null);
  const seatRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<SheetBody | null>(null);
  const latest = useRef({ detent, posture, onDetentChange, onProgress });

  useLayoutEffect(() => {
    latest.current = { detent, posture, onDetentChange, onProgress };
  });

  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    const kin = paneOf(kinRef, sheet);
    if (!isDomElement(sheet) || kin === null) return undefined;
    const body = createSheet({
      kin,
      sheet,
      detent: latest.current.detent,
      home: latest.current.posture === 'line',
      onAsk: (next) => latest.current.onDetentChange(next),
      onProgress: (progress) => latest.current.onProgress?.(progress),
    });
    bodyRef.current = body;
    return () => {
      bodyRef.current = null;
      body.destroy();
    };
  }, [kinRef]);

  const known = useRef({ detent, posture, aloud });
  useLayoutEffect(() => {
    const [body, was] = [bodyRef.current, known.current];
    known.current = { detent, posture, aloud };
    if (body === null) return;
    if (was.posture !== posture) body.moveHome(posture === 'line');
    if (was.detent !== detent) body.show(detent);
    if (was.aloud !== aloud) body.speak(aloud);
  }, [detent, posture, aloud]);

  /* at peek the words are out of reach, and the focus goes on to what stands in their place */
  useLayoutEffect(() => {
    const [sheet, plane] = [sheetRef.current, planeRef.current];
    if (!isDomElement(sheet) || !isDomElement(plane)) return;
    const hidden = detent === 'peek';
    const focused = plane.ownerDocument.activeElement;
    if (hidden && sheet.contains(focused) && isDomElement(focused)) {
      if (isThumb()) focused.blur();
      else if (posture === 'bead') seatRef.current?.setAttribute('data-awaited', ''); // it takes the focus once it is there
      else if (plane.contains(focused)) gripRef.current?.focus({ preventScroll: true });
    }
    plane.inert = hidden;
    const composer = sheet.querySelector<HTMLElement>('.composer');
    if (composer) composer.inert = (hidden && posture === 'bead') || aloud;
  }, [detent, posture, aloud]);

  /* the pane knows that a sheet stands over it: the page steps back, the save bar waits */
  useLayoutEffect(() => {
    const kin = paneOf(kinRef, sheetRef.current);
    if (kin === null) return undefined;
    kin.toggleAttribute('data-sheet-open', detent !== 'peek');
    return () => kin.removeAttribute('data-sheet-open');
  }, [kinRef, detent]);

  useEscape('talk', detent !== 'peek', () => onDetentChange('peek'));

  /* twice on the head: the whole page, and back */
  useEffect(() => {
    const plane = planeRef.current;
    if (!isDomElement(plane)) return undefined;
    const onDouble = (event: MouseEvent): void => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('.sheet-head') && !target.closest('button, a, input')) latest.current.onDetentChange(latest.current.detent === 'full' ? 'half' : 'full');
    };
    plane.addEventListener('dblclick', onDouble);
    return () => plane.removeEventListener('dblclick', onDouble);
  }, []);

  const onGripKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const at = DETENTS.indexOf(detent);
    const next = { ArrowUp: at + 1, ArrowRight: at + 1, ArrowDown: at - 1, ArrowLeft: at - 1, Home: 0, End: 2, Enter: at === 0 ? 1 : 0, ' ': at === 0 ? 1 : 0 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const goal = DETENTS[Math.max(0, Math.min(2, next))];
    if (goal !== undefined && goal !== detent) onDetentChange(goal);
  };

  const pale = off ? '' : undefined;
  return (
    <section ref={sheetRef} className={className === undefined ? 'sheet glass' : `sheet glass ${className}`} aria-label={label} data-detent={detent} data-off={pale} data-lg-card="sheet" data-lg-dens="0.46" data-lg-blur="2.8">
      <div className="sheet-mist" aria-hidden="true" data-way={off ? 'on' : 'none'} />
      <div
        ref={gripRef}
        className="sheet-grip"
        role="slider"
        tabIndex={0}
        aria-label={gripLabel}
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={2}
        aria-valuenow={DETENTS.indexOf(detent)}
        aria-valuetext={detentLabels[detent]}
        onKeyDown={onGripKey}
        onClick={() => onDetentChange(detent === 'half' ? 'full' : 'half')}
      />
      <div ref={planeRef} className="sheet-plane" data-milk={pale}>
        {children}
      </div>
      <div className="sheet-foot" data-milk={pale}>
        {footer}
      </div>
      {bead === undefined ? null : (
        <div ref={seatRef} className="sheet-bead">
          {bead}
        </div>
      )}
      {voice === undefined ? null : <div className="voice-bar">{voice}</div>}
    </section>
  );
}
