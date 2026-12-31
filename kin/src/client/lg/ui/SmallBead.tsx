import { useEffect, useRef } from 'react';
import { GlassIcon } from './Controls.js';
import { swallowClick } from './motion.js';

export interface SmallBeadProps {
  readonly onOpen: () => void;
  /** Press and hold. */
  readonly onHold?: (() => void) | undefined;
  /** How many of her sentences have not been read. */
  readonly unread?: number | undefined;
  /** The background work rests: the bead loses its colour and carries a moon. */
  readonly resting?: boolean | undefined;
}

/** Her small bead beside the dock: the place outside, upside down in a drop of glass. The picture comes from the world (--bead). */
export function SmallBead({ onOpen, onHold, unread = 0, resting = false }: SmallBeadProps) {
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const held = useRef(false);
  const release = (): void => clearTimeout(press.current);
  useEffect(() => release, []);
  const words = ['和 Kin 说话', unread > 0 && `${unread} 句没看过`, resting && '已暂停'].filter(Boolean).join('，');
  return (
    <button
      type="button"
      className="bead"
      aria-label={words}
      data-news={unread > 0 ? '' : undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        held.current = false;
        release();
        if (onHold) {
          const view = event.currentTarget.ownerDocument.defaultView;
          press.current = setTimeout(() => {
            held.current = true;
            if (view) swallowClick(view);
            onHold();
          }, 450);
        }
      }}
      onPointerMove={(event) => Math.hypot(event.movementX, event.movementY) > 5 && release()}
      onPointerUp={release}
      onPointerCancel={release}
      onPointerLeave={release}
      onContextMenu={(event) => event.preventDefault()}
      onClick={() => {
        if (!held.current) onOpen();
      }}
    >
      {resting ? <GlassIcon name="moon" size={13} className="bead-moon" /> : null}
    </button>
  );
}
