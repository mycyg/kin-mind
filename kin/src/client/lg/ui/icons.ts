/* One family of thin signs: a 24 field, a line of 1.5, round ends. The line grows and shrinks with the sign. */

/** A line, or a line of another weight, or a line with its inside filled. */
export type IconPart = string | { readonly d: string; readonly width?: number; readonly fill?: true };

const ring = (x: number, y: number, r: number): string => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
const box = (x: number, y: number, w: number, h: number, r: number): string =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z`;

const ARROW_UP = 'M12 19V5.5M6.5 11 12 5.5l5.5 5.5';
const AWAY = 'M4 5h16v4H4zM5.5 9v8.5a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V9M10 13h4';

export const ICON_PATHS = {
  // the four pages
  presence: [ring(12, 13, 6), 'M4.2 8.6A9 9 0 0 1 19.8 8.6'],
  almanac: ['M12 7c-2.4-1.6-5.2-1.9-8-1v12.6c2.8-.9 5.6-.6 8 1 2.4-1.6 5.2-1.9 8-1V6c-2.8-.9-5.6-.6-8 1zM12 7v12.6'],
  studio: [ring(12, 5.6, 2.4), ring(5.6, 17, 2.4), ring(18.4, 17, 2.4), 'M10.8 7.8 6.9 14.8M13.2 7.8l3.9 7M8.2 17h7.6'],
  settings: ['M4 8h9M17 8h3M4 16h3M11 16h9', ring(15, 8, 2), ring(9, 16, 2)],

  // moving about
  'chev-up': ['m6.5 14.5 5.5-5.5 5.5 5.5'],
  'chev-down': ['M6.5 9.5 12 15l5.5-5.5'],
  'chev-right': ['M9.5 6.5 15 12l-5.5 5.5'],
  'chev-left': ['M14.5 6.5 9 12l5.5 5.5'],
  search: [ring(11, 11, 6), 'm19.5 19.5-4-4'],
  close: ['m7 7 10 10M17 7 7 17'],
  more: [5.5, 12, 18.5].map((x) => ({ d: ring(x, 12, 0.65), fill: true as const })),
  outside: [box(4, 4, 16, 16, 4.5), 'M4.3 15.5c3-3.4 5.5-3.3 8-.6 2.1-2.3 4.7-2.7 7.4-.4', ring(15.5, 8.7, 1.5)],
  panel: [box(4, 5, 16, 14, 3), 'M14.5 5v14'],
  apart: [box(3.5, 6, 4.6, 12, 1.6), box(9.7, 6, 4.6, 12, 1.6), box(15.9, 6, 4.6, 12, 1.6)],
  tall: ['M12 4v16M8.5 7.5 12 4l3.5 3.5M8.5 16.5 12 20l3.5-3.5'],

  // doing something with a thing
  plus: ['M12 5.5v13M5.5 12h13'],
  minus: ['M6 12h12'],
  check: ['m5.5 12.5 4.2 4.2L18.5 7.8'],
  undo: ['M8.5 6.5 4.5 10.5l4 4M5 10.5h9.5a4.5 4.5 0 0 1 0 9H12'],
  refresh: ['M19 8.5A7.5 7.5 0 0 0 5 9.5M5 5.5v4h4M5 15.5a7.5 7.5 0 0 0 14-1M19 18.5v-4h-4'],
  copy: [box(9, 9, 10.5, 10.5, 2.5), 'M6 15h-.5a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2H13a2 2 0 0 1 2 2V6'],
  pencil: ['M5 19l1-4L16 5l3 3L9 18z'],
  trash: ['M5 7h14M10 7V4.5h4V7M7 7l.8 12.5h8.4L17 7'],
  archive: [AWAY],
  away: [AWAY],
  keep: ['M7 4.5h10v15l-5-3.9-5 3.9z'],
  pin: ['M8.5 4.5h7l-1 6 3 3.5h-11l3-3.5zM12 14v6'],
  link: ['M10 14a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1 1M14 10a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1-1'],
  attach: ['m18.5 11.5-6.7 6.7a4 4 0 0 1-5.7-5.7l7.2-7.2a2.7 2.7 0 0 1 3.8 3.8l-7.1 7.1a1.3 1.3 0 0 1-1.9-1.9l6.2-6.2'],
  lock: [box(5.5, 10.5, 13, 9, 2.5), 'M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5'],
  key: [ring(8.5, 15.5, 3.8), 'm11.3 12.7 7.4-7.4M15.6 8.4l2.6 2.6'],
  eye: ['M3.5 12c2.2-4 5-6 8.5-6s6.3 2 8.5 6c-2.2 4-5 6-8.5 6s-6.3-2-8.5-6z', ring(12, 12, 2.6)],

  // speaking and writing
  at: [ring(12, 12, 3.4), 'M15.4 8.8v4.4a2.3 2.3 0 0 0 4.6 0V12a8 8 0 1 0-3.2 6.4'],
  send: [ARROW_UP],
  up: [ARROW_UP],
  plane: ['M20 4.5 3.5 11l6 2.5L12 19.5zM9.5 13.5 20 4.5'],
  mic: [box(9, 3.5, 6, 11, 3), 'M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5'],
  phones: ['M4.5 15v-2.5a7.5 7.5 0 0 1 15 0V15', box(3.5, 13.5, 4, 6, 1.8), box(16.5, 13.5, 4, 6, 1.8)],
  speak: ['M4.5 10.5v3M8.25 7.5v9M12 4.5v15M15.75 8v8M19.5 10.5v3'],
  reply: ['M9.5 6 4.5 11l5 5M4.5 11h9a6 6 0 0 1 6 6v1.5'],
  chats: ['M6 4.5h8a2 2 0 0 1 2 2V11a2 2 0 0 1-2 2H9l-3 2.7V13a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2zM19 8.5a2 2 0 0 1 1.5 2V15a2 2 0 0 1-2 2v2.7L15.5 17H12'],
  second: [ring(9, 12, 5.5), ring(15, 12, 5.5)],
  mist: ['M3.5 8.5c2.8-2 5.6-2 8.5 0s5.7 2 8.5 0M3.5 13c2.8-2 5.6-2 8.5 0s5.7 2 8.5 0M7 17.5c1.7-1.2 3.3-1.2 5 0s3.3 1.2 5 0'],
  shutter: [ring(12, 12, 8.5), 'm12 3.5 4.3 7.4M19.4 7.8h-8.6M19.4 16.2l-4.3-7.4M12 20.5l-4.3-7.4M4.6 16.2h8.6M4.6 7.8l4.3 7.4'],

  // running and resting
  play: [{ d: 'M8.5 6.3v11.4l9.2-5.7z', fill: true }],
  pause: [{ d: 'M9 6.5v11M15 6.5v11', width: 2.6 }],
  halt: [{ d: box(7.5, 7.5, 9, 9, 2.2), fill: true }],
  stop: [box(6.5, 6.5, 11, 11, 2.8)],
  bell: ['M6.6 16.4V11a5.4 5.4 0 0 1 10.8 0v5.4M4.8 16.4h14.4M10.3 19.5a1.9 1.9 0 0 0 3.4 0'],
  earlier: [ring(12, 12, 7.5), 'M12 7.8V12l-3 1.8'],
  clock: [ring(12, 12, 7.5), 'M12 7.8V12l3 1.8'],
  tomorrow: ['M4.5 12h11M11.5 7.5 16 12l-4.5 4.5M19.5 6v12'],
  info: [ring(12, 12, 8), 'M12 11v5M12 8h.01'],
  warn: ['M12 5 20 18.5H4zM12 10.5V14M12 16.2h.01'],

  // what a day is made of
  sun: [ring(12, 12, 4), 'M12 3.5V5M12 19v1.5M3.5 12H5M19 12h1.5M6 6l1 1M17 17l1 1M18 6l-1 1M7 17l-1 1'],
  sunrise: ['M3.5 17.5h17M7.2 17.5a4.8 4.8 0 0 1 9.6 0M12 9.5V4.5M9.3 6.9 12 4.3l2.7 2.6'],
  sunset: ['M3.5 17.5h17M7.2 17.5a4.8 4.8 0 0 1 9.6 0M12 4.3v5M9.3 6.9 12 9.5l2.7-2.6'],
  moon: ['M19.5 14.6A7.8 7.8 0 1 1 9.4 4.5a6.2 6.2 0 0 0 10.1 10.1z'],
  cloud: ['M7.2 18a3.7 3.7 0 0 1-.4-7.4 5.4 5.4 0 0 1 10.4-1.1A4.3 4.3 0 0 1 16.8 18z'],
  drop: ['M12 4.2c3.2 3.7 5.3 6.5 5.3 9.3a5.3 5.3 0 0 1-10.6 0c0-2.8 2.1-5.6 5.3-9.3z'],
  leaf: ['M5.5 18.5C5 10.5 9.5 5.5 18.5 5.5c.5 8.5-4 13.5-11 11.5M5.5 18.5c2.2-4 5-6.7 8.5-8.5'],
  ribbon: [box(3.5, 8.5, 17, 7, 3.5), 'M9.2 11v2M14.8 11v2'],

  // what she keeps and makes
  diary: ['M6 4.5h12v15H6zM9.2 8.7h5.6M9.2 12h5.6M9.2 15.3h3.2'],
  letter: [box(3.8, 6, 16.4, 12, 2), 'm4.5 7.5 7.5 6 7.5-6'],
  moment: ['M9.5 7.5c-2.7.7-4.5 2.8-4.5 5.8v2.2h4.5v-4.3H7M18.5 7.5c-2.7.7-4.5 2.8-4.5 5.8v2.2h4.5v-4.3H16'],
  wish: ['M8.5 7.5h7v13h-7zM12 7.5V3.5M12 10h.01M10.8 13.5h2.4M10.8 16.5h2.4'],
  wander: ['M4.5 19.5c4 0 2.5-5 6.5-5s2.5 5 6 5M16.5 4a3 3 0 0 1 3 3c0 2.3-3 5.3-3 5.3s-3-3-3-5.3a3 3 0 0 1 3-3z'],
  sticker: ['M13.5 19.5H8a3.5 3.5 0 0 1-3.5-3.5V8A3.5 3.5 0 0 1 8 4.5h8A3.5 3.5 0 0 1 19.5 8v5.5zM13.5 19.5V17a3.5 3.5 0 0 1 3.5-3.5h2.5'],
  photo: [box(4, 5, 16, 14, 3), ring(9, 10, 1.5), 'm4.5 17 4.5-4 3 2.5 4-4 4 4'],
  file: ['M13.5 3.5H8a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8zM13.5 3.5V8H18'],
  folder: ['M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z'],
  branch: [ring(7, 6, 2), ring(7, 18, 2), ring(17, 8, 2), 'M7 8v8M17 10c0 4-10 2-10 6'],
  hash: ['M9.5 4.5 7.5 19.5M16.5 4.5l-2 15M4.5 9h15M4 15h15'],
  person: [ring(12, 8.3, 3.6), 'M5 19.5c.6-3.9 3.2-5.9 7-5.9s6.4 2 7 5.9'],
  phone: [box(7.5, 3.5, 9, 17, 2.4), 'M11 17.7h2'],
} as const satisfies Record<string, readonly IconPart[]>;

export type IconName = keyof typeof ICON_PATHS;

const SVG = 'http://www.w3.org/2000/svg';

/** The same sign for parts that build their own nodes. */
export function iconNode(doc: Document, name: IconName, size = 18): SVGSVGElement {
  const svg = doc.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'i');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  for (const part of ICON_PATHS[name] as readonly IconPart[]) {
    const path = doc.createElementNS(SVG, 'path');
    const { d, width, fill } = typeof part === 'string' ? { d: part, width: undefined, fill: undefined } : part;
    path.setAttribute('d', d);
    if (width !== undefined) path.setAttribute('stroke-width', String(width));
    if (fill) path.setAttribute('fill', 'currentColor');
    svg.append(path);
  }
  return svg;
}
