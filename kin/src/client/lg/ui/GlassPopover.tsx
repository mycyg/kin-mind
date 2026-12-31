/* A note on glass that belongs to something: where a phrase came from, a question before something is deleted, a small form.
   It is rendered where it is written and placed by the same arithmetic as the menu, so it cannot leave the pane whatever its anchor does. */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { computeMenuPlacement } from './menu-controller.js';
import type { MenuAlign, MenuPoint, RectLike } from './menu-controller.js';
import { enter, isDomElement, leave, paneOf } from './motion.js';
import { takeUp } from './take-up.js';
import { useEscape } from './useEscape.js';

export interface GlassPopoverProps {
  readonly kinRef: RefObject<HTMLElement | null>;
  readonly open: boolean;
  /** Called on Escape and on a press elsewhere. */
  readonly onClose: () => void;
  /** Its name for a screen reader. */
  readonly label: string;
  /** What it belongs to: an element, or a point in the window. */
  readonly anchor?: HTMLElement | MenuPoint | null | undefined;
  /** The same, for an element held in a ref. */
  readonly anchorRef?: RefObject<HTMLElement | null> | undefined;
  readonly align?: MenuAlign | undefined;
  readonly gap?: number | undefined;
  readonly width?: number | undefined;
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}

const FOCUSABLE = '[data-autofocus], button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function GlassPopover(props: GlassPopoverProps) {
  return props.open ? <OpenPopover {...props} /> : null;
}

const towardsAnchor = (node: HTMLElement): 'below' | 'above' => (node.getAttribute('data-side') === 'above' ? 'below' : 'above');

/** It is out of the page at once; what one sees of it goes a moment later, back towards what it belongs to. */
function leaveSoftly(node: HTMLElement): void {
  const picture = node.cloneNode(true) as HTMLElement;
  picture.inert = true;
  picture.setAttribute('aria-hidden', 'true');
  node.parentElement?.append(picture);
  void leave(picture, { to: towardsAnchor(node), distance: 6, scale: 0.97 }).then(() => picture.remove());
}

function OpenPopover({ kinRef, onClose, label, anchor, anchorRef, align = 'start', gap = 8, width, className, children }: GlassPopoverProps) {
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<() => void>(onClose);

  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  const anchorNow = useCallback((): HTMLElement | MenuPoint | null => anchor ?? anchorRef?.current ?? null, [anchor, anchorRef]);

  const place = useCallback((): void => {
    const node = nodeRef.current;
    const kin = paneOf(kinRef, node);
    const target = anchorNow();
    if (!isDomElement(node) || kin === null || target === null) return;
    const kinRect = kin.getBoundingClientRect();
    const anchorRect: RectLike = 'nodeType' in target ? target.getBoundingClientRect() : { left: target.x, top: target.y, width: 0, height: 0 };
    node.style.maxWidth = `${Math.max(0, kinRect.width - 24)}px`;
    node.style.width = width === undefined ? '' : `${width}px`;
    node.style.maxHeight = 'none';
    const at = computeMenuPlacement(kinRect, anchorRect, { width: node.offsetWidth, height: node.offsetHeight }, { align, gap });
    // Placement is pane-local. A positioned wrapper can be the actual containing block.
    const parent = node.offsetParent;
    const origin = parent?.getBoundingClientRect() ?? kinRect;
    node.style.left = `${at.left + kinRect.left - origin.left + (parent?.scrollLeft ?? 0) - (parent?.clientLeft ?? 0)}px`;
    node.style.top = `${at.top + kinRect.top - origin.top + (parent?.scrollTop ?? 0) - (parent?.clientTop ?? 0)}px`;
    node.style.maxHeight = `${at.maxHeight}px`;
    node.style.transformOrigin = at.origin;
    node.setAttribute('data-side', at.side);
  }, [kinRef, anchorNow, width, align, gap]);

  /* after every render: other words may need another place */
  useLayoutEffect(() => {
    place();
  });

  /* it arrives, takes the focus, and gives it back when it goes */
  useLayoutEffect(() => {
    const node = nodeRef.current;
    if (!isDomElement(node)) return undefined;
    const doc = node.ownerDocument;
    const before = doc.activeElement;
    enter(node, { from: towardsAnchor(node), distance: 6, scale: 0.96, spring: 'menu' });
    const wanted = node.querySelector<HTMLElement>('[data-autofocus]') ?? node.querySelector<HTMLElement>(FOCUSABLE) ?? node;
    takeUp(wanted);
    return () => {
      const now = doc.activeElement;
      const lost = now === null || now === doc.body || node.contains(now);
      if (lost && isDomElement(before) && before.isConnected) before.focus({ preventScroll: true });
      leaveSoftly(node);
    };
  }, []);

  /* the page may scroll under it, the pane may change its size */
  useEffect(() => {
    const node = nodeRef.current;
    const kin = paneOf(kinRef, node);
    if (!isDomElement(node) || kin === null) return undefined;
    const onScroll = (event: Event): void => {
      if (!(event.target instanceof Node && node.contains(event.target))) place();
    };
    kin.addEventListener('scroll', onScroll, true);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => place()) : null;
    observer?.observe(kin);
    return () => {
      kin.removeEventListener('scroll', onScroll, true);
      observer?.disconnect();
    };
  }, [kinRef, place]);

  /* a press elsewhere closes it, and Escape does */
  useEscape('note', true, onClose);
  useEffect(() => {
    const node = nodeRef.current;
    const kin = paneOf(kinRef, node);
    if (!isDomElement(node) || kin === null) return undefined;
    const doc = node.ownerDocument;
    const onPress = (event: globalThis.PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const own = anchorNow();
      if (node.contains(target) || (own !== null && 'nodeType' in own && own.contains(target))) return;
      if (target.closest('.menu, .menu-scrim, .finder[data-on]') !== null) return;
      closeRef.current();
    };
    // the press that opened it is still on its way up
    const later = setTimeout(() => doc.addEventListener('pointerdown', onPress, true), 0);
    return () => {
      clearTimeout(later);
      doc.removeEventListener('pointerdown', onPress, true);
    };
  }, [kinRef, anchorNow]);

  return (
    <div ref={nodeRef} className={className === undefined ? 'pop glass' : `pop glass ${className}`} role="dialog" aria-label={label} tabIndex={-1}>
      <div className="pop-body">{children}</div>
    </div>
  );
}
