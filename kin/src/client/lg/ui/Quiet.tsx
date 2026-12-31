/* What stands where nothing is yet, where something went wrong, and where there is more than one wants to see at once. */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { GlassButton, GlassIcon } from './Controls.js';
import type { IconName } from './Controls.js';
import { isDomElement } from './motion.js';

/** Anything that comes within this time comes without a word. */
const PATIENCE = 300;
const LENGTHS = ['72%', '94%', '58%', '86%', '66%'];

export interface WaitingProps {
  /** How many lines it will take the place of. */
  readonly lines?: number | undefined;
  /** The height of one, for things that are higher than a line of words. */
  readonly height?: number | undefined;
  readonly className?: string | undefined;
}

/** Soft bars of light where words will be. */
export function Waiting({ lines = 3, height, className }: WaitingProps) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), PATIENCE);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className={className === undefined ? 'waiting' : `waiting ${className}`} role="status" aria-label="加载中" data-late={late ? '' : undefined}>
      {Array.from({ length: lines }, (_, index) => (
        <i key={index} style={{ '--n': index, width: height === undefined ? LENGTHS[index % LENGTHS.length] : undefined, height } as CSSProperties} />
      ))}
    </div>
  );
}

export interface AgainProps {
  readonly onClick: () => void;
  readonly text?: string | undefined;
  readonly className?: string | undefined;
}

/** The whole sentence can be pressed. */
export function Again({ onClick, text = '没读到，再试一次', className }: AgainProps) {
  return (
    <button type="button" className={className === undefined ? 'again' : `again ${className}`} onClick={onClick}>
      <GlassIcon name="refresh" size={15} />
      {text}
    </button>
  );
}

export interface EmptyProps {
  /** One sentence. */
  readonly text: string;
  /** At most one thing to do about it. */
  readonly action?: { readonly label: string; readonly run: () => void; readonly icon?: IconName | undefined } | undefined;
  readonly className?: string | undefined;
}

export function Empty({ text, action, className }: EmptyProps) {
  return (
    <div className={className === undefined ? 'nothing' : `nothing ${className}`}>
      <p>{text}</p>
      {action === undefined ? null : (
        <GlassButton icon={action.icon} onClick={action.run}>
          {action.label}
        </GlassButton>
      )}
    </div>
  );
}

export type NoteTone = 'info' | 'ok' | 'warn' | 'bad';

export interface NoteProps {
  readonly tone?: NoteTone | undefined;
  readonly children?: ReactNode;
  readonly className?: string | undefined;
}

/** One line that has to be said here: a point in its colour, and the words. */
export function Note({ tone = 'info', children, className }: NoteProps) {
  return (
    <p className={className === undefined ? 'note' : `note ${className}`} data-tone={tone} role={tone === 'bad' ? 'alert' : undefined}>
      {children}
    </p>
  );
}

export interface FoldProps {
  readonly label: ReactNode;
  /** How many are in there. */
  readonly count?: number | undefined;
  /** At the far end: the value it has now, a state. */
  readonly end?: ReactNode;
  readonly defaultOpen?: boolean | undefined;
  /** Given, it is controlled. */
  readonly open?: boolean | undefined;
  readonly onToggle?: ((open: boolean) => void) | undefined;
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}

/** A line that unfolds. What is inside is made when it is opened for the first time, and stays from then on. */
export function Fold({ label, count, end, defaultOpen = false, open, onToggle, className, children }: FoldProps) {
  const [own, setOwn] = useState(defaultOpen);
  const shown = open ?? own;
  const [made, setMade] = useState(shown);
  if (shown && !made) setMade(true);
  const id = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (isDomElement(bodyRef.current)) bodyRef.current.inert = !shown;
  }, [shown]);
  return (
    <div className={className === undefined ? 'folding' : `folding ${className}`} data-open={shown ? '' : undefined}>
      <button
        type="button"
        className="fold-head"
        aria-expanded={shown}
        aria-controls={id}
        onClick={() => {
          setOwn(!shown);
          onToggle?.(!shown);
        }}
      >
        <GlassIcon name="chev-right" size={15} />
        <span>{label}</span>
        {count === undefined || count === 0 ? null : <small className="fold-count">{count}</small>}
        {end === undefined || end === null ? null : <span className="fold-end">{end}</span>}
      </button>
      <div ref={bodyRef} className="fold" id={id} data-open={shown ? '' : undefined}>
        <div className="fold-body">{made ? children : null}</div>
      </div>
    </div>
  );
}
