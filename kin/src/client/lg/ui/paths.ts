/* A path in words: what a thing is called, and in what it lies. */

/** They hold everything and say nothing. */
const SILENT = new Set(['bin', 'sbin', 'usr', 'local', 'opt', 'Contents', 'MacOS', 'Users', 'home', 'Applications']);

const partsOf = (path: string): string[] => path.split('/').filter(Boolean);

/** 「greenhouse-pi」 for /workspace/greenhouse-pi. */
export function nameOfPath(path: string): string {
  return partsOf(path).at(-1) ?? '整个电脑';
}

/** 「在 workspace 里」; undefined where the folder around it says nothing. */
export function placeOfPath(path: string): string | undefined {
  const around = partsOf(path)
    .slice(0, -1)
    .reverse()
    .find((part) => !SILENT.has(part));
  return around === undefined ? undefined : `在 ${around} 里`;
}
