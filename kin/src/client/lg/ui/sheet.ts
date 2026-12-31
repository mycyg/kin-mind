/* The body of the conversation: one pane of glass with three heights. Its height is a spring, and everything around it is a function of that number,
   so the page steps back exactly as far as the hand has pulled and comes back the same way. Two more numbers do the same:
   side (the field over the dock, or the small bead beside it) and hush (the page, or only the two of you talking aloud). */
import type { SheetDetent } from '../store.js';
import { berthsOf, FIELD, lengthsOf } from './berth.js';
import type { Berths } from './berth.js';
import { drag, isReducedMotion, pull, rubber } from './motion.js';
import { isThumb, watchKeyboard, worldOf } from './pane.js';
import { Spring } from './spring.js';

const STEPS: readonly SheetDetent[] = ['peek', 'half', 'full'];
/** On the whole screen of a phone the glass has no edge: its rim lies this far outside. */
const OVER = 16;
/** Glass that comes home with the conversation open keeps the browser's glass until the page behind it has gone. */
const HANDING_OVER = 270;

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));
const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;
const smooth = (t: number): number => t * t * (3 - 2 * t);

export interface SheetProgress {
  readonly height: number;
  /** 0 at peek, 1 at half. */
  readonly open: number;
  /** 0 at half, 1 at full. */
  readonly past: number;
}

export interface SheetHost {
  readonly kin: HTMLElement;
  readonly sheet: HTMLElement;
  readonly detent: SheetDetent;
  readonly home: boolean;
  /** The hand has chosen another height. */
  readonly onAsk: (next: SheetDetent) => void;
  readonly onProgress: (progress: SheetProgress) => void;
}

export interface SheetBody {
  readonly show: (detent: SheetDetent) => void;
  /** On her page the field stands open; on every other one it has closed to the small bead. */
  readonly moveHome: (home: boolean) => void;
  readonly speak: (aloud: boolean) => void;
  readonly destroy: () => void;
}

interface Place {
  readonly x: number;
  readonly width: number;
  readonly bottom: number;
  readonly height: number;
}

interface Measures {
  readonly W: number;
  readonly H: number;
  readonly half: number;
  readonly full: number;
  /** Open it is this wide and stands on this line. */
  readonly width: number;
  readonly line: number;
  readonly berths: Berths;
  readonly say: Place;
  readonly slim: boolean;
  readonly safe: number;
  /** How fast what lies under the bead gives way, so that it is gone before the glass arrives. */
  readonly yields: number;
  /** How far a field of many lines may grow before the page has to move, and how far that may then rise. */
  readonly give: number;
  readonly spare: number;
}

export function createSheet({ kin, sheet, detent: first, home, onAsk, onProgress }: SheetHost): SheetBody {
  let detent = first;
  let peek = FIELD;
  let keys = 0;
  let held = false;
  let talking = false;
  let m: Measures | null = null;
  let handing: ReturnType<typeof setTimeout> | undefined;

  const find = (selector: string): HTMLElement | null => sheet.querySelector<HTMLElement>(selector);
  const around = (selector: string): HTMLElement | null => kin.querySelector<HTMLElement>(selector);
  /** What one writes in, if it holds words that can be selected or scrolled. */
  const isFull = (event: Event): boolean => event.target instanceof HTMLTextAreaElement && event.target.scrollHeight > event.target.clientHeight + 2;

  /** While one talks aloud the conversation lies down; afterwards it stands again as it stood. */
  const target = (at: SheetDetent): number => (m === null || talking || at === 'peek' ? peek : at === 'full' || (m.slim && keys > 0) ? m.full : m.half);

  /* where everything goes */

  function measure(): void {
    const [W, H] = [kin.clientWidth, kin.clientHeight];
    if (W === 0 || H === 0) return;
    const berths = berthsOf(kin);
    const flat = kin.dataset.form === 'flat';
    const slim = W < 600 || flat;
    const safe = lengthsOf(kin)('--safe-b');
    const width = Math.min(800, W - (slim ? 16 : 48));
    const full = slim ? H - keys : Math.max(280, H - berths.over - 20);
    const half = slim && keys > 0 ? Math.round(full * 0.6) : Math.min(slim ? full * 0.8 : full, Math.max(290, Math.round(H * 0.5)));
    let say: Place = { width: Math.min(560, W - 28), height: slim ? 190 : 168, bottom: slim ? Math.max(14, safe) : 30, x: 0 };
    say = { ...say, x: (W - say.width) / 2 };
    sheet.style.setProperty('--sheet-w', `${width}px`);

    let [yields, give, spare] = [3, 0, 0];
    const cockpit = around('.cockpit');
    const eclipse = cockpit?.querySelector<HTMLElement>('.eclipse');
    if (cockpit && eclipse && eclipse.offsetWidth > 0) {
      // where the bead sits when nothing covers it, so that it can stand in the middle of whatever room is left
      for (const name of ['--q', '--hush', '--push']) cockpit.style.setProperty(name, '0');
      const pane = kin.getBoundingClientRect();
      const bead = eclipse.getBoundingClientRect();
      const below = (cockpit.querySelector('.wave-bar') ?? cockpit.querySelector('.under') ?? eclipse).getBoundingClientRect();
      const core = cockpit.querySelector<HTMLElement>('.core');
      const scrolled = cockpit.parentElement?.scrollTop ?? 0;
      if (flat) {
        // lying down there is room for her words beside her
        const x = bead.left - pane.left + bead.width * 0.87;
        const room = W - x - 16;
        const wide = Math.min(520, room);
        const height = Math.min(176, H - 40);
        say = { width: wide, height, x: x + (room - wide) / 2, bottom: (H - height) / 2 };
      }
      const centre = bead.top - pane.top + scrolled + bead.height / 2;
      const low = below.bottom - pane.top + scrolled;
      const room = H - berths.over - half;
      const lift = room / 2 - centre;
      const fit = clamp((room - 24) / (bead.height * 0.76), 0.3, 1);
      const above = H - say.bottom - say.height;
      if (core) core.style.transformOrigin = `50% ${(bead.top - core.getBoundingClientRect().top + bead.height / 2).toFixed(1)}px`;
      const spoken = clamp(Math.min((above - 64) / (bead.height * 0.6), (W - 36) / (bead.height * 0.6)), 0.8, 1.26);
      for (const [name, value] of [['--lift', lift], ['--fit', fit], ['--lift-v', above * 0.49 - centre], ['--fit-v', spoken]] as const) cockpit.style.setProperty(name, value.toFixed(3));
      yields = clamp(1 / Math.max(0.1, (0.9 * (H - berths.field.bottom - peek - low)) / (half - peek + (centre - low) * (1 - fit) + lift)), 1.3, 8);
      give = H - berths.field.bottom - FIELD - low - 12;
      spare = Math.max(0, centre - bead.height * 0.4 - 14);
    }
    m = { W, H, half, full, width, line: berths.over, berths, say, slim, safe, yields, give, spare };
    if (height.idle) height.set(target(detent));
    else height.to(target(detent));
  }

  function layout(): void {
    if (m === null) return;
    const { W, H, half, full, width: wide, line, berths, say, slim, safe, yields, give, spare } = m;
    const { field, bead } = berths;
    const g = side.value;
    const v = clamp(hush.value, 0, 1.08);
    const raw = height.value;
    const under = Math.max(0, peek - raw);
    const h = Math.max(peek, raw);
    // out of the small bead the glass first rises, still a bead under the finger; only above the dock does it spread
    const q = clamp((h - peek) / (half - peek), 0, 1);
    const lead = clamp((line - bead.bottom) / (half - peek), 0, 0.5) * g;
    const p = clamp((q - lead) / (1 - lead), 0, 1);
    const spread = smooth(clamp(p * 1.9, 0, 1));
    const past = full > half ? clamp((h - half) / (full - half), 0, 1) : 0;
    const out = slim ? past : 0;
    const up = lead > 0 ? clamp(q / lead, 0, 1) : 1;
    const low = lerp(bead.bottom, line, up);
    let width = lerp(lerp(field.width, bead.width, g), wide, spread);
    let x = lerp(lerp(field.x, bead.x, g), (W - wide) / 2, spread);
    let bottom = lerp(lerp(field.bottom, line, spread), low, g) - under * 0.7;
    let tall = lerp(h, Math.max(bead.width, h - (peek - bead.width) * (1 - smooth(clamp(q * 2.4, 0, 1))) - (low - bead.bottom) * (1 - q)), g);
    if (out > 0) {
      width = lerp(width, W + OVER * 2, out);
      x = lerp(x, -OVER, out);
      bottom = lerp(bottom, keys - OVER, out);
      tall += OVER * 2 * out;
    }
    if (v > 0) {
      width = lerp(width, say.width, v);
      x = lerp(x, say.x, v);
      bottom = lerp(bottom, say.bottom, v);
      tall = lerp(tall, say.height, v);
    }
    Object.assign(sheet.style, { left: `${x.toFixed(1)}px`, bottom: `${bottom.toFixed(1)}px`, width: `${width.toFixed(1)}px`, height: `${tall.toFixed(1)}px` });
    sheet.toggleAttribute('data-up', q > 0.02);
    sheet.style.setProperty('--open', q.toFixed(4));
    sheet.style.setProperty('--over', `${(OVER * out).toFixed(1)}px`);
    sheet.style.setProperty('--foot', `${(lerp(6, keys > 0 ? 8 : Math.max(10, safe), out) + OVER * out).toFixed(1)}px`);

    // what is in it
    const quiet = (rate: number): number => clamp(1 - v * rate, 0, 1);
    show(find('.sheet-plane'), clamp((p - lerp(0.1, 0.24, g)) / 0.26, 0, 1) * quiet(3));
    show(find('.voice-bar'), clamp((v - 0.42) / 0.5, 0, 1));
    const composer = find('.composer');
    if (composer) {
      composer.style.width = `${(Math.max(width, Math.min(field.width, W - 24)) - 12 - out * (8 + OVER * 2)).toFixed(1)}px`;
      show(composer, Math.max(1 - g, clamp((p - 0.12) * 3, 0, 1)) * quiet(2.6), 0.02);
    }
    const seat = find('.sheet-bead');
    if (seat) {
      const round = (1 - Math.max(1 - g, clamp(p * 5, 0, 1))) * quiet(3);
      show(seat, round);
      seat.inert = round <= 0.5;
      if (!seat.inert && seat.hasAttribute('data-awaited')) {
        seat.removeAttribute('data-awaited');
        const { activeElement, body } = seat.ownerDocument;
        if (activeElement === null || activeElement === body) seat.querySelector('button')?.focus({ preventScroll: true });
      }
    }

    // and around it. Written only where it is read: on the pane itself it would make the browser look at every element of every page again, sixty times a second.
    const cockpit = around('.cockpit');
    const dock = around(':scope > .dock');
    const scrim = around(':scope > .scrim');
    if (scrim) scrim.style.opacity = clamp(q * 0.18 + past * 0.34 + v * 0.12, 0, 1).toFixed(3);
    for (const node of [sheet, cockpit, dock]) {
      node?.style.setProperty('--past', past.toFixed(4));
      node?.style.setProperty('--out', out.toFixed(4));
      node?.style.setProperty('--hush', v.toFixed(4));
    }
    if (cockpit) {
      const over = Math.max(0, Math.min(h, peek) - FIELD - give);
      const lifted = Math.min(over, spare) * (1 - q);
      for (const [name, value] of [['--q', q], ['--yield', clamp(q * yields, 0, 1)], ['--push', lifted], ['--crowd', clamp((over - lifted) / 10, 0, 1)]] as const) cockpit.style.setProperty(name, value.toFixed(4));
    }
    kin.toggleAttribute('data-moving', held || !(side.idle && height.idle && hush.idle));
    worldOf(kin)?.hurry(120);
    onProgress({ height: h, open: q, past });
  }

  function show(node: HTMLElement | null, opacity: number, least = 0): void {
    if (!node) return;
    node.style.opacity = opacity.toFixed(3);
    node.style.visibility = opacity > least ? 'visible' : 'hidden';
  }

  const rest = (): void => {
    if (!held && side.idle && height.idle && hush.idle) kin.removeAttribute('data-moving');
  };
  const side: Spring = new Spring({ value: home ? 0 : 1, k: 260, c: 26, onUpdate: layout, onRest: rest });
  const height: Spring = new Spring({ value: peek, near: 0.4, k: 187, c: 23.5, onUpdate: layout, onRest: rest });
  const hush: Spring = new Spring({ k: 132, c: 21, near: 0.002, onUpdate: layout, onRest: rest });

  /* the hand: it is followed exactly, gives way softly past the ends and keeps the speed it is let go with */

  const lay = (h: number): void => {
    if (m === null) return;
    height.set(h > m.full ? m.full + rubber(h - m.full, 150) : h < peek ? peek - rubber(peek - h, 70) : h);
  };
  const hold = (on: boolean): void => {
    held = on;
    sheet.toggleAttribute('data-dragging', on);
    if (!on) return;
    kin.setAttribute('data-moving', '');
    kin.ownerDocument.getSelection()?.removeAllRanges();
  };
  /** Where would it come to rest by itself? A third of the way counts as meant, and a flick always gets at least one height further. velocity: positive upwards. */
  const land = (velocity: number): void => {
    if (m === null) return;
    const at = height.value;
    const went = at - target(detent);
    const aim = at + velocity * 0.17 + Math.sign(went) * Math.min(80, Math.abs(went) * 0.5);
    const ahead = STEPS.filter((step) => (velocity > 0 ? target(step) > at + 1 : target(step) < at - 1));
    const among = Math.abs(velocity) > 380 && ahead.length > 0 ? ahead : STEPS;
    const next = among.reduce((a, b) => (Math.abs(target(b) - aim) < Math.abs(target(a) - aim) ? b : a));
    height.to(target(next), clamp(velocity, -3600, 3600));
    if (next === detent) return;
    detent = next;
    onAsk(next);
  };

  const HANDLES = '.sheet-grip, .sheet-head, .composer, .sheet-bead';
  let base = 0;
  let from = 0;
  let caught = false;
  const onPress = (event: PointerEvent): void => {
    if (event.button !== 0 || height.idle || hush.target > 0 || !(event.target instanceof Element && event.target.closest(HANDLES))) return;
    caught = true; // touched while it moves it stops under the finger
    height.stop();
  };
  const onLift = (): void => {
    if (caught && !held) land(0);
    caught = false;
  };
  sheet.addEventListener('pointerdown', onPress);
  sheet.addEventListener('pointerup', onLift);
  sheet.addEventListener('pointercancel', onLift);
  const stopDrag = drag(sheet, {
    axis: 'y',
    handle: HANDLES,
    onStart: (event, distance) => {
      const words = event.target instanceof HTMLTextAreaElement && event.pointerType === 'mouse' && event.target.value !== '';
      if (m === null || hush.target > 0 || words || isFull(event)) return false;
      base = height.value;
      from = distance;
      hold(true);
      return true;
    },
    onMove: (distance) => lay(base + from - distance),
    onEnd: (_, velocity) => {
      hold(false);
      caught = false;
      land(-velocity);
    },
  });

  /* on a phone the conversation itself is a handle: pull on at its end and it rises, pull down from its beginning and it sinks */
  const stopPull = pull(sheet, {
    may: (distance, event) => {
      const list = event.target instanceof Element ? event.target.closest<HTMLElement>('.transcript') : null;
      if (!list || m === null) return false;
      const writing = kin.ownerDocument.activeElement;
      if (distance > 0 && writing instanceof HTMLTextAreaElement) writing.blur(); // reading back puts the keyboard away
      return distance < 0 ? list.scrollTop > -1 && height.value < m.full - 1 : list.scrollTop <= list.clientHeight - list.scrollHeight + 1;
    },
    start: () => {
      base = height.value;
      hold(true);
    },
    move: (distance) => lay(base - distance),
    end: (_, velocity) => {
      hold(false);
      land(-velocity);
    },
  });

  /* two fingers on a trackpad push it as well, a notch of a wheel moves it by one height; once the fingers have left, the rest of the swipe is ignored */
  let wheel: ReturnType<typeof setTimeout> | undefined;
  let [speed, peak, last, spent] = [0, 0, 0, false];
  const onWheel = (event: WheelEvent): void => {
    const on = event.target instanceof Element && event.target.closest(HANDLES);
    if (!on || event.ctrlKey || hush.target > 0 || (held && wheel === undefined) || Math.abs(event.deltaX) > Math.abs(event.deltaY) || isFull(event)) return;
    event.preventDefault();
    const now = performance.now();
    const gap = now - last;
    const by = event.deltaY * (event.deltaMode ? 18 : 1);
    last = now;
    if (spent && gap < 160) return;
    const done = (): void => {
      clearTimeout(wheel);
      wheel = undefined;
      spent = true;
      hold(false);
      land(speed);
    };
    if (wheel === undefined) {
      spent = false;
      speed = peak = 0;
      if (Math.abs(by) >= 80) {
        spent = true;
        const next = STEPS[clamp(STEPS.indexOf(detent) + Math.sign(by), 0, 2)];
        if (next && next !== detent) onAsk(next);
        return;
      }
      base = height.value;
      hold(true);
    } else {
      speed = speed * 0.55 + (by / Math.max(6, gap)) * 1000 * 0.45;
      peak = Math.max(peak, Math.abs(speed));
    }
    base += by;
    lay(base);
    clearTimeout(wheel);
    if (peak > 600 && Math.abs(speed) < peak * 0.5) done();
    else wheel = setTimeout(done, 130);
  };
  sheet.addEventListener('wheel', onWheel, { passive: false });

  /* with a thumb one writes on the whole screen: the keyboard would cover half of it anyway */
  const onFocus = (event: FocusEvent): void => {
    if (event.target instanceof HTMLTextAreaElement && event.target.closest('.composer') && m?.slim && isThumb() && detent === 'peek' && hush.target === 0) onAsk('full');
  };
  sheet.addEventListener('focusin', onFocus);

  /* what may change under it */

  const grown = (): void => {
    const tall = find('.composer')?.offsetHeight ?? 0;
    if (tall === 0) return;
    sheet.style.setProperty('--field', `${tall}px`);
    const next = Math.max(FIELD, tall + 12);
    if (next === peek) return;
    peek = next;
    if (detent === 'peek' && m) height.to(peek);
  };
  const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => (entries.some((entry) => entry.target === kin) ? measure() : grown())) : null;
  sizes?.observe(kin);
  // the form of the pane follows its size a moment later, and with it every length this is measured by
  const forms = typeof MutationObserver === 'function' ? new MutationObserver(measure) : null;
  forms?.observe(kin, { attributes: true, attributeFilter: ['data-form', 'data-low', 'data-short'] });
  const composer = find('.composer');
  if (composer) sizes?.observe(composer);
  const stopKeys = watchKeyboard(kin, (now) => {
    keys = now;
    measure();
  });

  grown();
  measure();
  height.set(target(detent));

  return {
    show: (next) => {
      detent = next;
      height.to(target(next));
    },
    moveHome: (atHome) => {
      clearTimeout(handing);
      const open = atHome && height.value > peek + 8 && !isReducedMotion();
      sheet.toggleAttribute('data-handing', open);
      if (open) handing = setTimeout(() => sheet.removeAttribute('data-handing'), HANDING_OVER);
      measure();
      side.to(atHome ? 0 : 1);
    },
    speak: (aloud) => {
      talking = aloud;
      hush.to(aloud ? 1 : 0);
      height.to(target(detent));
    },
    destroy: () => {
      clearTimeout(handing);
      clearTimeout(wheel);
      stopDrag();
      stopPull();
      stopKeys();
      sizes?.disconnect();
      forms?.disconnect();
      sheet.removeEventListener('pointerdown', onPress);
      sheet.removeEventListener('pointerup', onLift);
      sheet.removeEventListener('pointercancel', onLift);
      sheet.removeEventListener('wheel', onWheel);
      sheet.removeEventListener('focusin', onFocus);
      for (const spring of [side, height, hush]) spring.stop();
      kin.removeAttribute('data-moving');
    },
  };
}
