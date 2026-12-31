/* How a card opens: out of its own edges, with its own face still on it, and back into them.
   beside   an instrument grows in its own column and stops short of the bead
   middle   things to read stand in the middle of the pane
   sheet    on a phone it comes up from below and can be pulled down again */
import { berthsOf, FIELD } from './berth.js';
import { drag, isReducedMotion, pull, rubber } from './motion.js';
import { worldOf } from './pane.js';
import { Spring } from './spring.js';

interface Box {
  readonly l: number;
  readonly t: number;
  readonly r: number;
  readonly b: number;
}
type Edge = keyof Box;
const EDGES: readonly Edge[] = ['l', 't', 'r', 'b'];
const PHONE = 600;
/** As far as this a word may be moved to lie on its twin; more would push it over its neighbours. */
const NUDGE = 12;

/** A copy stands somewhere else, so it is dressed by what the original really looks like in its place. */
const LOOKS = ['display', 'width', 'height', 'min-height', 'max-width', 'padding', 'gap', 'flex-direction', 'align-items', 'justify-content', 'grid-template-columns', 'grid-template-rows', 'place-items', 'font', 'letter-spacing', 'text-align', 'text-wrap', 'color', 'border-radius'];
const PLACES = ['position', 'top', 'right', 'bottom', 'left', 'margin', 'flex', 'align-self', 'justify-self', 'grid-area'];

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

export interface UnfoldNodes {
  readonly kin: HTMLElement;
  readonly root: HTMLElement;
  readonly shell: HTMLElement;
  readonly body: HTMLElement;
}

export interface UnfoldBody {
  /** Opens out of the card. Without one it rises from below. */
  readonly open: (source: HTMLElement | null) => void;
  readonly close: (velocity?: number) => void;
  /** Caught on its way back: it turns round where it is. */
  readonly reopen: () => void;
  readonly destroy: () => void;
}

export interface UnfoldOptions {
  /** How wide it may become, in the middle of the pane. */
  readonly width: number;
  readonly onClose: () => void;
  readonly onGone: () => void;
}

export function createUnfold({ kin, root, shell, body }: UnfoldNodes, options: UnfoldOptions): UnfoldBody {
  let mode: 'closed' | 'open' | 'closing' = 'closed';
  let source: HTMLElement | null = null;
  let face: HTMLElement | null = null;
  let goal: Box | null = null;
  let beside = false;
  let covers = false;
  let calmUntil = 0;
  let watcher: ResizeObserver | null = null;
  let later: ReturnType<typeof setTimeout> | undefined;
  let soon: ReturnType<typeof setTimeout> | undefined;

  const place = (): void => {
    const { l, t, r, b } = edges;
    Object.assign(shell.style, { left: `${l.value}px`, top: `${t.value}px`, width: `${Math.max(1, r.value - l.value)}px`, height: `${Math.max(1, b.value - t.value)}px` });
  };
  const rest = (): void => {
    if (mode === 'closing' && EDGES.every((edge) => edges[edge].idle)) finish();
  };
  const spring = (): Spring => new Spring({ near: 0.4, onUpdate: place, onRest: rest });
  const edges: Readonly<Record<Edge, Spring>> = { l: spring(), t: spring(), r: spring(), b: spring() };

  const boxOf = (node: Element): Box => {
    const pane = kin.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return { l: box.left - pane.left, t: box.top - pane.top, r: box.right - pane.left, b: box.bottom - pane.top };
  };
  const wing = (): HTMLElement | null => source?.closest<HTMLElement>('.wing') ?? null;

  Object.assign(shell.style, { right: 'auto', bottom: 'auto', translate: 'none', maxWidth: 'none', maxHeight: 'none' });
  Object.assign(body.style, { position: 'absolute', left: '0', top: '0' });

  /* its size and place */

  function fit(): Box {
    const [W, H] = [kin.clientWidth, kin.clientHeight];
    const slim = W < PHONE;
    const from = source?.isConnected ? boxOf(source) : { l: 0, t: H, r: W, b: H };
    const bead = kin.querySelector('.eclipse');
    const berths = berthsOf(kin);
    const over = H - berths.field.bottom - FIELD; // the upper edge of the field
    // what a card in the middle has for itself: all that is above the dock, and on the first page above the field
    const foot = kin.dataset.form === 'flat' ? H : kin.dataset.view === 'presence' ? over : H - berths.over;
    beside = !slim && W >= 1040 && kin.dataset.form === 'wide' && bead !== null && source?.matches('.inst') === true;
    let width = slim ? W - 16 : Math.min(options.width, W - 48);
    if (beside && bead) {
      const eclipse = boxOf(bead);
      const radius = (eclipse.r - eclipse.l) * 0.2936;
      const centre = (eclipse.l + eclipse.r) / 2;
      const under = kin.querySelector('.wave-bar') ?? kin.querySelector('.under');
      const bar = under ? boxOf(under) : eclipse;
      width = clamp(from.l < W / 2 ? Math.min(centre - radius, bar.l) - 18 - from.l : from.r - Math.max(centre + radius, bar.r) - 18, 300, 500);
    }
    root.dataset.form = slim ? 'sheet' : beside ? 'beside' : 'middle';
    root.dataset.edge = from.l > W / 2 ? 'right' : 'left';
    root.toggleAttribute('data-tight', width < 344);

    Object.assign(body.style, { width: `${width}px`, height: 'auto' });
    const wanted = body.scrollHeight;
    const roof = slim ? Math.round(H * 0.88) : beside ? over - 40 : foot - 44;
    const height = wanted > roof + 1 ? throughALine(roof) : Math.max(wanted, Math.min(slim ? 220 : 180, roof));
    body.style.height = `${height}px`;
    if (beside && source) {
      // it stays where it stood: the upper card grows down, the lower one up, and the other card steps aside if it has to
      const column = boxOf(wing() ?? source);
      const own = from.b - from.t;
      const tall = Math.max(height, own);
      const low = from.t > column.t + 8;
      const l = from.l < W / 2 ? from.l : from.r - width;
      const t = clamp(low ? Math.max(column.t, from.b - tall) : from.t, 24, Math.max(24, over - 16 - tall));
      body.style.height = `${tall}px`;
      covers = tall > own + 1;
      return { l, t, r: l + width, b: t + tall };
    }
    const t = slim ? H - height - 8 : (foot - height) / 2;
    const l = (W - width) / 2;
    return { l, t, r: l + width, b: t + height };
  }

  /** Where not all of it fits, the edge runs through a line and not between two: so one sees that it goes on. */
  function throughALine(height: number): number {
    const range = kin.ownerDocument.createRange();
    range.selectNodeContents(body);
    const { top } = body.getBoundingClientRect();
    const lines = [...range.getClientRects()].filter((line) => line.height > 8 && line.height < 44).map((line) => ({ from: line.top - top, to: line.bottom - top }));
    if (lines.some(({ from, to }) => from < height - 6 && (from + to) / 2 > height - 6)) return height;
    const last = lines.filter(({ to }) => to <= height + 6).sort((a, b) => b.to - a.to)[0];
    return last && last.from > height * 0.7 ? Math.round(last.from + (last.to - last.from) * 0.6) : height;
  }

  function aim(to: Box, velocity?: number): void {
    const right = to.l + to.r > edges.l.value + edges.r.value;
    const down = to.t + to.b > edges.t.value + edges.b.value;
    const leads: Readonly<Record<Edge, boolean>> = { l: !right, r: right, t: !down, b: down };
    for (const edge of EDGES) {
      Object.assign(edges[edge], leads[edge] ? { k: 236, c: 27.6 } : { k: 158, c: 22.6 });
      edges[edge].to(to[edge], velocity !== undefined && (edge === 't' || edge === 'b') ? velocity : undefined);
    }
  }

  /* what the card and the opened card have in common */

  /** The face of the thing itself, so that what grows is that very card and not a window that covers it. */
  function copyFace(card: HTMLElement): HTMLElement | null {
    if (!card.matches('.inst, .leaf, .plane')) return null;
    const copy = card.cloneNode(true) as HTMLElement;
    const pictures = [...copy.querySelectorAll('canvas')];
    card.querySelectorAll('canvas').forEach((canvas, index) => {
      const picture = pictures[index];
      if (!picture || canvas.width === 0 || canvas.height === 0) return;
      picture.width = canvas.width;
      picture.height = canvas.height;
      picture.getContext('2d')?.drawImage(canvas, 0, 0);
    });
    const [were, are] = [[card, ...card.querySelectorAll<HTMLElement>('*')], [copy, ...copy.querySelectorAll<HTMLElement>('*')]];
    were.forEach((node, index) => {
      if (node.closest('svg') && !node.matches('svg')) return;
      const style = getComputedStyle(node);
      for (const name of index === 0 ? LOOKS : [...LOOKS, ...PLACES]) are[index]?.style.setProperty(name, style.getPropertyValue(name));
    });
    copy.style.transform = 'none';
    for (const node of are) node.removeAttribute('id');
    for (const name of ['data-lent', 'data-lg-card']) copy.removeAttribute(name);
    for (const node of copy.querySelectorAll('[data-lg-role]')) node.removeAttribute('data-lg-role');
    const wrap = kin.ownerDocument.createElement('div');
    wrap.className = 'unfold-face';
    wrap.setAttribute('aria-hidden', 'true');
    wrap.inert = true;
    const { width, height } = card.getBoundingClientRect();
    Object.assign(wrap.style, { width: `${width}px`, height: `${height}px` });
    wrap.append(copy);
    return wrap;
  }

  /** A bar with the same data-same on both stands there only once: the living one walks from its place on the card to its place in here, and back. */
  function carry(opening: boolean, fresh = false): void {
    if (!face) return;
    for (const large of body.querySelectorAll<HTMLElement>('[data-same]')) {
      const small = face.querySelector<HTMLElement>(`[data-same="${CSS.escape(large.dataset.same ?? '')}"]`);
      if (!small) continue;
      const style = getComputedStyle(large);
      const now = { translate: style.translate === 'none' ? '0px 0px' : style.translate, width: style.width, height: style.height, marginBottom: style.marginBottom };
      large.getAnimations().forEach((animation) => animation.cancel());
      small.style.visibility = 'hidden';
      if (isReducedMotion()) continue;
      const [a, b] = [large.getBoundingClientRect(), small.getBoundingClientRect()];
      const there = { translate: `${(b.left - a.left).toFixed(1)}px ${(b.top - a.top).toFixed(1)}px`, width: `${b.width.toFixed(1)}px`, height: `${b.height.toFixed(1)}px`, marginBottom: `${(a.height - b.height).toFixed(1)}px` };
      const here = { translate: '0px 0px', width: `${a.width.toFixed(1)}px`, height: `${a.height.toFixed(1)}px`, marginBottom: '0px' };
      large.animate([opening && fresh ? there : now, opening ? here : there], { duration: opening ? 440 : 400, easing: 'cubic-bezier(.3, .75, .25, 1)', fill: opening ? 'none' : 'forwards' });
    }
  }

  /** Words that stand on the card as well neither move nor fade: they are brought to the very same place. */
  function settleWords(): void {
    if (!beside || !source || root.dataset.edge !== 'left') return;
    const range = kin.ownerDocument.createRange();
    const at = (node: Node, inside: Element): readonly [number, number, number] => {
      range.selectNodeContents(node);
      const [a, b] = [range.getBoundingClientRect(), inside.getBoundingClientRect()];
      return [a.left - b.left, a.top - b.top, a.height];
    };
    for (const node of [...body.children].slice(0, 2) as HTMLElement[]) {
      // the innermost one with these words: a title may be made of several parts
      const words = node.textContent?.trim();
      const twin = words ? [...source.querySelectorAll<HTMLElement>('*')].filter((other) => other.offsetWidth > 0 && other.textContent?.trim() === words).at(-1) : undefined;
      if (!twin) continue;
      const [a, b] = [at(twin, source), at(node, body)];
      const [dx, dy] = [a[0] - b[0], a[1] - b[1]];
      if (Math.hypot(dx, dy) > NUDGE || Math.abs(a[2] - b[2]) > NUDGE) continue; // it stands or breaks elsewhere in here: then it comes with the rest
      node.setAttribute('data-stays', '');
      node.style.translate = `${dx.toFixed(2)}px ${dy.toFixed(2)}px`;
    }
  }

  const stopAnimations = (): void => {
    for (const animation of shell.getAnimations({ subtree: true })) if (!(animation instanceof CSSTransition)) animation.cancel();
  };

  /* opening and folding back */

  function open(card: HTMLElement | null): void {
    source = card?.isConnected && card.offsetWidth > 0 ? card : null;
    const calm = isReducedMotion();
    for (const lent of kin.querySelectorAll('[data-lent="landing"]')) lent.removeAttribute('data-lent'); // the last one may still be fading
    [...body.children].forEach((node, index) => (node as HTMLElement).style.setProperty('--n', String(Math.min(index, 8))));
    goal = fit();
    const from = source ? boxOf(source) : { ...goal, t: goal.t + 60, b: goal.b + 60 };
    for (const edge of EDGES) edges[edge].set(from[edge]);
    settleWords();
    if (source) {
      const card = source;
      face = copyFace(card);
      if (face) shell.append(face);
      // its words change over at once, its glass a moment later: the new glass is there before the old one goes, so nothing blinks
      card.setAttribute('data-lent', 'words');
      worldOf(kin)?.cards.handOver(card, 1, 0, calm ? 1 : 150);
      later = setTimeout(() => {
        if (source !== card || mode !== 'open') return;
        card.setAttribute('data-lent', '');
        if (beside) wing()?.toggleAttribute('data-covered', covers);
      }, calm ? 0 : 150);
    }
    if (!calm) shell.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, pseudoElement: '::after' });
    void root.offsetWidth;
    carry(true, true);
    root.setAttribute('data-open', '');
    mode = 'open';
    aim(goal);
    // when something inside opens or closes, or the pane changes, the glass follows
    calmUntil = performance.now() + 60;
    if (typeof ResizeObserver === 'function') {
      watcher = new ResizeObserver(() => requestAnimationFrame(refit));
      watcher.observe(kin);
      for (const node of body.children) watcher.observe(node);
    }
  }

  function refit(): void {
    if (mode !== 'open' || shell.hasAttribute('data-dragging')) return;
    const calm = calmUntil - performance.now();
    if (calm > 0) {
      clearTimeout(soon);
      soon = setTimeout(refit, calm);
      return;
    }
    const { scrollTop } = body;
    goal = fit();
    body.scrollTop = scrollTop;
    aim(goal);
    if (beside) wing()?.toggleAttribute('data-covered', covers);
  }

  function close(velocity?: number): void {
    if (mode !== 'open') return;
    mode = 'closing';
    // its words leave while those of the card come back
    if (!isReducedMotion()) {
      for (const node of body.children) {
        if (node.matches(beside ? '[data-stays], [data-same]' : '[data-same]') || node.querySelector('[data-same]')) continue;
        node.animate([{ opacity: getComputedStyle(node).opacity }, { opacity: 0 }], { duration: 120, easing: 'linear', fill: 'forwards' });
      }
    }
    root.removeAttribute('data-open');
    carry(false);
    Object.assign(root.style, { pointerEvents: 'none' }); // the app can be used again while the card is still folding
    shell.style.pointerEvents = 'auto'; // and the card can still be caught
    wing()?.removeAttribute('data-covered');
    if (!source?.isConnected || source.offsetWidth === 0) {
      source?.removeAttribute('data-lent');
      source = null;
      if (goal === null || isReducedMotion()) return finish();
      aim({ ...goal, t: goal.t + 40, b: goal.b + 40 });
      shell.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 170, easing: 'cubic-bezier(.4,0,.8,.4)', fill: 'forwards' }).finished.then(finish, () => undefined);
      return;
    }
    aim(boxOf(source), velocity);
  }

  function reopen(): void {
    if (mode !== 'closing' || goal === null) return;
    mode = 'open';
    stopAnimations();
    root.style.pointerEvents = shell.style.pointerEvents = '';
    root.setAttribute('data-open', '');
    carry(true);
    if (beside) wing()?.toggleAttribute('data-covered', covers);
    aim(goal);
  }

  /** Back in its place: the two glasses change places in one breath, each fading by itself, so neither loses its blur on the way. */
  function finish(): void {
    if (mode === 'closed') return;
    mode = 'closed';
    const card = source;
    source = null;
    watcher?.disconnect();
    watcher = null;
    clearTimeout(later);
    const gone = (): void => {
      card?.removeAttribute('data-lent');
      face?.remove();
      face = null;
      options.onGone();
    };
    if (isReducedMotion() || !card) return gone();
    card.setAttribute('data-lent', 'landing'); // its glass is there; its words come when the copies on top of it go
    worldOf(kin)?.cards.handOver(card, 0, 1, 170);
    worldOf(kin)?.hurry(260);
    const out = { duration: 170, easing: 'linear', fill: 'forwards' } as const;
    const key = shell.querySelector('.unfold-close');
    key?.animate([{ opacity: getComputedStyle(key).opacity }, { opacity: 0 }], out);
    for (const pseudoElement of ['::before', '::after']) shell.animate([{ opacity: 1 }, { opacity: 0 }], { ...out, pseudoElement });
    shell.animate([{ boxShadow: getComputedStyle(shell).boxShadow }, { boxShadow: '0 0 0 0 transparent' }], out).finished.then(gone, gone);
  }

  /* pulled down it goes back into its card; pulled a little it returns */

  let base = { t: 0, b: 0 };
  const hold = {
    start: (): void => {
      base = { t: edges.t.value, b: edges.b.value };
      shell.setAttribute('data-dragging', '');
    },
    move: (distance: number): void => {
      const by = distance > 0 ? distance : -rubber(-distance, 90);
      edges.t.set(base.t + by);
      edges.b.set(base.b + by);
      root.style.setProperty('--shade', clamp(1 - by / 420, 0.2, 1).toFixed(3));
    },
    end: (distance: number, velocity: number): void => {
      shell.removeAttribute('data-dragging');
      root.style.removeProperty('--shade');
      if (distance > (base.b - base.t) * 0.3 || velocity > 640) options.onClose();
      else if (goal) aim(goal, velocity);
    },
  };
  let from = 0;
  const stops = [
    drag(shell, {
      axis: 'y',
      handle: '.unfold-grip',
      onStart: (_, distance) => {
        if (mode !== 'open') return false;
        from = distance;
        hold.start();
        return true;
      },
      onMove: (distance) => hold.move(distance - from),
      onEnd: (distance, velocity) => hold.end(distance - from, velocity),
    }),
    pull(body, {
      may: (distance, event) => mode === 'open' && root.dataset.form === 'sheet' && distance > 0 && body.scrollTop <= 0 && !(event.target instanceof Element && event.target.closest('input, textarea, [role="slider"]')),
      ...hold,
    }),
  ];

  return {
    open,
    close,
    reopen,
    destroy: () => {
      clearTimeout(later);
      clearTimeout(soon);
      watcher?.disconnect();
      for (const stop of stops) stop();
      for (const edge of EDGES) edges[edge].stop();
      wing()?.removeAttribute('data-covered');
      source?.removeAttribute('data-lent');
      if (source) worldOf(kin)?.cards.handOver(source, 1, 1, 1);
      face?.remove();
    },
  };
}
