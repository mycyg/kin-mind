import { useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { E, enter, isDomElement, isReducedMotion } from './motion.js';
import type { FlipOptions } from './motion.js';

/**
 * A list whose entries travel to their new places whenever it is rendered anew; new ones arrive.
 * Give the entries data-key. One that goes should leave first (motion.leave) and be taken out of the list after that.
 */
export function useFlip(root: RefObject<HTMLElement | null>, selector: string, { spring = 'sheet', enters = true }: FlipOptions = {}): void {
  const places = useRef(new Map<string, readonly [x: number, y: number]>());
  useLayoutEffect(() => {
    if (!isDomElement(root.current)) return;
    const before = places.current;
    const now = new Map<string, readonly [number, number]>();
    const calm = isReducedMotion();
    let arrived = 0;
    for (const node of root.current.querySelectorAll<HTMLElement>(selector)) {
      const key = node.getAttribute('data-key') ?? node.id;
      const at = [node.offsetLeft, node.offsetTop] as const; // where it belongs, whatever movement it is still in
      now.set(key, at);
      const was = before.get(key);
      if (was === undefined) {
        if (enters && before.size > 0) enter(node, { delay: Math.min(arrived++, 6) * 26 });
        continue;
      }
      const [dx, dy] = [was[0] - at[0], was[1] - at[1]];
      if (!calm && Math.abs(dx) + Math.abs(dy) > 1) node.animate?.([{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { ...E[spring] });
    }
    places.current = now;
  });
}
