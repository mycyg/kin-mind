/* What a part has to know about the pane it stands in: the world behind it, and the keyboard of a phone in front of it. */
import type { LivingWorld } from '../engine/world.js';

const worlds = new WeakMap<HTMLElement, LivingWorld>();

/** The world that cuts the glass of this pane; null without WebGL. Tell it when glass moves (hurry) or changes hands (cards.handOver). */
export function worldOf(kin: HTMLElement | null | undefined): LivingWorld | null {
  if (!kin || kin.dataset.webgl !== 'on') return null;
  return worlds.get(kin) ?? null;
}

export function setWorld(kin: HTMLElement, world: LivingWorld | null): void {
  if (world) worlds.set(kin, world);
  else worlds.delete(kin);
}

export const isThumb = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/**
 * The keyboard of a phone lies over the page without making it smaller. Its height is written to --keys and data-keys,
 * and what one writes in is brought above it. Returns the way to stop.
 */
export function watchKeyboard(kin: HTMLElement, tell: (height: number) => void): () => void {
  const view = kin.ownerDocument.defaultView;
  const eye = view?.visualViewport;
  if (!view || !eye) return () => undefined;
  let keys = 0;
  const look = (): void => {
    if (eye.scale > 1.01) return;
    const covered = Math.round(view.innerHeight - eye.height);
    const now = covered > 90 && isThumb() ? covered : 0;
    if (now === keys) return;
    keys = now;
    kin.style.setProperty('--keys', `${now}px`);
    kin.toggleAttribute('data-keys', now > 0);
    tell(now);
    const writing = kin.ownerDocument.activeElement;
    if (now === 0 || !(writing instanceof HTMLElement) || !kin.contains(writing) || writing.closest('.sheet')) return;
    requestAnimationFrame(() => {
      if (writing.getBoundingClientRect().bottom > eye.height - 14) writing.scrollIntoView({ block: 'center' });
    });
  };
  eye.addEventListener('resize', look);
  eye.addEventListener('scroll', look);
  return () => {
    eye.removeEventListener('resize', look);
    eye.removeEventListener('scroll', look);
    kin.style.removeProperty('--keys');
    kin.removeAttribute('data-keys');
  };
}
