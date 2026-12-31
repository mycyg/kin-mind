/* One lens per group. It slides to what is chosen, wherever that is, and is simply there the first time. */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { isDomElement } from './motion.js';

export interface LensBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The lens takes the place and the size of what is chosen. */
function cover(lens: HTMLElement, { x, y, width, height }: LensBox): void {
  lens.style.transform = `translate(${x}px, ${y}px)`;
  lens.style.width = `${width}px`;
  lens.style.height = `${height}px`;
}

/**
 * `chosen` is the selector of the chosen one, e.g. ':scope > [aria-checked="true"]'. The group is positioned, and the lens
 * lies first in it: `<nav ref={groupRef}><i ref={lensRef} className="set-lens" aria-hidden="true" />…</nav>`, so that the words stay above the light.
 * `write` lays it differently, e.g. only as a line under the words.
 */
export function useLens<G extends HTMLElement = HTMLDivElement>(chosen: string, write: (lens: HTMLElement, box: LensBox) => void = cover): { readonly groupRef: MutableRefObject<G | null>; readonly lensRef: MutableRefObject<HTMLElement | null> } {
  const groupRef = useRef<G | null>(null);
  const lensRef = useRef<HTMLElement | null>(null);
  const placedRef = useRef(false);

  const place = useCallback(
    (slides: boolean): void => {
      const group = groupRef.current;
      const lens = lensRef.current;
      if (!isDomElement(group) || !isDomElement(lens)) return;
      const target = group.querySelector<HTMLElement>(chosen);
      const seen = target !== null && target.offsetWidth > 0;
      const jump = !slides || !placedRef.current;
      if (jump) lens.style.transition = 'none';
      lens.style.opacity = seen ? '1' : '0';
      if (seen) write(lens, { x: target.offsetLeft, y: target.offsetTop, width: target.offsetWidth, height: target.offsetHeight });
      if (jump) {
        void lens.offsetWidth;
        lens.style.transition = '';
      }
      placedRef.current = seen;
    },
    [chosen, write],
  );

  useLayoutEffect(() => {
    place(true);
  });

  useEffect(() => {
    const group = groupRef.current;
    if (!isDomElement(group) || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(() => place(false));
    observer.observe(group);
    return () => observer.disconnect();
  }, [place]);

  return { groupRef, lensRef };
}
