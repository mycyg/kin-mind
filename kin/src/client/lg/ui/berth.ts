/* Where the field, the dock and her small bead lie. Everything that travels between them starts from here. */

export interface Berth {
  readonly x: number;
  readonly width: number;
  /** Its lower edge above that of the pane. */
  readonly bottom: number;
}

export interface Berths {
  /** What opens over the dock stands on this line. */
  readonly over: number;
  readonly field: Berth;
  readonly bead: Berth;
}

export const FIELD = 60;

/** Lengths of the stylesheet, in px. They are read from a part inside the pane: on a very large one those carry larger measures. */
export function lengthsOf(part: HTMLElement): (name: string) => number {
  const style = getComputedStyle(part);
  return (name) => Number.parseFloat(style.getPropertyValue(name)) || 0;
}

export function berthsOf(kin: HTMLElement): Berths {
  const px = lengthsOf(kin.querySelector<HTMLElement>(':scope > .dock') ?? kin);
  const width = kin.clientWidth;
  const [edge, dockY, dockH, dockW, fieldW] = [px('--edge'), px('--dock-y'), px('--dock-h') || 64, px('--dock-w'), px('--field-w')];
  const over = dockY + dockH + (px('--dock-gap') || 10);
  const low = dockY + (dockH - FIELD) / 2;
  if (kin.dataset.form === 'flat') {
    const x = edge + dockW + 10;
    return { over, field: { x, width: Math.min(fieldW, width - edge - x), bottom: low }, bead: { x, width: FIELD, bottom: low } };
  }
  const wide = Math.min(fieldW, width - edge * 2);
  const dock = Math.min(dockW, width - edge * 2 - 70);
  return { over, field: { x: (width - wide) / 2, width: wide, bottom: over }, bead: { x: (width + dock - 50) / 2, width: FIELD, bottom: low } };
}
