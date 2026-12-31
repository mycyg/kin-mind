/* ==========================================================================
   lg-primitives.test.mjs: checks the nine stylesheets and the UI primitives of Living Glass.

     node --test test/lg-primitives.test.mjs

   Needs Node 22.17+ or 24 and local esbuild, which turns the TSX into something Node can run.
   There is no browser and no React: the page and the reconciler the parts are mounted on are in
   this file, and nothing in it is ever left out.

   1. The stylesheets, read by a small parser: scope, isolation, WebGL gate, preferences
   2. The sources of the parts, read as text: what a React 18, a React 19 and a headless reconciler all take
   3. store.ts, motion.ts and menu-controller.ts, run
   4. A page without a browser
   5. React without a browser, and the tests of both
   6. The parts, mounted: opened, closed, pressed, dragged and taken away again
   ========================================================================== */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const OUT = new URL('./', import.meta.url);
const STYLES = new URL('../src/lg-styles/', OUT);
const LG = new URL('../src/client/lg/', OUT);

const read = (url) => readFileSync(fileURLToPath(url), 'utf8');
/** What the Finder leaves behind (.DS_Store) was not delivered. */
const namesIn = (url) => readdirSync(fileURLToPath(url)).filter((name) => !name.startsWith('.'));
const filesBelow = (url) =>
  namesIn(url).flatMap((name) => {
    const child = new URL(name, url);
    return statSync(fileURLToPath(child)).isDirectory() ? filesBelow(new URL(`${name}/`, url)) : [child];
  });
const pathIn = (base, url) => url.href.slice(base.href.length);

/* --- Resolving ------------------------------------------------------------ */

/** Just enough of React to call a hook from a test. useSyncExternalStore is as strict as the real one. */
const REACT_STAND_IN = `
  const cells = [];
  let at = 0;
  const cell = (make) => { const index = at++; if (!(index in cells)) cells[index] = make(); return cells[index]; };
  export const render = (component) => { at = 0; return component(); };
  export const unmount = () => { cells.length = 0; at = 0; };
  export const useRef = (initial) => cell(() => ({ current: initial }));
  export const useMemo = (make) => make();
  export const useLayoutEffect = (effect) => effect();
  export const useEffect = useLayoutEffect;
  export let reader;
  export const useSyncExternalStore = (subscribe, getSnapshot) => {
    reader = getSnapshot;
    const first = getSnapshot();
    if (!Object.is(first, getSnapshot())) throw new Error('The result of getSnapshot should be cached');
    return first;
  };
`;
const REACT_URL = `data:text/javascript,${encodeURIComponent(REACT_STAND_IN)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react') return { url: REACT_URL, shortCircuit: true };
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith(LG.href)) {
      specifier = specifier.slice(0, -3) + '.ts';
    }
    const resolved = nextResolve(specifier, context);
    return resolved.url.startsWith(LG.href) && resolved.url.endsWith('.ts')
      ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

/* --- A small CSS parser --------------------------------------------------- */

/** Comments go, strings stay whole, and every brace has to find its partner. */
function parseCss(css, file) {
  const root = { prelude: '', line: 0, declarations: [], children: [], parent: null };
  let node = root;
  let buffer = '';
  let line = 1;
  const flush = () => {
    const text = buffer.trim();
    if (text !== '') node.declarations.push(text.replace(/\s+/g, ' '));
    buffer = '';
  };
  for (let i = 0; i < css.length; i++) {
    const char = css[i];
    if (char === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      assert.notEqual(end, -1, `${file}:${line} comment is never closed`);
      line += css.slice(i, end).split('\n').length - 1;
      i = end + 1;
      buffer += ' ';
    } else if (char === '"' || char === "'") {
      let end = i + 1;
      while (end < css.length && css[end] !== char) end += css[end] === '\\' ? 2 : 1;
      assert.ok(end < css.length, `${file}:${line} string is never closed`);
      buffer += css.slice(i, end + 1);
      i = end;
    } else if (char === '{') {
      const child = { prelude: buffer.trim().replace(/\s+/g, ' '), line, declarations: [], children: [], parent: node };
      assert.notEqual(child.prelude, '', `${file}:${line} block without a selector`);
      node.children.push(child);
      node = child;
      buffer = '';
    } else if (char === '}') {
      assert.notEqual(node, root, `${file}:${line} closes a block that was never opened`);
      flush();
      node = node.parent;
    } else if (char === ';') {
      flush();
    } else {
      if (char === '\n') line += 1;
      buffer += char;
    }
  }
  assert.equal(node, root, `${file}: the block at line ${node.line} is never closed`);
  assert.equal(buffer.trim(), '', `${file}: something is left over after the last rule`);
  return root;
}

/** Splits at a separator, but not inside brackets, parentheses or strings. */
function splitOutside(text, isSeparator) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let part = '';
  for (const char of text) {
    if (quote !== '') {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(' || char === '[') {
      depth += 1;
    } else if (char === ')' || char === ']') {
      depth -= 1;
    } else if (depth === 0 && isSeparator(char)) {
      parts.push(part.trim());
      part = '';
      continue;
    }
    part += char;
  }
  parts.push(part.trim());
  return parts.filter((item) => item !== '');
}

const selectorsOf = (rule) => splitOutside(rule.prelude, (char) => char === ',');
const subjectOf = (selector) => splitOutside(selector, (char) => ' >+~'.includes(char)).at(-1);
const valueOf = (rule, property) => rule.declarations.filter((text) => text.startsWith(`${property}:`)).map((text) => text.slice(property.length + 1).trim()).at(-1);

/** Every style rule with the at-rules around it. The steps of keyframes are not rules. */
function styleRules(node, around = []) {
  return node.children.flatMap((child) => {
    if (!child.prelude.startsWith('@')) return [{ rule: child, around }, ...styleRules(child, [...around, child.prelude])];
    return /^@(-webkit-)?keyframes\b/.test(child.prelude) ? [] : styleRules(child, [...around, child.prelude]);
  });
}

function atRules(node) {
  return node.children.flatMap((child) => (child.prelude.startsWith('@') ? [child, ...atRules(child)] : atRules(child)));
}

/* ==========================================================================
   1. The stylesheets
   ========================================================================== */

const CSS_FILES = ['almanac.css', 'dialogue.css', 'material.css', 'menu.css', 'presence.css', 'settings.css', 'shell.css', 'studio.css', 'tokens.css'];
const PANE = '.kin[data-shell="living-glass"]';
const PANE_TWICE = '.kin.kin[data-shell="living-glass"]';
const WEBGL_ON = `${PANE}[data-webgl="on"]`;
const WEBGL_NOT_ON = `${PANE}:not([data-webgl="on"])`;
const PRESENCE_GLASS = ['.inst.glass', '.wave-bar.glass', '.dock.glass', '.sheet.glass'];

describe('stylesheets', () => {
  const sheets = new Map(CSS_FILES.filter((name) => existsSync(fileURLToPath(new URL(name, STYLES)))).map((name) => [name, read(new URL(name, STYLES))]));
  const trees = new Map([...sheets].map(([name, css]) => [name, parseCss(css, name)]));
  const rulesIn = (name) => styleRules(trees.get(name));
  const everyRule = () => [...trees.keys()].flatMap((name) => rulesIn(name).map((entry) => ({ ...entry, name })));
  const rulesFor = (name, selector) => rulesIn(name).filter(({ rule, around }) => around.length === 0 && selectorsOf(rule).includes(selector)).map(({ rule }) => rule);
  /** What a selector ends up with inside one file, outside of any at-rule. */
  const settled = (name, selector, property) => rulesFor(name, selector).map((rule) => valueOf(rule, property)).filter((value) => value !== undefined).at(-1);

  test('there are exactly nine, by their names', () => {
    assert.deepEqual(namesIn(STYLES).sort(), CSS_FILES);
  });

  test('braces balance', () => {
    for (const [name, css] of sheets) {
      const bare = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"[^"]*"/g, '""');
      assert.equal(bare.split('{').length, bare.split('}').length, name);
      assert.ok(rulesIn(name).length > 10, `${name} holds rules`);
    }
  });

  test('every selector begins at the pane', () => {
    for (const { rule, name } of everyRule()) {
      for (const selector of selectorsOf(rule)) {
        assert.match(selector, /^\.kin(\.kin)?\[data-shell="living-glass"\]/, `${name}:${rule.line} ${selector}`);
      }
    }
  });

  test('no selector reaches for the page of the host', () => {
    for (const { rule, name } of everyRule()) {
      assert.doesNotMatch(rule.prelude, /(^|[\s>+~,(])(:root|html|body)(?![\w-])/, `${name}:${rule.line}`);
    }
  });

  test('shell states match the pane, not an intermediate wrapper', () => {
    for (const { rule, name } of everyRule()) {
      for (const selector of selectorsOf(rule)) {
        const local = selector.replaceAll(', ', ',').replace(/^\S+/, '');
        const content = local.replace('.ask .code[data-short]', '').replace('.path[data-form="pill"]', '').replace(/\.(menu|unfold)(?:\[data-open\])?\[data-form="(sheet|drop|beside|middle)"\]|\.seat small\[data-low\]/g, '');
        assert.doesNotMatch(content, /\[data-(surface|webgl|view|form|low|short|motion|sheet-open|outlook|posture|keys|voice|flight|waking)\b/, selector);
      }
    }
    assert.ok(rulesFor('shell.css', PANE + '[data-motion="still"] *').length);
    assert.equal(settled('shell.css', PANE_TWICE + ' .tray .fold[data-open]', 'visibility'), 'inherit');
  });

  test('at-rules stand at the top, rules are not nested in rules', () => {
    for (const { rule, around, name } of everyRule()) {
      assert.ok(around.every((prelude) => /^@(media|container|starting-style|supports)\b/.test(prelude)), `${name}:${rule.line} stands inside ${around.join(' / ')}`);
    }
    for (const [name, tree] of trees) {
      for (const { prelude, line } of atRules(tree)) assert.match(prelude, /^@(media|container|starting-style|supports|keyframes|property)\b/, `${name}:${line}`);
    }
  });

  test('only the two known reduced-motion branches have an ineffective pseudo-element inside :is()', () => {
    const invalid = [];
    for (const { rule, name } of everyRule()) {
      let depth = 0;
      for (let i = 0; i < rule.prelude.length; i++) {
        if (rule.prelude[i] === '(') depth += 1;
        else if (rule.prelude[i] === ')') depth -= 1;
        else if (depth && rule.prelude.startsWith('::', i)) invalid.push([name, rule.prelude]);
      }
    }
    const fallback = rulesIn('shell.css').find(({ rule, around }) =>
      around.includes('@media (prefers-reduced-motion: reduce)') && selectorsOf(rule).includes(PANE + ' *::after'));
    assert.equal(valueOf(fallback.rule, 'animation-duration'), '1ms !important');
    assert.equal(valueOf(fallback.rule, 'animation-iteration-count'), '1 !important');
    assert.deepEqual(invalid, [
      ['almanac.css', PANE + ' :is(.mem-field[data-busy]::after, .mem-foot[data-busy] > p)'],
      ['dialogue.css', PANE_TWICE + ' :is(.nib[data-think], .hers, .picture, .drop-here, .heard, .file-pane, .to-newest::after)'],
    ]);
  });

  test('nothing is measured against the window', () => {
    for (const { rule, name } of everyRule()) {
      for (const declaration of rule.declarations) {
        assert.doesNotMatch(declaration, /^position:\s*fixed/, `${name}:${rule.line}`);
        assert.doesNotMatch(declaration, /\d[dsl]?v(w|h|i|b|min|max)\b/, `${name}:${rule.line} ${declaration}`);
      }
    }
    for (const [name, css] of sheets) {
      assert.doesNotMatch(css, /position:\s*fixed|100vw|100vh/, name);
    }
    for (const [name, tree] of trees) {
      for (const { prelude, line } of atRules(tree)) {
        if (prelude.startsWith('@media')) assert.doesNotMatch(prelude, /width|height/, `${name}:${line} asks the window for its size`);
        if (prelude.startsWith('@container')) assert.match(prelude, /^@container kin \(/, `${name}:${line} asks somebody other than the pane`);
      }
    }
  });

  test('the painted fallback of the old look is gone', () => {
    for (const { rule, name } of everyRule()) {
      assert.doesNotMatch(rule.prelude, /\.(field|grain|guide|guide-card)(?![\w-])/, `${name}:${rule.line}`);
      assert.doesNotMatch(rule.prelude, /\.inst > canvas/, `${name}:${rule.line}`);
    }
  });

  test('each file isolates where it has to, asks the pane, and knows the three preferences', () => {
    for (const name of trees.keys()) {
      const rules = rulesIn(name).filter(({ rule }) => rule.declarations.length);
      const conditions = new Set(rules.flatMap(({ around }) => around));
      assert.ok(rules.some(({ rule }) => rule.prelude.includes(PANE_TWICE)), `${name} uses the (0,3,0) scope`);
      assert.equal([...conditions].some(c => c.startsWith('@container kin ')), name !== 'tokens.css', `${name} asks the pane`);
      assert.ok(conditions.has('@media (prefers-reduced-motion: reduce)'), `${name} reduced motion`);
      assert.ok(conditions.has('@media (prefers-reduced-transparency: reduce)'), `${name} reduced transparency`);
      assert.ok(conditions.has('@media (prefers-contrast: more)'), `${name} more contrast`);
    }
  });

  test('the pane is a container of its own and stands above the dark theme of the host', () => {
    for (const [property, value] of Object.entries({ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', container: 'kin / size', isolation: 'isolate', 'color-scheme': 'dark' })) {
      assert.equal(settled('shell.css', PANE_TWICE, property), value, property);
    }
    for (const part of ['.kin-rt-pre', '.kin-tag']) {
      for (const property of ['background', 'color', 'box-shadow', 'font-family']) {
        assert.ok(settled('shell.css', `${PANE_TWICE} ${part}`, property), `${part} settles its own ${property}`);
      }
    }
  });

  test('thirteen live colours, the semantic ones, the utilities', () => {
    for (const role of ['void', 'canvas', 'plane', 'raised', 'lifted', 'depth', 'lum', 'spec', 'ink', 'ink-2', 'ink-3', 'accent', 'on-solid']) {
      assert.match(settled('tokens.css', PANE_TWICE, `--${role}`) ?? '', /^#[0-9a-f]{6}$/, role);
    }
    for (const role of ['ok', 'warn', 'danger', 'info', 'wax-1', 'wax-2', 'wax-ink', 'who-claude', 'who-codex', 'who-agy', 'who-gemini']) {
      assert.ok(settled('tokens.css', PANE, `--${role}`), role);
    }
    for (const [mode, ratio] of [['frosted', '76%'], ['solid', '90%']]) assert.ok(settled('material.css', `${PANE}[data-surface="${mode}"] .glass`, '--glass-fill').includes(ratio), mode);
    for (const token of ['t-numeral-l', 't-title-1', 'font-voice', 'font-poetic', 'font-micro', 'font-code']) assert.ok(settled('tokens.css', PANE, '--' + token), token);
    assert.ok(rulesIn('tokens.css').some(({ rule, around }) => rule.declarations.length &&
      around.includes('@supports (transition-timing-function: linear(0, 1))')));
  });

  test('dense scripts get their own sizes', () => {
    const zh = PANE;
    const wanted = { '--lh-title': '1.25', '--t-title-1': '2.3625rem', '--t-title-2': '1.6875rem', 'line-break': 'strict', 'overflow-wrap': 'anywhere' };
    for (const [property, value] of Object.entries(wanted)) assert.equal(settled('tokens.css', property.startsWith('--') ? zh : PANE_TWICE, property), value, property);
    const upright = rulesIn('tokens.css').find(({ rule }) => rule.prelude.startsWith(`${zh} :is(`) && valueOf(rule, 'font-style') === 'normal');
    assert.ok(upright, 'emphasis stands upright');
    for (const part of ['em', '.reader-text', '.whisper', '.letter']) assert.ok(upright.rule.prelude.includes(part), part);
  });

  test('without WebGL2 the four pieces of glass on Presence are whole', () => {
    const selector = PANE + ' .glass';
    assert.equal(settled('material.css', selector, 'background'), 'var(--glass-sheen), var(--glass-fill)');
    for (const key of ['backdrop-filter', '-webkit-backdrop-filter']) assert.equal(settled('material.css', selector, key), 'var(--glass-filter)');
    assert.equal(settled('material.css', selector, 'box-shadow'), 'var(--shadow-float)');
    assert.equal(settled('material.css', PANE + ' .inst.glass', 'box-shadow'), 'var(--shadow-inst)');
    assert.equal(settled('material.css', `${selector}::before`, 'content'), '""');
    assert.equal(settled('material.css', `${selector}::before`, 'background'), 'var(--rim)');
    assert.equal(settled('material.css', `${selector}::before`, 'mask-composite'), 'exclude');
    for (const surface of PRESENCE_GLASS) {
      for (const key of ['background', 'backdrop-filter', '-webkit-backdrop-filter']) {
        assert.equal(settled('material.css', PANE + ' ' + surface, key), undefined, surface + ' inherits the shared glass');
      }
      assert.notEqual(settled('material.css', PANE + ' ' + surface + '::before', 'display'), 'none');
    }
    assert.match(settled('material.css', PANE, '--sheet-rim'), /^linear-gradient\(var\(--rim-a\)/, 'the rim follows the light');
  });

  test('the CSS glass on Presence steps aside only while WebGL2 is on', () => {
    const group = PRESENCE_GLASS.map(surface => surface.replace('.glass', '')).join(', ');
    const selector = `${WEBGL_ON} :is(${group}).glass`;
    for (const property of ['background', 'backdrop-filter', '-webkit-backdrop-filter', 'box-shadow']) assert.equal(settled('material.css', selector, property), 'none', property);
    assert.equal(settled('material.css', `${WEBGL_ON} :is(.inst, .wave-bar).glass::before`, 'display'), 'none');
    for (const surface of ['.dock.glass::before', '.dock.glass::after', '.sheet.glass:not([data-handing])::before']) {
      assert.equal(settled('material.css', `${WEBGL_ON}[data-view="presence"] ${surface}`, 'opacity'), '0', surface);
    }
    // and no other rule in any file takes it away behind our back
    const strips = /^(background|background-color|backdrop-filter|-webkit-backdrop-filter|box-shadow):\s*none\b/;
    for (const { rule, name } of everyRule()) {
      if (!rule.declarations.some((declaration) => strips.test(declaration))) continue;
      for (const selector of selectorsOf(rule)) {
        if (/\.(inst|wave-bar|dock|sheet)(?![\w-])/.test(subjectOf(selector))) assert.ok(selector.includes('[data-webgl="on"]'), `${name}:${rule.line} ${selector}`);
      }
    }
  });

  test('a still picture of the place stands in for the canvas', () => {
    assert.equal(settled('material.css', `${PANE} .lg-fallback-bg`, 'display'), 'none');
    assert.equal(settled('material.css', `${WEBGL_NOT_ON} .lg-fallback-bg`, 'display'), 'block');
    assert.match(settled('material.css', `${WEBGL_NOT_ON} .lg-fallback-bg::before`, 'filter'), /blur\(/);
    assert.match(settled('material.css', `${WEBGL_NOT_ON} .lg-fallback-bg::after`, 'background'), /var\(--void\)/);
  });

  test('opening the sheet adds only the masked inner blur over WebGL glass', () => {
    const layer = WEBGL_ON + '[data-view="presence"] .sheet.glass:not([data-handing])::after';
    assert.equal(settled('material.css', layer, 'opacity'), 'min(.999, var(--open) * 3)');
    assert.equal(settled('material.css', layer, 'backdrop-filter'), 'blur(11px)');
    assert.equal(settled('material.css', layer, 'mask-composite'), 'intersect');
    assert.equal(settled('dialogue.css', layer, 'backdrop-filter'), undefined);
    assert.ok(rulesIn('material.css').some(({ rule, around }) => around.includes('@media (prefers-contrast: more)') &&
      selectorsOf(rule).includes(PANE + ' .glass') && valueOf(rule, '--glass-filter') === 'none !important'));
  });

  test('solid is not black', () => {
    assert.equal(settled('material.css', `${PANE} .solid-sheet`, 'background'), 'color-mix(in srgb, var(--plane) 74%, var(--depth))');
    for (const { rule, name } of everyRule()) {
      for (const declaration of rule.declarations) assert.doesNotMatch(declaration, /^background(-color)?:\s*(#000(000)?|black|rgb\(0 0 0\)|var\(--void\))$/, `${name}:${rule.line}`);
    }
  });

  test('a menu with dark lettering stays pale in solid and high contrast modes', () => {
    const milk = ' .menu.glass[data-milk]';
    const solid = PANE + '[data-surface="solid"]' + milk;
    assert.match(settled('dialogue.css', solid, '--glass-fill'), /var\(--spec\)/);
    assert.equal(settled('dialogue.css', solid, '--glass-filter'), 'none');
    assert.ok(rulesIn('dialogue.css').some(({ rule, around }) => around.some(a => a.includes('prefers-contrast: more')) &&
      selectorsOf(rule).includes(PANE + milk) && valueOf(rule, '--glass-fill').includes('var(--spec)')));
  });

  test('animations are ours alone, and every one that is used exists', () => {
    const names = [...trees.values()].flatMap((tree) => atRules(tree).filter(({ prelude }) => prelude.startsWith('@keyframes')).map(({ prelude }) => prelude.split(' ')[1]));
    assert.equal(new Set(names).size, names.length, 'none is defined twice');
    for (const name of names) assert.match(name, /^lg-/, 'keyframes are global, so they carry a prefix');
    for (const { rule, name } of everyRule()) {
      const animation = valueOf(rule, 'animation');
      if (animation === undefined || animation === 'none') continue;
      assert.ok(names.includes(animation.split(' ')[0]), `${name}:${rule.line} ${animation}`);
    }
  });
});

/* ==========================================================================
   2. The sources of the parts
   ========================================================================== */

const LG_FILES = ['store.ts', 'ui/CommandFinder.tsx', 'ui/Controls.tsx', 'ui/DraftTray.tsx', 'ui/GlassPopover.tsx', 'ui/GlassSheet.tsx', 'ui/Unfold.tsx', 'ui/menu-controller.ts', 'ui/icons.ts', 'ui/Toasts.tsx', 'ui/berth.ts', 'ui/motion.ts'];
const VALUES_FROM_REACT = new Set(['Fragment', 'useState', 'useRef', 'useMemo', 'useCallback', 'useEffect', 'useLayoutEffect', 'useSyncExternalStore']);
const TYPES_FROM_REACT = new Set(['ComponentPropsWithoutRef', 'ReactNode', 'CSSProperties', 'RefObject', 'KeyboardEvent', 'PointerEvent', 'MouseEvent', 'ChangeEvent']);

describe('sources', () => {
  const sources = new Map(LG_FILES.filter((name) => existsSync(fileURLToPath(new URL(name, LG)))).map((name) => [name, read(new URL(name, LG))]));
  const importsOf = (code) => [...code.matchAll(/^import\s+(type\s+)?\{([^}]*)\}\s+from\s+'([^']+)';/gm)].map(([, type, names, from]) => ({ type: type !== undefined, names: names.split(',').map((name) => name.trim()).filter(Boolean), from }));

  test('the files are the ones that were asked for', () => {
    assert.deepEqual([...sources.keys()].sort(), [...LG_FILES].sort());
  });

  test('nothing a headless reconciler or one of the two Reacts would refuse', () => {
    const refused = {
      createContext: /\bcreateContext\b/,
      useContext: /\buseContext\b/,
      'inert as a JSX attribute': /\sinert=|<[A-Za-z][^<>]*\sinert[\s/>]/,
      'useRef() without a value': /\buseRef\s*(<[^;]*?>)?\(\s*\)/,
      '<style': /<style/i,
      'the size of the window': /\binner(Width|Height)\b/,
      'the global JSX namespace': /\bJSX\./,
      'a callback ref': /\bref=\{\s*(\(|[\w$]+\s*=>)/,
      'position: fixed': /position:\s*['"]?fixed/,
      'markup from a string': /innerHTML|dangerouslySetInnerHTML/,
    };
    for (const [name, code] of sources) {
      const portals = code.match(/createPortal\([^;\n]+?\)/g) ?? [];
      assert.deepEqual(portals, name === 'ui/Unfold.tsx' ? ['createPortal(card, host)'] : []);
      assert.equal(code.includes("from 'react-dom'"), name === 'ui/Unfold.tsx');
      for (const [what, pattern] of Object.entries(refused)) assert.doesNotMatch(code, pattern, `${name}: ${what}`);
    }
  });

  test('only the hooks on the list, and types only as types', () => {
    for (const [name, code] of sources) {
      assert.doesNotMatch(code, /^import\s+(\*|[A-Za-z_$]+\b(?!\s*\{)).*from\s+'react'/m, `${name} takes names from react one by one`);
      const fromReact = importsOf(code).filter(({ from }) => from === 'react');
      for (const { type, names } of fromReact) {
        for (const item of names) assert.ok((type ? TYPES_FROM_REACT : VALUES_FROM_REACT).has(item), `${name} imports ${item}`);
      }
      // a hook that is called is one that was imported or is written in the same file
      const known = new Set([...importsOf(code).flatMap(({ names }) => names), ...[...code.matchAll(/function (use[A-Z]\w*)/g)].map(([, hook]) => hook)]);
      for (const [, hook] of code.matchAll(/(?<![\w.$])(use[A-Z]\w*)\s*(?:<[^;()]*>)?\(/g)) assert.ok(known.has(hook), `${name} calls ${hook}`);
    }
  });

  test('imports are relative, end in .js and lead somewhere', () => {
    for (const [name, code] of sources) {
      for (const { from, names } of importsOf(code)) {
        if (from === 'react') continue;
        if (from === 'react-dom') {
          assert.equal(name, 'ui/Unfold.tsx');
          assert.deepEqual(names, ['createPortal']);
          continue;
        }
        assert.match(from, /^\.{1,2}\/.*\.js$/, `${name} imports ${from}`);
        const target = pathIn(LG, new URL(from, new URL(name, LG))).replace(/\.js$/, '');
        const source = ['.ts', '.tsx'].map(ext => new URL(target + ext, LG)).filter(existsSync).map(read)[0];
        assert.ok(source !== undefined, `${name} imports ${from}, which is not there`);
        for (const item of names) assert.match(source, new RegExp(`export (?:async )?(?:(?:const|function|interface|type|let|class) ${item}\\b|(?:type )?\\{[^}]*\\b${item}\\b)`), `${name}: ${from} does not export ${item}`);
      }
    }
  });

  test('syntax that only has to be erased', () => {
    for (const [name, code] of sources) {
      assert.doesNotMatch(code, /^\s*(export\s+)?(declare\s+)?(const\s+)?enum\s/m, `${name}: enum`);
      assert.doesNotMatch(code, /^\s*(export\s+)?namespace\s/m, `${name}: namespace`);
      assert.doesNotMatch(code, /constructor\([^)]*\b(public|private|protected|readonly)\s/, `${name}: parameter property`);
    }
  });

  test('sources are valid UTF-8 without replacement or direction controls', () => {
    const urls = [
      ...CSS_FILES.map((name) => new URL(name, STYLES)),
      ...LG_FILES.map((name) => new URL(name, LG)),
      new URL('lg-primitives.test.mjs', OUT),
    ];
    for (const url of urls) {
      const bytes = readFileSync(fileURLToPath(url));
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      assert.doesNotMatch(decoded, /[\u0000\ufffd\u202a-\u202e\u2066-\u2069]/, url.href);
    }
  });
});

/* ==========================================================================
   3. Running
   ========================================================================== */

const store = await import(new URL('store.ts', LG).href);
const motion = await import(new URL('ui/motion.ts', LG).href);
const menu = { ...await import(new URL('ui/menu-controller.ts', LG).href), ...await import(new URL('ui/icons.ts', LG).href) };
const react = await import('react');

describe('store', () => {
  const { createStore, useStore, navStore, navigate, setFinderOpen, ambientStore, draftStore, stageDraft, undoDraft, discardAllDrafts, commitAllDrafts, toastStore, pushToast, dismissToast, menuStore } = store;

  afterEach(() => {
    for (const each of [navStore, ambientStore, draftStore, toastStore, menuStore]) each.reset();
    react.unmount();
  });

  test('createStore merges, replaces, resets', () => {
    const point = createStore({ x: 1, y: 2 });
    point.setState({ x: 5 });
    assert.deepEqual(point.getSnapshot(), { x: 5, y: 2 });
    point.setState((previous) => ({ y: previous.y + 1 }));
    assert.deepEqual(point.getSnapshot(), { x: 5, y: 3 });
    point.setState({ x: 0, y: 0 }, true);
    assert.deepEqual(point.getSnapshot(), { x: 0, y: 0 });
    point.reset();
    assert.deepEqual(point.getSnapshot(), { x: 1, y: 2 });

    const number = createStore(1);
    number.setState((previous) => previous + 1);
    assert.equal(number.getSnapshot(), 2);
  });

  test('listeners hear changes, and only changes, until they leave', () => {
    const point = createStore({ x: 1 });
    let heard = 0;
    const leave = point.subscribe(() => {
      heard += 1;
    });
    const before = point.getSnapshot();
    point.setState({ x: 1 });
    assert.equal(heard, 0);
    assert.equal(point.getSnapshot(), before, 'the same state is the same object');
    point.setState({ x: 2 });
    assert.equal(heard, 1);
    leave();
    point.setState({ x: 3 });
    assert.equal(heard, 1);
  });

  test('a listener may leave while it is being told', () => {
    const number = createStore(0);
    const heard = [];
    const leaveFirst = number.subscribe(() => {
      heard.push('first');
      leaveFirst();
    });
    number.subscribe(() => heard.push('second'));
    number.setState(1);
    number.setState(2);
    assert.deepEqual(heard, ['first', 'second', 'second']);
  });

  test('useStore keeps one selection as long as it says the same', () => {
    const list = createStore({ items: [1, 2, 3], other: 0 });
    const even = () => useStore(list, (state) => state.items.filter((item) => item % 2 === 0));
    const first = react.render(even);
    assert.deepEqual(first, [2]);
    list.setState({ other: 1 });
    assert.equal(react.render(even), first, 'a change elsewhere does not make a new list');
    list.setState({ items: [2, 4] });
    assert.deepEqual(react.render(even), [2, 4]);
  });

  test('interleaved snapshot readers keep their own nested results', () => {
    const point = createStore({ x: 1 });
    const first = react.render(() => useStore(point, ({ x }) => [{ x }]));
    const readFirst = react.reader;
    const second = react.render(() => useStore(point, ({ x }) => ({ copy: { x } })));
    assert.equal(readFirst(), first);
    assert.equal(react.reader(), second);
    point.setState({ x: 2 });
    assert.deepEqual(readFirst(), [{ x: 2 }]);
    assert.equal(readFirst(), readFirst());
  });

  test('absent keys differ from undefined and inherited names are not drafts', () => {
    const state = createStore({});
    state.setState({ optional: undefined });
    assert.ok(Object.hasOwn(state.getSnapshot(), 'optional'));
    assert.equal(undoDraft('constructor'), false);
    stageDraft({ key: 'a', label: 'a', before: 1, after: 1 });
    assert.deepEqual(draftStore.getSnapshot(), {});
    stageDraft({ key: 'constructor', label: 'Name', before: 0, after: 1 });
    assert.equal(draftStore.getSnapshot().constructor.before, 0);
  });

  test('navStore begins on Presence and leaves things behind when it goes', () => {
    assert.deepEqual(navStore.getSnapshot(), { view: 'presence', posture: 'line', sheetDetent: 'peek', outlook: false, finderOpen: false, unfoldId: null, errand: null });
    navStore.setState({ sheetDetent: 'full', unfoldId: 'weather', outlook: true });
    setFinderOpen(!navStore.getSnapshot().finderOpen);
    assert.equal(navStore.getSnapshot().finderOpen, true);
    navigate('studio');
    assert.deepEqual(navStore.getSnapshot(), { view: 'studio', posture: 'bead', sheetDetent: 'peek', outlook: false, finderOpen: false, unfoldId: null, errand: null });
    navigate('presence');
    assert.equal(navStore.getSnapshot().posture, 'line');
  });

  test('ambientStore draws with CSS until WebGL2 says it works', () => {
    const { surface, webgl, motion: mode, keptLabel } = ambientStore.getSnapshot();
    assert.deepEqual({ surface, webgl, mode, keptLabel }, { surface: 'clear', webgl: 'off', mode: 'living', keptLabel: null });
  });

  test('a draft keeps the first "before" and goes when one comes back to it', () => {
    const undone = [];
    stageDraft({ key: 'glass', label: 'Glass', before: 'clear', after: 'frosted', onUndo: (entry) => undone.push(entry.before) });
    stageDraft({ key: 'glass', label: 'Glass', before: 'frosted', after: 'solid', onUndo: () => undone.push('wrong') });
    assert.deepEqual(Object.keys(draftStore.getSnapshot()), ['glass']);
    assert.equal(draftStore.getSnapshot().glass.before, 'clear');
    assert.equal(draftStore.getSnapshot().glass.after, 'solid');
    assert.equal(undoDraft('glass'), true);
    assert.deepEqual(undone, ['clear']);
    assert.equal(undoDraft('glass'), false);

    stageDraft({ key: 'sound', label: 'Sound', before: false, after: true });
    stageDraft({ key: 'sound', label: 'Sound', before: true, after: false });
    assert.deepEqual(draftStore.getSnapshot(), {});
  });

  test('discarding takes everything back, the latest first', () => {
    const undone = [];
    for (const key of ['a', 'b', 'c']) stageDraft({ key, label: key, before: 0, after: 1, onUndo: () => undone.push(key) });
    discardAllDrafts();
    assert.deepEqual(undone, ['c', 'b', 'a']);
    assert.deepEqual(draftStore.getSnapshot(), {});
  });

  test('keeping empties the tray at once, and brings back what failed', async () => {
    const kept = [];
    stageDraft({ key: 'now', label: 'Now', before: 0, after: 1, onCommit: (entry) => void kept.push(entry.after) });
    stageDraft({ key: 'later', label: 'Later', before: 0, after: 2, onCommit: async (entry) => kept.push(entry.after) });
    stageDraft({ key: 'refused', label: 'Refused', before: 0, after: 3, onCommit: () => Promise.reject(new Error('offline')) });
    stageDraft({ key: 'broken', label: 'Broken', before: 0, after: 4, onCommit: () => { throw new Error('broken'); } });
    const outcome = commitAllDrafts();
    assert.deepEqual(draftStore.getSnapshot(), {});
    const { committed, failed } = await outcome;
    assert.deepEqual(kept, [1, 2]);
    assert.deepEqual(committed.map((entry) => entry.key), ['now', 'later']);
    assert.deepEqual(failed.map(({ entry, reason }) => [entry.key, reason.message]), [['refused', 'offline'], ['broken', 'broken']]);
    assert.deepEqual(Object.keys(draftStore.getSnapshot()), ['refused', 'broken']);
    assert.deepEqual(await commitAllDrafts().then((next) => next.failed.length), 2);
  });

  test('a failed save rebases later edits, including a return to the original', async () => {
    for (const after of [2, 0]) {
      stageDraft({ key: 'x', label: 'X', before: 0, after: 1, onCommit: async () => { throw Error('offline'); } });
      const attempt = commitAllDrafts();
      stageDraft({ key: 'x', label: 'X', before: 1, after });
      await attempt;
      const pending = draftStore.getSnapshot().x;
      if (after === 0) assert.equal(pending, undefined);
      else assert.deepEqual([pending.before, pending.after], [0, 2]);
      discardAllDrafts();
    }
  });

  test('two saves of one key reach storage in order, a stale failure cannot reappear', async () => {
    const first = Promise.withResolvers();
    const writes = [];
    stageDraft({ key: 'x', label: 'X', before: 0, after: 1, onCommit: () => first.promise });
    const old = commitAllDrafts();
    stageDraft({ key: 'x', label: 'X', before: 1, after: 2, onCommit: e => writes.push([e.before, e.after]) });
    stageDraft({ key: 'y', label: 'Y', before: 5, after: 6, onCommit: e => writes.push([e.before, e.after]) });
    const next = commitAllDrafts();
    assert.deepEqual(writes, [[5, 6]]);
    first.reject(Error('offline'));
    assert.equal((await old).failed.length, 1);
    assert.equal((await next).committed.length, 2);
    assert.deepEqual(writes, [[5, 6], [0, 2]]);
    assert.deepEqual(draftStore.getSnapshot(), {});
  });

  test('toasts come, are replaced, give way and go', () => {
    const first = pushToast('Hello');
    const second = pushToast({ message: 'Kept', tone: 'ok' });
    assert.notEqual(first, second);
    assert.deepEqual(toastStore.getSnapshot().items.map(({ message, tone }) => [message, tone]), [['Hello', 'info'], ['Kept', 'ok']]);
    pushToast({ id: first, message: 'Hello again' });
    assert.deepEqual(toastStore.getSnapshot().items.map((item) => item.message), ['Hello again', 'Kept']);
    dismissToast(first);
    dismissToast('nobody');
    assert.deepEqual(toastStore.getSnapshot().items.map((item) => item.id), [second]);
    for (let i = 0; i < 9; i++) pushToast(`number ${i}`);
    assert.equal(toastStore.getSnapshot().items.length, 2);
    assert.equal(toastStore.getSnapshot().items.at(-1).message, 'number 8');
    toastStore.reset();
    assert.deepEqual(toastStore.getSnapshot().items, []);
  });
});

describe('motion', () => {
  const { E, isReducedMotion, release, rubber } = motion;
  const saved = { matchMedia: globalThis.matchMedia, requestAnimationFrame: globalThis.requestAnimationFrame };
  const put = (name, value) => {
    if (value === undefined) delete globalThis[name];
    else globalThis[name] = value;
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) put(name, value);
  });

  test('five curves, short ones', () => {
    assert.deepEqual(Object.keys(E).sort(), ['leave', 'lens', 'menu', 'settle', 'sheet']);
    for (const [name, { duration, easing }] of Object.entries(E)) {
      assert.ok(duration >= 120 && duration <= 500, `${name} ${duration}`);
      assert.match(easing, /^(linear|cubic-bezier)\(.+\)$/, name);
    }
  });

  test('a measurable headless ref is not a DOM node', async () => {
    const host = { focus() {}, getBoundingClientRect: () => ({ width: 100, height: 30 }), animate() {} };
    assert.equal(motion.paneOf({ current: host }, host), null);
    await motion.leave(host);
  });

  test('a stopped spring retargeted before the next frame has only one clock', () => {
    const queue = [];
    put('requestAnimationFrame', callback => queue.push(callback));
    const spring = release({ from: 200, to: 0, onUpdate() {} });
    spring.stop();
    spring.to(500);
    assert.equal(queue.length, 1);
    queue.shift()(performance.now() + 16);
    assert.equal(queue.length, 1);
    spring.stop();
    queue.shift()(performance.now() + 32);
    assert.equal(queue.length, 0);
  });

  test('drag checks the initial target, releases capture, and leaves clicks alone on cancel', () => {
    const view = new EventTarget();
    const el = Object.assign(new EventTarget(), { ownerDocument: { defaultView: view }, setPointerCapture() {} });
    const send = (target, type, y) => target.dispatchEvent(Object.assign(new Event(type), { button: 0, pointerId: 1, clientY: y, clientX: 0 }));
    let source, ended, captured = true;
    el.hasPointerCapture = () => captured;
    el.releasePointerCapture = () => { captured = false; };
    const stop = motion.drag(el, { axis: 'y', onStart: e => { source = e.target; }, onEnd: (d, v) => { ended = [d, v]; } });
    send(el, 'pointerdown', 10);
    send(view, 'pointermove', 28);
    assert.equal(source, el);
    send(view, 'pointercancel', 30);
    assert.deepEqual(ended, [18, 0]);
    assert.ok(el.dispatchEvent(new Event('click', { cancelable: true })));
    send(el, 'pointerdown', 0);
    send(view, 'pointermove', 24);
    stop();
    assert.equal(captured, false);
  });

  test('rubber gives way less and less and never more than its size', () => {
    for (const size of [40, 120, 600]) {
      let last = 0;
      let gain = Infinity;
      for (let over = 10; over <= 5000; over += 10) {
        const at = rubber(over, size);
        assert.ok(at > last, 'always further');
        assert.ok(at < size, 'never past its size');
        assert.ok(at < over, 'always behind the finger');
        assert.ok(at - last <= gain + 1e-9, 'always harder');
        gain = at - last;
        last = at;
        assert.equal(rubber(-over, size), -at, 'the same both ways');
      }
      assert.ok(rubber(1e9, size) > size * 0.999, 'it comes as close as one likes');
    }
    assert.equal(rubber(0, 120), 0);
    assert.equal(rubber(50, 0), 0);
  });

  test('reduced motion is asked for each time, and without a window it is not reduced', () => {
    put('matchMedia', undefined);
    assert.equal(isReducedMotion(), false);
    put('matchMedia', (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
    assert.equal(isReducedMotion(), true);
    put('matchMedia', () => ({ matches: false }));
    assert.equal(isReducedMotion(), false);
  });

  test('with reduced motion, or without frames, a spring is simply there', () => {
    for (const [reduced, frames] of [[true, () => assert.fail('no frame is asked for')], [false, undefined]]) {
      put('matchMedia', () => ({ matches: reduced }));
      put('requestAnimationFrame', frames);
      const seen = [];
      let rests = 0;
      const handle = release({ from: 0, to: 300, velocity: 900, onUpdate: (value) => seen.push(value), onRest: () => (rests += 1) });
      assert.deepEqual(seen, [300]);
      assert.equal(rests, 1);
      handle.to(120);
      assert.deepEqual(seen, [300, 120]);
      assert.deepEqual(handle.stop(), { x: 120, v: 0 });
    }
  });

  test('a spring keeps the speed of the finger and comes to rest at its goal', () => {
    put('matchMedia', () => ({ matches: false }));
    let queue = [];
    put('requestAnimationFrame', (callback) => queue.push(callback));
    const run = (frames, clock) => {
      for (let i = 0; i < frames && queue.length > 0; i++) {
        clock.now += 16;
        const due = queue;
        queue = [];
        for (const callback of due) callback(clock.now);
      }
    };
    const seen = [];
    let rests = 0;
    const handle = release({ from: 100, to: 500, velocity: -2400, k: 187, c: 23.5, onUpdate: (value) => seen.push(value), onRest: () => (rests += 1) });
    const clock = { now: performance.now() };
    run(400, clock);
    assert.ok(seen[0] < 100, 'first it goes on the way it was going');
    assert.equal(seen.at(-1), 500);
    assert.equal(rests, 1);
    assert.ok(Math.max(...seen) < 500 * 1.05, 'heavy glass hardly overshoots');
    assert.equal(queue.length, 0, 'at rest it asks for no more frames');
    handle.to(200);
    clock.now = performance.now();
    run(2, clock);
    const { x, v } = handle.stop();
    assert.ok(x < 500 && x > 200 && v < 0, 'it can be sent on and held on the way');
  });
});

describe('menu placement', () => {
  const { computeMenuPlacement, ICON_PATHS } = menu;
  const wide = { left: 140, top: 60, width: 1440, height: 900 };
  const narrow = { left: 24, top: 80, width: 320, height: 520 };
  const at = (kin, x, y, width = 40, height = 32) => ({ left: kin.left + x, top: kin.top + y, width, height });

  test('it stays inside the pane wherever its anchor is', () => {
    for (const kin of [wide, narrow, { left: 0, top: 0, width: 180, height: 90 }]) {
      for (const align of ['start', 'end']) {
        for (const prefer of ['below', 'above']) {
          for (const size of [{ width: 208, height: 180 }, { width: 320, height: 2000 }, { width: 5000, height: 40 }, { width: 0, height: 0 }]) {
            for (let x = -0.4; x <= 1.4; x += 0.2) {
              for (let y = -0.4; y <= 1.4; y += 0.2) {
                const anchor = at(kin, x * kin.width, y * kin.height);
                const place = computeMenuPlacement(kin, anchor, size, { align, prefer });
                const say = JSON.stringify({ kin, anchor, size, align, prefer, place });
                assert.ok(place.left >= 0 && place.left + place.width <= kin.width + 1e-6, `left and right ${say}`);
                assert.ok(place.top >= 0 && place.top + place.height <= kin.height + 1e-6, `above and below ${say}`);
                assert.ok(place.maxHeight >= 0 && place.top + place.maxHeight <= kin.height + 1e-6, `room to grow ${say}`);
                assert.ok(place.height <= place.maxHeight + 1e-6, `fits its own limit ${say}`);
              }
            }
          }
        }
      }
    }
  });

  test('it hangs below its anchor, from its left edge', () => {
    const place = computeMenuPlacement(wide, at(wide, 400, 200), { width: 208, height: 180 });
    assert.deepEqual({ side: place.side, left: place.left, top: place.top }, { side: 'below', left: 400, top: 239 });
    assert.equal(place.origin, '20px 0%');
  });

  test('near the lower edge it stands above, and does not cover its anchor', () => {
    const place = computeMenuPlacement(wide, at(wide, 400, 850), { width: 208, height: 180 });
    assert.equal(place.side, 'above');
    assert.equal(place.top + place.height, 850 - 7);
    assert.match(place.origin, /100%$/);
  });

  test('near the right edge it moves in; align end hangs from the right edge of the anchor', () => {
    const pushed = computeMenuPlacement(wide, at(wide, 1420, 200), { width: 208, height: 180 });
    assert.equal(pushed.left + pushed.width, 1440 - 12);
    const ended = computeMenuPlacement(wide, at(wide, 700, 200), { width: 208, height: 180 }, { align: 'end' });
    assert.equal(ended.left + ended.width, 740);
  });

  test('in a narrow pane a long list becomes narrower and scrolls', () => {
    const place = computeMenuPlacement(narrow, at(narrow, 250, 60), { width: 400, height: 1200 });
    assert.equal(place.left, 12);
    assert.equal(place.width, 320 - 24);
    assert.equal(place.side, 'below');
    assert.equal(place.top + place.maxHeight, 520 - 12);
  });

  test('where the pane stands in the window makes no difference', () => {
    const moved = { ...wide, left: -300, top: 777 };
    const size = { width: 208, height: 180 };
    assert.deepEqual(computeMenuPlacement(moved, at(moved, 400, 200), size), computeMenuPlacement(wide, at(wide, 400, 200), size));
  });

  test('no remaining height cannot produce a negative popup', () => {
    const placement = computeMenuPlacement(narrow, at(narrow, 0, 300), { width: 100, height: 200 }, { maxHeight: -10 });
    assert.equal(placement.height, 0);
    assert.equal(placement.maxHeight, 0);
  });

  test('every sign has a line', () => {
    for (const [name, paths] of Object.entries(ICON_PATHS)) {
      assert.ok(paths.length > 0, name);
      for (const path of paths) assert.match(typeof path === 'string' ? path : path.d, /^[Mm][\d\s.,a-zA-Z-]+$/, name);
    }
  });
});

/* ==========================================================================
   4. A page without a browser

   Just enough of the DOM for these parts, and strict where it matters: an event runs down through the capture listeners and
   up again; what is disabled, out of the page or inside something inert cannot take the focus and cannot be pressed; whoever
   goes out of the page or becomes inert loses the focus. Nothing here is global: a part that reaches for window or document
   fails. (Node, Element, ResizeObserver, getComputedStyle and requestAnimationFrame are lent for one test at a time.)
   ========================================================================== */

class PageEvent {
  bubbles = true;
  cancelable = true;
  defaultPrevented = false;
  target = null;
  currentTarget = null;
  stopped = false;
  constructor(type, init = {}) {
    this.type = type;
    this.timeStamp = performance.now();
    Object.assign(this, init);
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}

class PageTarget {
  #listeners = [];
  /** Where an event goes after this one. */
  get above() { return null; }
  get listenerCount() { return this.#listeners.length; }
  addEventListener(type, run, options) {
    const capture = typeof options === 'boolean' ? options : options?.capture === true;
    if (this.#listeners.some((l) => l.type === type && l.run === run && l.capture === capture)) return;
    this.#listeners.push({ type, run, capture, once: options?.once === true });
  }
  removeEventListener(type, run, options) {
    const capture = typeof options === 'boolean' ? options : options?.capture === true;
    this.#listeners = this.#listeners.filter((l) => !(l.type === type && l.run === run && l.capture === capture));
  }
  hear(event, capture) {
    for (const l of [...this.#listeners]) {
      if (l.type !== event.type || l.capture !== capture || !this.#listeners.includes(l)) continue;
      if (l.once) this.#listeners = this.#listeners.filter((other) => other !== l);
      event.currentTarget = this;
      l.run.call(this, event);
    }
  }
  /** False if somebody prevented what usually follows. */
  dispatchEvent(event) {
    event.target = this;
    const path = [];
    for (let node = this; node !== null; node = node.above) path.push(node);
    for (const node of [...path].reverse()) if (!event.stopped) node.hear(event, true);
    for (const node of event.bubbles ? path : path.slice(0, 1)) if (!event.stopped) node.hear(event, false);
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

/** Fields a failed test need not print. */
const hidden = (target, fields) => {
  for (const [name, value] of Object.entries(fields)) Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
};
let nodeSerial = 0;

class PageNode extends PageTarget {
  /** Two nodes are never alike, however alike they look: assert.deepEqual has to see that. */
  serial = ++nodeSerial;
  constructor(nodeType, ownerDocument) {
    super();
    hidden(this, { nodeType, ownerDocument, parentNode: null, childNodes: [] });
  }
  get above() { return this.parentNode; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
  get childElementCount() { return this.children.length; }
  get isConnected() {
    let node = this;
    while (node.parentNode !== null) node = node.parentNode;
    return node.nodeType === 9;
  }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map((node) => node.textContent).join(''); }
  contains(other) {
    for (let node = other; node instanceof PageNode; node = node.parentNode) if (node === this) return true;
    return false;
  }
  insertBefore(node, before) {
    node.remove();
    const at = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    assert.notEqual(at, -1, 'insertBefore: not a child of this node');
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    assert.notEqual(at, -1, 'removeChild: not a child of this node');
    const doc = this.nodeType === 9 ? this : this.ownerDocument;
    const focused = node.contains(doc.activeElement);
    this.childNodes.splice(at, 1);
    node.parentNode = null;
    if (focused) doc.focused = null;
    return node;
  }
  append(...items) { for (const item of items) this.insertBefore(typeof item === 'string' ? new PageText(item, this.ownerDocument) : item, null); }
  remove() { this.parentNode?.removeChild(this); }
  replaceChildren(...items) {
    for (const node of [...this.childNodes]) node.remove();
    this.append(...items);
  }
}

class PageText extends PageNode {
  constructor(data, ownerDocument) {
    super(3, ownerDocument);
    this.data = data;
  }
}

/** Reads '' for what was never set, the way a CSSStyleDeclaration does. */
const pageStyle = () => {
  const set = {
    setProperty(name, value) { set[name] = String(value); },
    removeProperty(name) { delete set[name]; },
    getPropertyValue: (name) => set[name] ?? '',
  };
  return new Proxy(set, { get: (target, name) => (typeof name === 'string' ? target[name] ?? '' : undefined) });
};

/** Selectors as these parts write them: a, .b, #c, [d], [e="f"], :not(...), :disabled, :scope, one after another or with > between them. */
function parseSelector(text) {
  return splitOutside(text, (char) => char === ',').map((one) => {
    const steps = [];
    let child = false;
    for (const part of splitOutside(one.replace(/\s*>\s*/g, ' > '), (char) => char === ' ')) {
      if (part === '>') { child = true; continue; }
      const tests = [];
      let rest = part;
      const take = (pattern, make) => {
        const found = pattern.exec(rest);
        if (found === null) return false;
        rest = rest.slice(found[0].length);
        tests.push(make(...found.slice(1)));
        return true;
      };
      while (rest !== '') {
        const known = take(/^([a-z][\w-]*)/, (tag) => (el) => el.localName === tag)
          || take(/^\.([\w-]+)/, (name) => (el) => el.className.split(' ').includes(name))
          || take(/^#([\w-]+)/, (id) => (el) => el.id === id)
          || take(/^\[([\w-]+)(?:="([^"]*)")?\]/, (name, value) => (el) => el.hasAttribute(name) && (value === undefined || el.getAttribute(name) === value))
          || take(/^:not\(([^()]+)\)/, (inner) => { const matches = parseSelector(inner); return (el, scope) => !matches(el, scope); })
          || take(/^:disabled/, () => (el) => el.disabled)
          || take(/^:scope/, () => (el, scope) => el === scope);
        assert.ok(known, `a selector nobody taught this page: ${text}`);
      }
      steps.push({ child, test: (el, scope) => tests.every((test) => test(el, scope)) });
      child = false;
    }
    const fits = (el, at, scope) => {
      if (!steps[at].test(el, scope)) return false;
      if (at === 0) return true;
      for (let up = el.parentElement; up !== null; up = up.parentElement) {
        if (fits(up, at - 1, scope)) return true;
        if (steps[at].child) return false;
      }
      return false;
    };
    return (el, scope) => fits(el, steps.length - 1, scope);
  }).reduce((a, b) => (el, scope) => a(el, scope) || b(el, scope));
}

const flag = (name) => ({ get() { return this.hasAttribute(name); }, set(on) { this.toggleAttribute(name, on); }, configurable: true });
const NATIVE_FOCUS = new Set(['button', 'input', 'select', 'textarea']);

class PageElement extends PageNode {
  #attributes = new Map();
  #value = null;
  constructor(localName, ownerDocument) {
    super(1, ownerDocument);
    this.localName = localName;
    hidden(this, { style: pageStyle(), held: new Set(), scrollTop: 0, scrollLeft: 0, clientLeft: 0, clientTop: 0 });
  }
  get scrollHeight() { return this.clientHeight; }
  cloneNode(deep) {
    const copy = this.ownerDocument.createElement(this.localName);
    for (const [key, value] of this.#attributes) copy.setAttribute(key, value);
    if (deep) for (const child of this.childNodes) copy.append(child.nodeType === 3 ? new PageText(child.data, this.ownerDocument) : child.cloneNode(true));
    return copy;
  }
  get dataset() {
    const attr = key => 'data-' + key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
    return new Proxy({}, {
      get: (_, key) => this.getAttribute(attr(key)) ?? undefined,
      set: (_, key, value) => { this.setAttribute(attr(key), value); return true; },
      deleteProperty: (_, key) => { this.removeAttribute(attr(key)); return true; },
    });
  }
  getAttribute(name) { return this.#attributes.get(name) ?? null; }
  hasAttribute(name) { return this.#attributes.has(name); }
  setAttribute(name, value) {
    this.#attributes.set(name, String(value));
    if (name === 'disabled' && this.ownerDocument.focused === this) this.ownerDocument.focused = null;
  }
  removeAttribute(name) { this.#attributes.delete(name); }
  toggleAttribute(name, on = !this.hasAttribute(name)) {
    if (on) this.setAttribute(name, this.getAttribute(name) ?? '');
    else this.removeAttribute(name);
    return on;
  }
  get attributeNames() { return [...this.#attributes.keys()]; }
  get className() { return this.getAttribute('class') ?? ''; }
  get id() { return this.getAttribute('id') ?? ''; }
  get value() { return this.#value ?? this.getAttribute('value') ?? ''; }
  set value(text) { this.#value = String(text); }
  /** Whoever becomes inert with the focus inside loses it. */
  get inert() { return this.hasAttribute('inert'); }
  set inert(on) {
    assert.equal(typeof on, 'boolean', 'inert is true or false');
    this.toggleAttribute('inert', on);
    if (on && this.contains(this.ownerDocument.activeElement)) this.ownerDocument.focused = null;
  }

  /** How a failed test names it. */
  toString() { return `<${[this.localName, ...[...this.#attributes].filter(([name]) => name !== 'd').map(([name, value]) => `${name}="${value}"`)].join(' ')}>`; }

  matches(selector) { return parseSelector(selector)(this, this); }
  closest(selector) {
    const matches = parseSelector(selector);
    for (let el = this; el !== null; el = el.parentElement) if (matches(el, this)) return el;
    return null;
  }
  querySelectorAll(selector) {
    const matches = parseSelector(selector);
    const below = (el) => el.children.flatMap((child) => [...(matches(child, this) ? [child] : []), ...below(child)]);
    return below(this);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  getBoundingClientRect() {
    // where it is in the window; a part nobody has given a place has no size
    const { left = 0, top = 0, width = 0, height = 0 } = this.ownerDocument.measure(this) ?? {};
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  get offsetWidth() { return this.getBoundingClientRect().width; }
  get offsetHeight() { return this.getBoundingClientRect().height; }
  get offsetParent() { return this.ownerDocument.offsetParentOf(this); }
  get clientWidth() { return this.offsetWidth; }
  get clientHeight() { return this.offsetHeight; }
  get offsetLeft() { return this.getBoundingClientRect().left - (this.parentElement?.getBoundingClientRect().left ?? 0); }
  get offsetTop() { return this.getBoundingClientRect().top - (this.parentElement?.getBoundingClientRect().top ?? 0); }

  /** Out of reach: disabled, not in the page, or inside something inert. */
  get outOfReach() { return !this.isConnected || this.disabled || this.closest('[inert]') !== null; }
  focus() {
    const doc = this.ownerDocument;
    const takes = this.hasAttribute('tabindex') || NATIVE_FOCUS.has(this.localName) || (this.localName === 'a' && this.hasAttribute('href'));
    if (this.outOfReach || !takes || doc.activeElement === this) return;
    const before = doc.focused;
    doc.focused = null;
    before?.dispatchEvent(new PageEvent('focusout', { relatedTarget: this }));
    doc.focused = this;
    this.dispatchEvent(new PageEvent('focusin', { relatedTarget: before }));
  }
  select() { this.selected = this.value; }
  setPointerCapture(id) { this.held.add(id); }
  releasePointerCapture(id) { this.held.delete(id); }
  hasPointerCapture(id) { return this.held.has(id); }
}
Object.defineProperties(PageElement.prototype, { disabled: flag('disabled'), hidden: flag('hidden') });

class PageDocument extends PageNode {
  constructor(animated = false) {
    super(9, null);
    hidden(this, {
      focused: null,
      defaultView: new PageTarget(),
      /** The layout: gets an element, gives its place in the window or nothing. */
      measure: () => null,
      offsetParentOf: () => null,
      /** Without this list nothing can be animated, and everything is where it goes at once. With it, a test says when an animation ends. */
      animations: animated ? [] : null,
      body: null,
    });
    this.body = this.createElement('body');
    this.append(this.body);
  }
  getSelection() { return null; }
  querySelector(selector) { return this.body.querySelector(selector); }
  get above() { return this.defaultView; }
  get activeElement() { return this.focused ?? this.body; }
  createElement(name) {
    const el = new PageElement(name, this);
    if (this.animations !== null) {
      const own = [];
      el.getAnimations = () => [...own];
      el.animate = (frames, options) => {
        // An animation nobody awaits should not create an unhandled rejection on cancel.
        let completion;
        const animation = {
          el, frames, options, state: 'running',
          get finished() {
            if (!completion) {
              completion = Promise.withResolvers();
              if (animation.state === 'finished') completion.resolve();
            }
            return completion.promise;
          },
          finish() {
            if (animation.state !== 'running') return;
            animation.state = 'finished';
            if (options.fill !== 'forwards') own.splice(own.indexOf(animation), 1);
            completion?.resolve();
          },
          cancel() {
            if (own.includes(animation)) own.splice(own.indexOf(animation), 1);
            if (animation.state === 'running') completion?.reject(new DOMException('Animation cancelled', 'AbortError'));
            animation.state = 'cancelled';
          },
        };
        own.push(animation);
        this.animations.push(animation);
        return animation;
      };
    }
    return el;
  }
  createElementNS(_, name) { return this.createElement(name); }
  createRange() { return { selectNodeContents() {}, getClientRects: () => [] }; }
}

/* ==========================================================================
   5. React without a browser

   The parts are mounted by this and by nothing else, so it keeps to the order React keeps:
   - rendering first, and it touches nothing; then what goes leaves (its layout effects are taken back while it is still in the page),
     then the page changes; then the layout effects of the children, their refs before them, and only then those of the parent;
   - then the page is painted, and only then come useEffect and its undoing;
   - state that was set in a layout effect is rendered before anything is painted.
   ========================================================================== */

const FRAGMENT = Symbol.for('react.fragment');
const jsx = (type, { ref = null, ...props }, key = null) => ({ type, props, key: key === null ? null : String(key), ref });
const sameList = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

const HANDLERS = {
  click: 'onClick', keydown: 'onKeyDown', keyup: 'onKeyUp', input: 'onChange', focusin: 'onFocus', focusout: 'onBlur',
  pointerdown: 'onPointerDown', pointermove: 'onPointerMove', pointerup: 'onPointerUp', pointerenter: 'onPointerEnter', pointerleave: 'onPointerLeave',
};
const ATTRIBUTES = { className: 'class', htmlFor: 'for', tabIndex: 'tabindex', autoComplete: 'autocomplete', spellCheck: 'spellcheck', inputMode: 'inputmode', viewBox: 'viewBox' };
const attributeOf = (name) => ATTRIBUTES[name] ?? (/^(aria|data)-/.test(name) ? name : name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`));

function createReact() {
  const roots = new Set();
  let rendering = null; // the component whose hooks are being called
  let at = 0;
  let acting = 0;

  /* --- hooks */

  const hook = (kind, make) => {
    assert.ok(rendering !== null, `${kind} outside of a component`);
    const { hooks } = rendering;
    if (at === hooks.length) {
      assert.equal(rendering.mounted, false, `${rendering.name} calls more hooks than before`);
      hooks.push({ kind, ...make() });
    }
    const found = hooks[at++];
    assert.equal(found.kind, kind, `${rendering.name} calls its hooks in another order`);
    return found;
  };
  const effect = (kind) => (run, deps) => {
    const own = hook(kind, () => ({ run: null, deps: undefined, undo: undefined, due: false }));
    if (sameList(own.deps, deps)) return;
    Object.assign(own, { run, deps, due: true });
  };
  const hooks = {
    Fragment: FRAGMENT,
    useId: () => hook('useId', () => ({ id: 'test-' + ++nodeSerial })).id,
    useState(initial) {
      const fiber = rendering;
      const own = hook('useState', () => ({ value: typeof initial === 'function' ? initial() : initial, queue: [] }));
      own.set ??= (update) => {
        if (fiber.gone) return;
        if (own.queue.length === 0 && rendering !== fiber) {
          const next = typeof update === 'function' ? update(own.value) : update;
          if (Object.is(next, own.value)) return;
          update = () => next; // reuse the eager result, even if the state itself is a function
        }
        own.queue.push(update);
        if (rendering === fiber) fiber.again = true;
        else {
          assert.equal(rendering, null, `${fiber.name} was changed while ${rendering?.name} was rendering`);
          schedule(fiber);
        }
      };
      for (const update of own.queue.splice(0)) own.value = typeof update === 'function' ? update(own.value) : update;
      return [own.value, own.set];
    },
    useRef: (initial) => hook('useRef', () => ({ ref: { current: initial } })).ref,
    useMemo(make, deps) {
      const own = hook('useMemo', () => ({ deps: undefined }));
      if (!sameList(own.deps, deps)) Object.assign(own, { value: make(), deps });
      return own.value;
    },
    useCallback: (callback, deps) => hooks.useMemo(() => callback, deps),
    useLayoutEffect: effect('useLayoutEffect'),
    useEffect: effect('useEffect'),
    useSyncExternalStore(subscribe, getSnapshot) {
      const fiber = rendering;
      const own = hook('useSyncExternalStore', () => ({}));
      const value = getSnapshot();
      assert.ok(Object.is(value, getSnapshot()), 'The result of getSnapshot should be cached');
      const check = () => {
        if (!fiber.gone && !Object.is(own.value, own.getSnapshot())) schedule(fiber);
      };
      hooks.useEffect(() => {
        Object.assign(own, { value, getSnapshot });
        check();
      }, [value, getSnapshot]);
      hooks.useEffect(() => {
        check();
        return subscribe(check);
      }, [subscribe]);
      return value;
    },
  };

  /* --- rendering */

  const kindOf = (element) => (typeof element === 'object' ? element.type : '#text');

  function create(element, root) {
    const type = kindOf(element);
    const fiber = { type, element: null, root, children: [], node: null, hooks: [], mounted: false, dirty: true, gone: false, again: false };
    fiber.name = typeof type === 'function' ? type.name : String(type);
    if (type === '#text') fiber.node = new PageText('', root.doc);
    else if (typeof type === 'string') {
      fiber.node = root.doc.createElement(type);
      root.fiberOf.set(fiber.node, fiber);
    }
    return fiber;
  }

  function render(fiber, element) {
    const { root } = fiber;
    if (fiber.element === element && !fiber.dirty) {
      for (const child of fiber.children) render(child, child.element);
      return;
    }
    fiber.before = fiber.element;
    fiber.element = element;
    fiber.dirty = false;
    if (fiber.type === '#text') return;
    let output = element.props.children;
    if (typeof fiber.type === 'function') {
      let turns = 0;
      do {
        assert.ok(++turns < 25, `${fiber.name} never stops rendering`);
        fiber.again = false;
        [rendering, at] = [fiber, 0];
        try {
          output = fiber.type(element.props);
        } finally {
          rendering = null;
        }
        assert.equal(at, fiber.hooks.length, `${fiber.name} calls fewer hooks than before`);
        fiber.mounted = true;
      } while (fiber.again);
    }
    // one child per place, or per key where there is one
    const old = new Map(fiber.children.map((child) => [child.place, child]));
    const seen = new Set();
    const items = Array.isArray(output) ? output : [output];
    fiber.children = [];
    items.forEach((item, index) => {
      // Empty slots keep the indices of later siblings. A nested list has its own keys.
      if (item == null || typeof item === 'boolean') return;
      if (Array.isArray(item)) item = jsx(FRAGMENT, { children: item });
      const place = item.key ?? index;
      assert.equal(seen.has(place), false, `two children of ${fiber.name} have the key ${place}`);
      seen.add(place);
      const known = old.get(place);
      const child = known !== undefined && known.type === kindOf(item) ? known : create(item, root);
      if (child === known) old.delete(place);
      child.place = place;
      render(child, item);
      fiber.children.push(child);
    });
    root.leaving.push(...old.values());
  }

  /* --- into the page */

  const nodesOf = (fiber) => (fiber.type === PORTAL ? [] : fiber.node !== null ? [fiber.node] : fiber.children.flatMap(nodesOf));
  const undo = (fiber, kind) => {
    for (const own of fiber.hooks) {
      if (own.kind !== kind || own.undo === undefined) continue;
      const run = own.undo;
      own.undo = undefined;
      run();
    }
  };
  const attach = (ref, node) => {
    if (typeof ref === 'function') ref(node);
    else if (ref !== null) ref.current = node;
  };

  /** From the top down, while everything still stands in the page. */
  function leave(fiber) {
    fiber.gone = true;
    if (fiber.type === PORTAL) for (const node of fiber.children.flatMap(nodesOf)) node.remove();
    if (fiber.node !== null && fiber.element.ref) attach(fiber.element.ref, null);
    undo(fiber, 'useLayoutEffect');
    fiber.root.passive.push(() => undo(fiber, 'useEffect'));
    for (const child of fiber.children) leave(child);
    for (const animation of fiber.node?.getAnimations?.() ?? []) animation.cancel();
  }

  function writeProps(node, props, before) {
    for (const name of new Set([...Object.keys(before), ...Object.keys(props)])) {
      const value = props[name];
      if (name === 'children' || name === 'value' || /^on[A-Z]/.test(name) || Object.is(value, before[name])) continue;
      if (name === 'style') {
        for (const key of Object.keys({ ...before.style, ...value })) node.style[key] = value?.[key] ?? '';
        continue;
      }
      assert.notEqual(name, 'inert', 'React 18 does not know inert');
      const attribute = attributeOf(name);
      const spoken = /^(aria|data)-/.test(name) || name === 'spellCheck';
      if (value === undefined || value === null || (value === false && !spoken)) node.removeAttribute(attribute);
      else node.setAttribute(attribute, value === true && !spoken ? '' : value);
    }
    if (props.value !== undefined && node.value !== String(props.value)) node.value = props.value;
  }

  /** Children first. A node that is already in its place is not touched, and strangers among the children stay where they are. */
  function place(fiber, parent) {
    const { node, element, before } = fiber;
    for (const child of fiber.children) place(child, node ?? parent);
    if (typeof fiber.type === 'function') {
      for (const own of fiber.hooks) {
        if (own.kind !== 'useLayoutEffect' || !own.due || own.undo === undefined) continue;
        const run = own.undo;
        own.undo = undefined;
        run();
      }
    }
    if (node === null || element === before) return;
    if (fiber.type === '#text') node.data = String(element);
    else {
      writeProps(node, element.props, before?.props ?? {});
      if (before && before.ref !== element.ref) attach(before.ref, null);
    }
  }
  function arrange(fiber) {
    for (const child of fiber.children) arrange(child);
    if (fiber.type === PORTAL) {
      for (const node of fiber.children.flatMap(nodesOf)) if (node.parentNode !== fiber.element.props.host) fiber.element.props.host.append(node);
      return;
    }
    if (fiber.node === null || fiber.type === '#text') return;
    const wanted = fiber.children.flatMap(nodesOf);
    let next = null;
    for (const node of wanted.reverse()) {
      const { childNodes } = fiber.node;
      const after = childNodes.slice(childNodes.indexOf(node) + 1).find((other) => wanted.includes(other)) ?? null;
      if (node.parentNode !== fiber.node || after !== next) fiber.node.insertBefore(node, next);
      next = node;
    }
  }

  function layout(fiber) {
    for (const child of fiber.children) layout(child);
    const { ref } = fiber.element;
    if (fiber.node !== null && ref && ref.current !== fiber.node) attach(ref, fiber.node);
    for (const own of fiber.hooks) {
      if (!own.due) continue;
      own.due = false;
      if (own.kind === 'useLayoutEffect') own.undo = own.run() ?? undefined;
      else {
        const { run } = own;
        fiber.root.passive.push(() => {
          const last = own.undo;
          own.undo = undefined;
          last?.();
        });
        fiber.root.passiveNext.push(() => {
          if (!fiber.gone) own.undo = run() ?? undefined;
        });
      }
    }
    fiber.before = fiber.element;
  }

  function afterPaint(root) {
    const due = [...root.passive.splice(0), ...root.passiveNext.splice(0)];
    for (const run of due) run();
  }

  function commit(root) {
    const { top } = root;
    for (const fiber of root.leaving.splice(0)) {
      if (fiber.gone) continue;
      leave(fiber);
      for (const node of nodesOf(fiber)) node.remove();
    }
    if (top === null) return;
    place(top, root.container);
    arrange({ children: [top], node: root.container, type: 'root' });
    layout(top);
  }

  /** Until nothing is left to do. */
  function settle(root) {
    if (root.settling) return;
    root.settling = true;
    try {
      let turns = 0;
      while (root.pending || root.passive.length > 0 || root.passiveNext.length > 0) {
        assert.ok(++turns < 50, 'Maximum update depth exceeded');
        while (root.pending) {
          assert.ok(++turns < 50, 'Maximum update depth exceeded');
          afterPaint(root); // what the last picture still owes comes before the next one is made
          root.pending = false;
          if (root.top !== null) render(root.top, root.next);
          commit(root);
        }
        for (const look of root.painted) look();
        afterPaint(root);
      }
    } finally {
      root.settling = false;
    }
  }

  function schedule(fiber) {
    const { root } = fiber;
    fiber.dirty = true;
    root.pending = true;
    if (acting === 0 && !root.settling) queueMicrotask(() => settle(root));
  }

  /** Runs something that changes state, and sees to it that everything has come of it before going on. */
  function act(run) {
    acting += 1;
    try {
      return run();
    } finally {
      acting -= 1;
      if (acting === 0) for (const root of [...roots]) settle(root);
    }
  }

  /* --- events */

  function listen(root) {
    for (const [type, name] of Object.entries(HANDLERS)) {
      const alone = type === 'pointerenter' || type === 'pointerleave';
      root.container.addEventListener(type, (native) => act(() => {
        const event = {
          ...native, type, nativeEvent: native, target: native.target, defaultPrevented: native.defaultPrevented,
          preventDefault() { native.preventDefault(); event.defaultPrevented = true; },
          stopPropagation() { native.stopPropagation(); event.halted = true; },
        };
        for (let node = native.target; node instanceof PageNode && node !== root.container && !event.halted; node = node.parentNode) {
          const props = root.fiberOf.get(node)?.element.props;
          // a field that says what it said before has not changed, and a dead button is not pressed
          const still = (name === 'onChange' && node.value === String(props?.value)) || (name === 'onClick' && node.disabled);
          if (!still) {
            event.currentTarget = node;
            props?.[name]?.(event);
          }
          if (alone) break;
        }
      }), alone);
    }
    // what stands in a controlled field is what its owner says
    root.container.addEventListener('input', ({ target }) => {
      const { value } = root.fiberOf.get(target)?.element.props ?? {};
      if (value !== undefined && target.value !== String(value)) target.value = value;
    });
  }

  /** Renders what `describe` gives into a container; `update()` renders it again. */
  function mount(container, describe) {
    const root = {
      container, doc: container.ownerDocument, fiberOf: new WeakMap(), top: null, next: null,
      leaving: [], passive: [], passiveNext: [], painted: [], pending: false, settling: false,
    };
    listen(root);
    roots.add(root);
    const update = () => act(() => {
      root.next = jsx(FRAGMENT, { children: describe() });
      root.top ??= create(root.next, root);
      root.pending = true;
    });
    const app = {
      update,
      /** Called with every picture, before any useEffect has had its turn. */
      onPaint: (look) => void root.painted.push(look),
      unmount() {
        if (root.top === null) return;
        root.painted.length = 0; // there is no picture of a page that is gone
        try {
          act(() => {
            root.leaving.push(root.top);
            root.top = null;
            root.pending = true;
          });
        } finally {
          roots.delete(root);
        }
      },
    };
    return app;
  }

  return { ...hooks, jsx, jsxs: jsx, act, mount };
}

/* --- The parts, put together for that page --- */

const PORTAL = Symbol('portal');
const headless = { ...createReact(), createContext: value => ({ value }), useContext: context => context.value, createPortal: (children, host) => jsx(PORTAL, { children, host }) };
const { act } = headless;
const HEADLESS = Symbol.for('living-glass.headless-react');
globalThis[HEADLESS] = headless;
const { build } = await import('esbuild');
const bundle = await build({
  stdin: { resolveDir: fileURLToPath(LG), contents: [...LG_FILES, 'views/settings/Phone.tsx', 'views/dialogue/voice.ts'].map((name) => `export * from './${name}';`).join('\n') },
  bundle: true, write: false, format: 'esm', jsx: 'automatic', logLevel: 'silent',
  plugins: [{
    name: 'headless-react',
    setup(api) {
      api.onResolve({ filter: /^react(-dom|\/jsx-runtime)?$/ }, () => ({ path: 'react', namespace: 'headless' }));
      api.onLoad({ filter: /.*/, namespace: 'headless' }, () => ({
        contents: `export const { ${Object.keys(headless).join(', ')} } = globalThis[Symbol.for('${HEADLESS.description}')];`,
      }));
    },
  }],
});
const ui = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
delete globalThis[HEADLESS];

const realSetImmediate = setImmediate;
/** Lets every promise that is ready have its say. */
const calm = async () => {
  for (let i = 0; i < 4; i++) await new Promise((go) => realSetImmediate(go));
};

/**
 * A page of a host with a field of its own, and a pane in it. `content(kinRef, page)` gives what stands in the pane; page.update() renders it again.
 * layout: the place in the window of anything but the pane, by element. frames: springs move, one page.frame() at a time.
 */
function openPage(t, content, { pane = { left: 130, top: 70, width: 700, height: 480 }, layout = () => null, animated = false, frames = false, timers = false } = {}) {
  const doc = new PageDocument(animated);
  const kinRef = { current: null };
  const observers = [];
  let queue = [];
  let clock = 0;
  const lent = {
    document: doc,
    CSSTransition: class {},
    ...(timers ? { performance: { now: () => clock } } : {}),
    matchMedia: query => ({ matches: !animated && !frames && query.includes('reduced-motion') }),
    HTMLTextAreaElement: class { static [Symbol.hasInstance](el) { return el?.localName === 'textarea'; } },
    HTMLInputElement: class { static [Symbol.hasInstance](el) { return el?.localName === 'input'; } },
    Node: PageNode,
    Element: PageElement,
    HTMLElement: PageElement,
    getComputedStyle: (el) => ({ borderTopLeftRadius: '0px', getPropertyValue: (name) => el.style.getPropertyValue(name) }),
    ResizeObserver: class {
      constructor(tell) { this.tell = tell; this.on = null; observers.push(this); }
      observe(el) { (this.on ??= new Set()).add(el); }
      disconnect() { this.on = null; }
    },
    ...(frames ? { requestAnimationFrame: (run) => queue.push(run) } : {}),
  };
  const before = Object.keys(lent).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(lent)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  if (timers) t.mock.timers.enable({ apis: ['setTimeout'] });

  doc.measure = (el) => (el.hasAttribute('data-shell') ? page.pane : layout(el));
  const hostField = doc.createElement('input');
  const container = doc.createElement('div');
  doc.body.append(hostField, container);
  const quiet = { document: doc.listenerCount, window: doc.defaultView.listenerCount };
  const app = headless.mount(container, () => jsx('div', { ref: kinRef, className: 'kin', 'data-shell': 'living-glass', children: content(kinRef, page) }));

  const send = (el, type, init) => {
    const event = new PageEvent(type, init);
    act(() => el.dispatchEvent(event));
    return event;
  };
  const page = {
    doc, kinRef, hostField, pane, app, observers,
    get kin() { return kinRef.current; },
    get focused() { return doc.activeElement; },
    /** More about this page, for the tests of one part. Getters stay getters. */
    with(more) { return Object.defineProperties(page, Object.getOwnPropertyDescriptors(more)); },
    /** The very element, or null for the body. */
    focusIs: (el, what = 'the focus') => assert.ok(doc.activeElement === (el ?? doc.body), `${what}: it is on ${doc.activeElement}, not on ${el ?? doc.body}`),
    find: (selector) => container.querySelector(selector),
    all: (selector) => container.querySelectorAll(selector),
    update: app.update,
    unmount: app.unmount,
    send,
    /** A key goes to whoever has the focus. */
    key: (key, init) => send(doc.activeElement, 'keydown', { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, ...init }),
    /** A press goes through whatever is out of reach: false, and nothing happens. */
    click(el) {
      if (el.outOfReach) return false;
      const at = { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0 };
      const down = send(el, 'pointerdown', at);
      if (!down.defaultPrevented) act(() => {
        for (let up = el; up !== null; up = up.parentElement) {
          up.focus();
          if (doc.activeElement === up) break;
        }
      });
      send(el, 'pointerup', at);
      send(el, 'click', at);
      return true;
    },
    type(field, text) {
      if (field.outOfReach) return false;
      field.value = text;
      send(field, 'input');
      return true;
    },
    resize(width, height) {
      page.pane = { ...page.pane, width, height };
      act(() => { for (const observer of observers) if (observer.on?.has(page.kin)) observer.tell([{ target: page.kin }]); });
    },
    get waiting() { return queue.length; },
    frame(ms = 16) {
      clock = Math.max(clock, performance.now()) + ms;
      const due = queue;
      queue = [];
      act(() => { for (const run of due) run(clock); });
    },
    rest() {
      for (let i = 0; i < 600 && queue.length > 0; i++) page.frame();
      assert.equal(queue.length, 0, 'it comes to rest');
    },
    /** Nobody listens to the page of the host any more. */
    isQuiet: () => assert.deepEqual({ document: doc.listenerCount, window: doc.defaultView.listenerCount }, quiet),
  };
  t.after(() => {
    try {
      app.unmount();
      page.rest();
    } finally {
      for (const each of [ui.navStore, ui.ambientStore, ui.draftStore, ui.toastStore, ui.menuStore]) each.reset();
      for (const [name, was] of before) {
        if (was) Object.defineProperty(globalThis, name, was);
        else delete globalThis[name];
      }
    }
  });
  app.update();
  return page;
}

/* A stand-in that is wrong makes every test on it worthless, so it is tested first. */
describe('the page and the React these tests stand on', () => {
  const div = (props, key) => jsx('div', props, key);
  const stage = (t, describe) => {
    const doc = new PageDocument();
    const app = headless.mount(doc.body, describe);
    t.after(() => app.unmount());
    app.update();
    return { doc, app, body: doc.body };
  };

  test('refs and effects come and go in the order of React', (t) => {
    const log = [];
    let n = 0;
    let shown = true;
    const Part = ({ name, outer, children }) => {
      const own = headless.useRef(null);
      headless.useLayoutEffect(() => {
        log.push(`layout ${name}${own.current ? ' own' : ''}${outer?.current ? ' outer' : ''}`);
        return () => log.push(`undo layout ${name}${own.current?.isConnected ? ' in page' : ''}`);
      }, [n]);
      headless.useEffect(() => {
        log.push(`effect ${name}${outer?.current ? ' outer' : ''}`);
        return () => log.push(`undo effect ${name}`);
      }, [n]);
      log.push(`render ${name}`);
      return div({ ref: own, children });
    };
    const outer = { current: null };
    const { app } = stage(t, () => shown && div({ ref: outer, children: jsx(Part, { name: 'a', outer, children: jsx(Part, { name: 'b', outer }) }) }));
    app.onPaint(() => log.push('paint'));
    const take = () => log.splice(0);
    assert.deepEqual(take(), ['render a', 'render b', 'layout b own', 'layout a own', 'effect b outer', 'effect a outer'], 'the ref of the parent comes after the layout effects of its children');
    app.update();
    assert.deepEqual(take(), ['render a', 'render b', 'paint'], 'the same dependencies: nothing to do');
    n = 1;
    app.update();
    assert.deepEqual(take(), ['render a', 'render b', 'undo layout b in page', 'undo layout a in page', 'layout b own outer', 'layout a own outer', 'paint',
      'undo effect b', 'undo effect a', 'effect b outer', 'effect a outer']);
    shown = false;
    app.update();
    assert.deepEqual(take(), ['undo layout a in page', 'undo layout b in page', 'paint', 'undo effect a', 'undo effect b'], 'from the top down, while everything still stands in the page');
    assert.equal(outer.current, null);
  });

  test('state is batched, renders before the picture, and goes with its key', (t) => {
    let renders = 0;
    const setters = {};
    const Count = ({ id }) => {
      const [value, set] = headless.useState(0);
      const [double, setDouble] = headless.useState(0);
      setters[id] = set;
      if (double !== value * 2) setDouble(value * 2); // while rendering
      headless.useLayoutEffect(() => {
        if (value === 5) set(6);
      }, [value]);
      renders += 1;
      return div({ id, children: `${value}/${double}` });
    };
    let ids = ['a', 'b', 'c'];
    const { app, body } = stage(t, () => ids.map((id) => jsx(Count, { id }, id)));
    const text = () => body.children.map((el) => `${el.id} ${el.textContent}`);
    const pictures = [];
    app.onPaint(() => pictures.push(text().join()));
    renders = 0;
    act(() => {
      setters.b((v) => v + 1);
      setters.b((v) => v + 1);
      setters.b(0);
      setters.b((v) => v + 3);
    });
    assert.deepEqual(text(), ['a 0/0', 'b 3/6', 'c 0/0']);
    assert.equal(renders, 2, 'only b, and once more for the state it set while rendering');
    act(() => setters.b(3));
    assert.equal(renders, 2, 'the same state is no change');
    act(() => setters.a(5));
    assert.deepEqual(pictures, ['a 0/0,b 3/6,c 0/0', 'a 6/12,b 3/6,c 0/0'], 'nobody ever sees the five');

    const [a, b, c] = body.children;
    ids = ['c', 'x', 'a', 'b'];
    app.update();
    assert.deepEqual(text(), ['c 0/0', 'x 0/0', 'a 6/12', 'b 3/6']);
    assert.deepEqual([body.children[0], body.children[2], body.children[3]], [c, a, b], 'they are the same nodes in other places');
    ids = ['b'];
    app.update();
    assert.deepEqual(text(), ['b 3/6']);
    assert.equal(a.isConnected, false);
    act(() => setters.a(9));
    assert.deepEqual(text(), ['b 3/6'], 'what is gone cannot be changed');
  });

  test('outside of an event a change is seen in the next microtask', async (t) => {
    let set;
    const Word = () => {
      const [word, setWord] = headless.useState('old');
      set = setWord;
      return word;
    };
    const { body } = stage(t, () => jsx(Word, {}));
    set('new');
    assert.equal(body.textContent, 'old');
    await null;
    assert.equal(body.textContent, 'new');
  });

  test('a store is read without tearing, and a careless reader is refused', (t) => {
    const point = ui.createStore({ x: 1, y: 1 });
    let renders = 0;
    const Reader = () => {
      renders += 1;
      return String(headless.useSyncExternalStore(point.subscribe, () => point.getSnapshot().x));
    };
    const { app, body } = stage(t, () => jsx(Reader, {}));
    act(() => point.setState({ y: 2 }));
    assert.equal(renders, 1);
    act(() => point.setState({ x: 2 }));
    assert.deepEqual([renders, body.textContent], [2, '2']);
    app.unmount();
    act(() => point.setState({ x: 3 }));
    assert.equal(renders, 2);
    const Careless = () => headless.useSyncExternalStore(point.subscribe, () => ({}));
    assert.throws(() => stage(t, () => jsx(Careless, {})), /should be cached/);
  });

  test('hooks keep their order, or it says so', (t) => {
    let odd = false;
    const Odd = () => {
      if (odd) headless.useRef(0);
      headless.useState(0);
      return null;
    };
    const { app } = stage(t, () => jsx(Odd, {}));
    odd = true;
    assert.throws(() => app.update(), /another order/);
    odd = false;
  });

  test('events run down and up again, and stop where they are stopped', () => {
    const doc = new PageDocument();
    const [outer, inner] = [doc.createElement('div'), doc.createElement('button')];
    outer.append(inner);
    doc.body.append(outer);
    const log = [];
    const hear = (name, node, capture) => node.addEventListener('click', () => log.push(name), capture);
    hear('window', doc.defaultView, false);
    hear('document, going down', doc, true);
    hear('outer', outer, false);
    hear('outer, going down', outer, { capture: true });
    hear('inner', inner, false);
    inner.addEventListener('click', () => log.push('once'), { once: true });
    inner.dispatchEvent(new PageEvent('click'));
    assert.deepEqual(log.splice(0), ['document, going down', 'outer, going down', 'inner', 'once', 'outer', 'window']);
    outer.addEventListener('click', (event) => { event.stopPropagation(); event.preventDefault(); }, true);
    assert.equal(inner.dispatchEvent(new PageEvent('click')), false);
    assert.deepEqual(log.splice(0), ['document, going down', 'outer, going down']);
    inner.dispatchEvent(new PageEvent('focusin', { bubbles: false }));
    assert.deepEqual(log, []);
  });

  test('the focus goes only where it can go, and is lost with its place', () => {
    const doc = new PageDocument();
    const [box, button, field, plain] = ['div', 'button', 'input', 'span'].map((name) => doc.createElement(name));
    box.append(button, field, plain);
    button.focus();
    assert.equal(doc.activeElement, doc.body, 'not in the page yet');
    doc.body.append(box);
    plain.focus();
    assert.equal(doc.activeElement, doc.body, 'a span takes no focus');
    plain.setAttribute('tabindex', '-1');
    plain.focus();
    assert.equal(doc.activeElement, plain);
    field.disabled = true;
    field.focus();
    assert.equal(doc.activeElement, plain, 'a disabled field takes no focus');
    button.focus();
    box.inert = true;
    assert.equal(doc.activeElement, doc.body, 'inert: lost');
    assert.equal(button.outOfReach, true);
    button.focus();
    assert.equal(doc.activeElement, doc.body, 'inert: and not to be had');
    box.inert = false;
    button.focus();
    assert.equal(doc.activeElement, button);
    box.remove();
    assert.equal(doc.activeElement, doc.body, 'gone with the box');
  });

  test('a button inside a dialog keeps focus when a preceding message appears', (t) => {
    let show = false;
    const page = openPage(t, () => div({ tabIndex: -1, children: [show && 'Ready', jsx('button', { children: 'OK' })] }));
    const button = page.find('button');
    page.click(button);
    page.focusIs(button);
    show = true;
    page.update();
    assert.equal(page.find('button'), button);
    page.focusIs(button);
  });

  test('selectors find what a browser would find', () => {
    const doc = new PageDocument();
    const make = (name, attributes, ...children) => {
      const el = doc.createElement(name);
      for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, value);
      el.append(...children);
      return el;
    };
    const deep = make('i', { class: 'menu glass', 'data-gone': '' });
    const root = make('div', { class: 'kin' }, make('div', { class: 'menu glass', id: 'open' }), make('section', { class: 'sheet' }, deep, make('button', { disabled: '' }), make('button', { id: 'live' }), 'words'));
    doc.body.append(root);
    const ids = (selector) => root.querySelectorAll(selector).map((el) => el.id || el.localName);
    assert.deepEqual(ids('.menu'), ['open', 'i']);
    assert.deepEqual(ids(':scope > .menu:not([data-gone])'), ['open']);
    assert.deepEqual(ids(':scope > .sheet, #open'), ['open', 'section']);
    assert.deepEqual(ids('.kin .sheet > button:not(:disabled)'), ['live']);
    assert.deepEqual(ids('button'), ['button', 'live']);
    assert.deepEqual(ids('[class="sheet"]'), ['section']);
    assert.equal(deep.closest('.sheet, .kin').localName, 'section');
    assert.equal(deep.closest('p'), null);
    assert.equal(root.textContent, 'words');
    assert.throws(() => root.querySelector(':has(a)'), /nobody taught/);
  });

  test('properties become attributes the way React writes them', (t) => {
    let props = { className: 'a', 'aria-hidden': true, 'aria-expanded': false, 'data-x': '', 'data-y': undefined, tabIndex: -1, disabled: true, hidden: false, spellCheck: false, style: { width: '3px', '--fill': '4%' } };
    const { app, body } = stage(t, () => jsx('button', props));
    const [el] = body.children;
    const read = () => Object.fromEntries(el.attributeNames.map((name) => [name, el.getAttribute(name)]));
    assert.deepEqual(read(), { class: 'a', 'aria-hidden': 'true', 'aria-expanded': 'false', 'data-x': '', tabindex: '-1', disabled: '', spellcheck: 'false' });
    assert.deepEqual([el.style.width, el.style.getPropertyValue('--fill'), el.style.height], ['3px', '4%', '']);
    props = { 'aria-expanded': true, 'data-y': 1 };
    app.update();
    assert.deepEqual(read(), { 'aria-expanded': 'true', 'data-y': '1' });
    assert.equal(el.style.width, '');
  });
});

/* ==========================================================================
   6. The parts, mounted
   ========================================================================== */

const named = (page, selector) => page.all(selector).map((el) => el.textContent);
const button = (page, words) => page.all('button').find((el) => el.textContent === words);

describe('CommandFinder', () => {
  const setup = (t, options) => {
    const picked = [];
    const item = (id, label, more) => ({ id, label, run: () => picked.push([id, ui.navStore.getSnapshot().finderOpen]), ...more });
    const items = [
      item('presence', 'Presence', { group: 'Pages', keywords: 'home' }),
      item('almanac', 'Almanac', { group: 'Pages', hint: 'Days and nights', end: '2' }),
      item('sound', 'Sound', { group: 'Settings', icon: 'moon' }),
      item('page', 'Page size', { group: 'Settings' }),
    ];
    let present = true;
    const page = openPage(t, (kinRef) => [jsx('button', { id: 'opener', children: 'Find' }), present && jsx(ui.CommandFinder, { kinRef, items })], options);
    const open = () => act(() => ui.setFinderOpen(true));
    return page.with({
      picked, open,
      finder: page.find('.finder'), field: page.find('.finder input'), opener: page.find('#opener'),
      takeAway() { present = false; page.update(); },
      isOpen: () => ui.navStore.getSnapshot().finderOpen,
      lit: () => named(page, '[data-lit]').join(),
    });
  };

  test('closed it is inert: no press, no key and no focus reaches it', (t) => {
    const page = setup(t);
    assert.equal(page.finder.inert, true);
    assert.equal(page.finder.hasAttribute('data-on'), false);
    assert.equal(page.field.getAttribute('aria-expanded'), 'false');
    page.opener.focus();
    page.field.focus();
    page.focusIs(page.opener, 'its field does not take the focus');
    assert.equal(page.click(page.find('.menu-item')), false);
    assert.equal(page.type(page.field, 'x'), false);
    page.key('Enter');
    assert.deepEqual(page.picked, []);
  });

  test('open it is not inert, has the focus, and gives it back', (t) => {
    const page = setup(t);
    page.opener.focus();
    page.open();
    assert.equal(page.finder.inert, false);
    assert.equal(page.finder.getAttribute('data-on'), '');
    page.focusIs(page.field);
    assert.equal(page.field.selected, '', 'words left over would be selected');
    assert.equal(page.field.getAttribute('aria-expanded'), 'true');
    page.key('Escape');
    assert.equal(page.isOpen(), false);
    assert.equal(page.finder.inert, true);
    page.focusIs(page.opener);

    // a press beside it does the same
    page.open();
    assert.equal(page.click(page.find('.finder-scrim')), true);
    assert.equal(page.finder.inert, true);
    assert.equal(page.isOpen(), false);

    // but whoever has the focus elsewhere by then keeps it, and nobody who is gone is asked
    page.opener.focus();
    page.open();
    page.hostField.focus();
    act(() => ui.setFinderOpen(false));
    page.focusIs(page.hostField);
    page.opener.focus();
    page.open();
    page.opener.focus = () => assert.fail('it is not in the page any more');
    page.opener.remove();
    page.key('Escape');
    page.focusIs(null);
    page.kin.append(page.opener); // React wants to take it away itself
  });

  test('taken away while it is open it gives the focus back and stops listening', (t) => {
    const page = setup(t);
    page.opener.focus();
    page.open();
    page.focusIs(page.field);
    page.takeAway();
    assert.equal(page.find('.finder'), null);
    page.focusIs(page.opener);
    page.isQuiet();
    page.key('k', { metaKey: true });
    assert.equal(page.isOpen(), true, 'the store is as it was; nobody closed it');
  });

  test('it finds by every word, says which one is meant, and runs it once it is closed', (t) => {
    const page = setup(t);
    page.open();
    assert.deepEqual(named(page, '.menu-item'), ['Presence', 'AlmanacDays and nights2', 'Sound', 'Page size']);
    assert.deepEqual(named(page, '.menu-group'), ['Pages', 'Settings']);
    const meant = () => {
      const lit = page.find('[data-lit]');
      assert.equal(page.field.getAttribute('aria-activedescendant'), lit?.id ?? null);
      assert.deepEqual(page.all('[aria-selected="true"]'), lit ? [lit] : []);
      return page.lit();
    };
    assert.equal(meant(), 'Presence');
    page.key('ArrowUp');
    assert.equal(meant(), 'Page size', 'round the upper end');
    page.key('ArrowDown');
    page.key('ArrowDown');
    assert.equal(meant(), 'AlmanacDays and nights2');
    page.send(page.all('.menu-item')[2], 'pointermove');
    assert.equal(meant(), 'Sound', 'what lies under the pointer');

    page.type(page.field, 'pag');
    assert.deepEqual(named(page, '.menu-item'), ['Presence', 'AlmanacDays and nights2', 'Page size'], 'the name of a group counts');
    assert.equal(meant(), 'Presence', 'a new question begins at the top');
    page.type(page.field, 'NIGHTS  pages');
    assert.deepEqual(named(page, '.menu-item'), ['AlmanacDays and nights2']);
    const enter = page.key('Enter');
    assert.equal(enter.defaultPrevented, true);
    assert.deepEqual(page.picked, [['almanac', false]], 'it is closed before it runs');

    page.open();
    assert.equal(page.field.value, '', 'the old question is forgotten');
    assert.equal(page.all('.menu-item').length, 4);
    page.type(page.field, 'nowhere');
    assert.equal(page.find('.menu-none').textContent, '未找到匹配项');
    assert.equal(meant(), '');
    page.key('Enter');
    page.key('ArrowDown');
    assert.deepEqual([page.picked.length, page.isOpen()], [1, true]);
    page.type(page.field, 'home');
    page.click(page.find('.menu-item'));
    assert.deepEqual(page.picked[1], ['presence', false]);
    assert.equal(page.key('Tab').defaultPrevented, false, 'closed, Tab belongs to the page');
    page.open();
    assert.equal(page.key('Tab').defaultPrevented, true, 'open, there is nowhere else to go');
    assert.equal(page.key('Enter', { isComposing: true }).defaultPrevented, false, 'Enter still belongs to the input method');
    assert.equal(page.isOpen(), true);
  });

  test('Cmd or Ctrl+K opens and closes it, for this pane and for nobody else', (t) => {
    const page = setup(t);
    page.opener.focus();
    for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
      assert.equal(page.key('k', init).defaultPrevented, true);
      assert.equal(page.isOpen(), true);
      page.focusIs(page.field);
      page.key('K', init);
      assert.equal(page.isOpen(), false);
      page.focusIs(page.opener);
    }
    for (const init of [{}, { metaKey: true, altKey: true }, { metaKey: true, shiftKey: true }, { metaKey: true, isComposing: true }]) {
      assert.equal(page.key('k', init).defaultPrevented, false);
      assert.equal(page.isOpen(), false);
    }
    assert.equal(page.key('k', { metaKey: true, repeat: true }).defaultPrevented, true, 'a key that is held down is taken');
    assert.equal(page.isOpen(), false, 'but does not flicker');
    page.hostField.focus();
    assert.equal(page.key('k', { metaKey: true }).defaultPrevented, false, 'a field of the host keeps its own shortcut');
    assert.equal(page.isOpen(), false);
    page.unmount();
    page.isQuiet();
  });

  test('what begins with the words comes first in its group, the groups stay in order', () => {
    const items = [['1', 'The sun', 'Sky'], ['2', 'Sounds', 'Room'], ['3', 'Sun', 'Sky'], ['4', 'Rain']].map(([id, label, group]) => ({ id, label, group }));
    const found = (query) => ui.filterFinderItems(items, query).map(({ group, items: own }) => [group, own.map((i) => i.id).join('')]);
    assert.deepEqual(found(''), [['Sky', '13'], ['Room', '2'], ['', '4']]);
    assert.deepEqual(found(' SUN '), [['Sky', '31']]);
    assert.deepEqual(found('s'), [['Sky', '31'], ['Room', '2']]);
    assert.deepEqual(found('sun sky'), [['Sky', '13']]);
    assert.deepEqual(found('sun room'), []);
  });
});

describe('GlassPopover', () => {
  const setup = (t, props = {}, options = {}) => {
    const state = { open: false, closes: 0, ...props };
    const anchorRef = { current: null };
    const page = openPage(t, (kinRef) => [
      jsx('button', { id: 'anchor', ref: anchorRef, children: 'Why?' }), jsx('button', { id: 'other', children: 'Other' }),
      jsx(ui.CommandFinder, { kinRef, items: [] }),
      jsx(ui.GlassPopover, { kinRef, label: 'A note', anchorRef, onClose: () => { state.closes += 1; state.open = false; page.update(); }, ...state }),
    ], { layout: (el) => (el.matches('.pop') ? { width: 220, height: 120 } : el.id === 'anchor' ? { left: 230, top: 170, width: 80, height: 30 } : null), timers: true, ...options });
    return page.with({ state, anchor: page.find('#anchor'), open() { state.open = true; page.update(); t.mock.timers.tick(1); }, get pop() { return page.find('.pop:not([aria-hidden])'); } });
  };

  test('popover translates pane coordinates into its positioned wrapper and restores focus', (t) => {
    const wrapper = { getBoundingClientRect: () => ({ left: 180, top: 90 }), scrollLeft: 4, scrollTop: 12, clientLeft: 0, clientTop: 0 };
    const page = setup(t, { anchor: { x: 828, y: 545 } });
    page.doc.offsetParentOf = (el) => (el.matches('.pop') ? wrapper : null);
    page.anchor.focus();
    page.open();
    page.focusIs(page.pop);
    // in the pane it would stand 468 px from the left and 347 from the top: 12 px from the right edge, above the point
    assert.deepEqual([page.pop.style.maxWidth, page.pop.style.left, page.pop.style.top], ['676px', '422px', '339px']);
    assert.equal(page.pop.getAttribute('data-side'), 'above');
    Object.assign(wrapper, { clientLeft: 3, clientTop: 5 });
    page.update();
    assert.deepEqual([page.pop.style.left, page.pop.style.top], ['419px', '334px'], 'the border of the wrapper counts, and it is placed after every render');
    page.state.open = false;
    page.update();
    page.focusIs(page.anchor);
    page.hostField.focus();
    page.open();
    page.focusIs(page.pop);
    page.unmount();
    page.focusIs(page.hostField, 'taken away with the whole pane it gives the focus back as well');
  });

  test('it hangs under its anchor, follows the pane, and Escape gives the focus back', (t) => {
    const page = setup(t, { width: 260, className: 'small', children: 'Because' });
    page.anchor.focus();
    page.open();
    // the anchor begins 100 px from the left and 100 from the top of the pane and is 30 high; 8 px lie between
    assert.deepEqual([page.pop.style.left, page.pop.style.top, page.pop.style.width], ['100px', '138px', '260px']);
    assert.equal(page.pop.getAttribute('data-side'), 'below');
    assert.deepEqual([page.pop.className, page.pop.textContent, page.pop.getAttribute('aria-label')], ['pop glass small', 'Because', 'A note']);
    page.resize(700, 240);
    assert.equal(page.pop.getAttribute('data-side'), 'below');
    page.resize(700, 210);
    assert.ok(Number.parseFloat(page.pop.style.top) + Number.parseFloat(page.pop.style.maxHeight) <= 210 - 12, 'in a lower pane it is lower');
    page.focusIs(page.pop);
    const key = page.key('Escape');
    assert.equal(key.defaultPrevented, true);
    assert.equal(page.pop, null);
    assert.equal(page.state.closes, 1);
    page.focusIs(page.anchor);
    page.key('Escape');
    assert.equal(page.state.closes, 1);
    assert.ok(page.observers.every((observer) => observer.on === null));
    page.unmount();
    page.isQuiet();
  });

  test('a press elsewhere closes it; a press in it, on its anchor or on what lies above it does not', (t) => {
    const page = setup(t, { children: [jsx('p', { id: 'words', children: 'Because' }, 'p'), jsx('input', { id: 'name' }, 'i')] });
    page.state.open = true;
    page.update();
    assert.equal(page.focused.id, 'name', 'the first thing in it that takes the focus');
    page.send(page.find('#other'), 'pointerdown');
    assert.equal(page.state.closes, 0, 'the press that opened it is still on its way up');
    t.mock.timers.tick(1);
    for (const id of ['#words', '#anchor']) page.send(page.find(id), 'pointerdown');
    const menu = page.doc.createElement('div');
    menu.setAttribute('class', 'menu');
    page.kin.append(menu);
    page.send(menu, 'pointerdown');
    assert.equal(page.state.closes, 0);
    // Escape is for the menu above it, for a finder that is open, or for the host
    page.key('Escape');
    assert.equal(page.state.closes, 0, 'a menu is open');
    menu.remove();
    act(() => ui.setFinderOpen(true));
    page.key('Escape');
    assert.equal(ui.navStore.getSnapshot().finderOpen, false);
    assert.equal(page.state.closes, 0, 'Escape closed only the finder');
    page.hostField.focus();
    page.key('Escape');
    assert.equal(page.state.closes, 0, 'the host has the keyboard');
    page.send(page.find('#other'), 'pointerdown');
    assert.equal(page.state.closes, 1);
    assert.equal(page.pop, null);
    page.focusIs(page.hostField, 'the focus was elsewhere and stays there');
  });

  test('something in it can ask for the focus', (t) => {
    const page = setup(t, { children: [jsx('button', { id: 'first', children: 'No' }, 'a'), jsx('button', { id: 'wanted', 'data-autofocus': '', children: 'Yes' }, 'b')] });
    page.open();
    assert.equal(page.focused.id, 'wanted');
  });
});

describe('GlassSheet', () => {
  const setup = (t, props = {}, options = {}) => {
    const state = { detent: 'peek', posture: 'line', ...props };
    const asked = [];
    const progress = [];
    const page = openPage(t, (kinRef) => [jsx('div', { className: 'cockpit' }), jsx(ui.GlassSheet, {
      kinRef, label: 'Conversation',
      onDetentChange: (next) => { asked.push(next); state.detent = next; page.update(); },
      onProgress: (now) => progress.push(now),
      children: [jsx('header', { className: 'sheet-head' }, 'h'), jsx('button', { id: 'reply', children: 'Reply' }, 'r')],
      footer: jsx('div', { className: 'composer', children: jsx('textarea', { id: 'words' }) }),
      bead: jsx('button', { className: 'bead', children: 'Her' }),
      ...state,
    })], options);
    return page.with({
      state, asked, progress,
      sheet: page.find('.sheet'), plane: page.find('.sheet-plane'), foot: page.find('.composer'), grip: page.find('.sheet-grip'),
      go(next) { Object.assign(state, next); page.update(); },
      height: () => Number.parseFloat(page.find('.sheet').style.height),
      kinVar: (name) => page.find('.cockpit').style.getPropertyValue(name),
    });
  };
  const PHONE = { left: 0, top: 0, width: 390, height: 800 };

  test('at peek the words are inert, higher up they are not; the field stays in reach unless there is only the bead', (t) => {
    const page = setup(t);
    const { plane, foot } = page;
    const reach = () => {
      const [reply, words] = [page.find('#reply'), page.find('#words')];
      return [reply, words].map((el) => {
        page.hostField.focus();
        el.focus();
        return page.focused === el;
      });
    };
    for (const [posture, detent, planeInert, footInert] of [
      ['line', 'peek', true, false], ['line', 'half', false, false], ['line', 'full', false, false], ['line', 'peek', true, false],
      ['bead', 'peek', true, true], ['bead', 'half', false, false], ['bead', 'peek', true, true], ['bead', 'full', false, false], ['line', 'full', false, false],
    ]) {
      page.go({ posture, detent });
      const what = `${posture} at ${detent}`;
      assert.equal(plane.inert, planeInert, `${what}: the words`);
      assert.equal(foot.inert, footInert, `${what}: the field`);
      assert.deepEqual(reach(), [!planeInert, !footInert], `${what}: what takes the focus`);
      assert.equal(!page.find('.sheet-bead').inert, posture === 'bead' && detent === 'peek', `${what}: her bead`);
      assert.equal(page.find('.sheet-plane'), plane, 'nothing is ever unmounted');
      assert.equal(page.kin.hasAttribute('data-sheet-open'), detent !== 'peek', what);
      assert.equal(page.sheet.getAttribute('data-detent'), detent);
    }
  });

  test('going down it hands the focus to the grip, or to her bead', (t) => {
    const page = setup(t, { detent: 'half' }, { frames: true });
    page.find('#reply').focus();
    page.go({ detent: 'peek' });
    page.focusIs(page.grip, 'the words are gone, the grip is there');

    page.go({ detent: 'half' });
    page.find('#words').focus();
    page.go({ detent: 'peek' });
    assert.equal(page.focused.id, 'words', 'the field stays in reach');

    page.go({ detent: 'half', posture: 'bead' });
    page.find('#words').focus();
    page.go({ detent: 'peek' });
    page.rest();
    page.focusIs(page.find('.bead'));
    assert.equal(page.foot.inert, true);

    page.go({ detent: 'full' });
    page.rest();
    page.focusIs(null, 'the bead has gone with the focus');
    page.hostField.focus();
    page.go({ detent: 'peek' });
    page.focusIs(page.hostField, 'it takes the focus from nobody else');
    page.unmount();
    page.focusIs(page.hostField);
  });

  test('bead hides the footer from focus and unmount releases all pane state', (t) => {
    const page = setup(t, { posture: 'bead' });
    assert.equal(page.foot.inert, true);
    assert.deepEqual(['--q', '--yield', '--past', '--out'].map(page.kinVar), ['0.0000', '0.0000', '0.0000', '0.0000']);
    page.go({ detent: 'full' });
    assert.equal(page.foot.inert, false);
    assert.ok(page.kin.hasAttribute('data-sheet-open'));
    assert.deepEqual(['--q', '--yield', '--past', '--out'].map(page.kinVar), ['1.0000', '1.0000', '1.0000', '0.0000'], 'in a wide pane it leaves an edge, so the dock need not go');
    page.find('#words').focus();
    const { kin } = page;
    page.unmount();
    page.focusIs(null);
    assert.equal(kin.hasAttribute('data-sheet-open'), false);
    for (const key of ['--q', '--yield', '--past', '--out']) assert.equal(kin.style.getPropertyValue(key), '', key);
    assert.ok(page.observers.every((observer) => observer.on === null));
    page.isQuiet();
  });

  test('sheet stops and flicks are measured inside the pane', (t) => {
    const page = setup(t, {}, { pane: PHONE, frames: true });
    const box = () => ['left', 'bottom', 'width', 'height'].map(name => parseFloat(page.sheet.style[name]));
    for (const [name, size] of Object.entries({ edge: 12, 'dock-w': 404, 'dock-h': 64, 'dock-y': 16, 'dock-gap': 10, 'field-w': 540 })) page.kin.style.setProperty('--' + name, size + 'px');
    page.resize(42, 300);
    const tiny = ui.berthsOf(page.kin).field;
    assert.ok(tiny.x >= 0 && tiny.x + tiny.width <= 42);
    page.resize(390, 800);
    assert.deepEqual(box(), [12, 90, 366, 60]);
    const go = detent => { page.go({ detent }); page.rest(); };
    go('half');
    assert.deepEqual(box(), [8, 90, 374, 400]);
    go('full');
    assert.deepEqual(box(), [-16, -16, 422, 832]);
    for (const [from, distance, want] of [
      ['peek', -113, 'peek'], ['peek', -114, 'half'], ['half', 113, 'half'], ['half', 114, 'peek'],
      ['half', -133, 'half'], ['half', -134, 'full'], ['peek', -730, 'full'], ['full', 730, 'peek'],
    ]) {
      go(from);
      const start = Math.sign(distance) * 10;
      drag(page, page.grip, [start, start + distance]);
      page.rest();
      assert.equal(page.state.detent, want, from + ' dragged ' + distance);
    }
    for (const [from, velocity, want] of [
      ['full', 650, 'half'], ['half', 650, 'peek'], ['peek', -650, 'half'], ['half', -650, 'full'],
      ['half', 379, 'half'], ['half', 381, 'peek'], ['half', -381, 'full'],
    ]) {
      go(from);
      const start = Math.sign(velocity) * 10;
      drag(page, page.grip, [start, velocity * .032], 'pointerup', 0);
      page.rest();
      assert.equal(page.state.detent, want, from + ' flicked ' + velocity);
    }
    go('peek');
    drag(page, page.grip, [-10, -180]);
    assert.deepEqual(page.progress.findLast(now => now.height === 230), { height: 230, open: .5, past: 0 });
    page.rest();
    page.resize(1440, 900);
    go('peek');
    assert.deepEqual(box(), [450, 90, 540, 60]);
    go('half');
    assert.deepEqual(box(), [320, 90, 800, 450]);
    go('full');
    assert.deepEqual(box(), [320, 90, 800, 790]);
    assert.deepEqual(ui.berthsOf(page.kin).bead, { x: 897, bottom: 18, width: 60 });
  });

  const drag = (page, from, moves, end = 'pointerup', wait = 100) => {
    let at = 1000;
    const send = (type, y) => page.send(from, type, { button: 0, pointerId: 7, pointerType: 'touch', clientX: 0, clientY: y, timeStamp: at });
    send('pointerdown', 0);
    for (const y of moves) {
      at += 16;
      send('pointermove', y);
    }
    const during = { height: page.height(), moving: page.kin.hasAttribute('data-moving'), dragging: page.sheet.hasAttribute('data-dragging'), held: page.sheet.hasPointerCapture(7) };
    at += wait;
    send(end, moves.at(-1));
    return during;
  };

  test('on a phone it follows the finger, snaps to the nearest height, and a long pull dismisses it', (t) => {
    const page = setup(t, { detent: 'half' }, { pane: PHONE, frames: true });
    assert.equal(page.height(), 400, 'it is there at once');

    assert.deepEqual(drag(page, page.grip, [20, 60, 100]), { height: 320, moving: true, dragging: true, held: true }, 'exactly under the finger');
    assert.deepEqual([page.kin.hasAttribute('data-moving'), page.sheet.hasAttribute('data-dragging')], [true, false]);
    assert.ok(page.height() < 400, 'let go, it is on its way');
    page.rest();
    assert.deepEqual([page.asked, page.height()], [[], 400], 'less than a third: back again');

    drag(page, page.grip, [20, 80, 115], 'pointercancel');
    page.rest();
    assert.deepEqual([page.asked, page.height()], [[], 400], 'a gesture that was taken away decides nothing');

    drag(page, page.grip, [20, 80, 150]);
    assert.deepEqual(page.asked, ['peek'], 'more than a third');
    assert.equal(page.plane.inert, true, 'dismissed, its words are out of reach');
    page.rest();
    assert.equal(page.height(), 60);
    assert.equal(page.kinVar('--q'), '0.0000');

    // a flick means the next height, wherever it lets go
    drag(page, page.find('.composer'), [-10, -30, -60], 'pointerup', 0);
    assert.deepEqual(page.asked, ['peek', 'half']);
    assert.equal(page.plane.inert, false);
    drag(page, page.find('.sheet-head'), [-10, -30, -60], 'pointerup', 0);
    assert.deepEqual(page.asked, ['peek', 'half'], 'caught on the way up and thrown again: the next height is still the half');
    page.rest();
    assert.equal(page.height(), 400);
    drag(page, page.find('.sheet-head'), [-10, -30, -60], 'pointerup', 0);
    assert.deepEqual(page.asked, ['peek', 'half', 'full']);
    page.rest();
    assert.equal(page.height(), 832);
    assert.equal(page.kinVar('--out'), '1.0000', 'on a phone it takes everything');
    assert.equal(drag(page, page.grip, [-20, -90]).height, Number((832 + ui.rubber(70, 150)).toFixed(1)), 'rubber at the edge');
    page.rest();
    assert.deepEqual(page.progress.at(-1), { height: 800, open: 1, past: 1 });

    // not every press is for the glass
    drag(page, page.find('#reply'), [50, 300]);
    page.find('#words').value = 'words';
    page.send(page.find('#words'), 'pointerdown', { button: 0, pointerId: 7, pointerType: 'mouse', clientX: 0, clientY: 0 });
    page.send(page.find('#words'), 'pointermove', { pointerId: 7, clientX: 0, clientY: 300 });
    assert.equal(page.kin.hasAttribute('data-moving'), false, 'with a mouse a pull in the field selects words');
    page.send(page.find('#words'), 'pointerup', { pointerId: 7, clientX: 0, clientY: 300 });
    assert.equal(page.asked.length, 3);
    assert.equal(page.waiting, 0);
  });

  test('taken away under the finger it lets go of everything', (t) => {
    const page = setup(t, { detent: 'half' }, { pane: PHONE, frames: true });
    page.send(page.grip, 'pointerdown', { button: 0, pointerId: 7, pointerType: 'touch', clientX: 0, clientY: 0 });
    page.send(page.grip, 'pointermove', { pointerId: 7, clientX: 0, clientY: 60 });
    assert.equal(page.kin.hasAttribute('data-moving'), true);
    const { kin } = page;
    page.unmount();
    assert.equal(kin.hasAttribute('data-moving'), false);
    assert.equal(page.sheet.hasPointerCapture(7), false);
    page.isQuiet();
  });

  test('the grip answers to keys, the sheet to Escape, and a new size is there at once', (t) => {
    const page = setup(t, {}, { frames: true });
    page.grip.focus();
    const steps = [['ArrowDown', 'peek'], ['ArrowUp', 'half'], ['ArrowRight', 'full'], ['ArrowUp', 'full'], ['ArrowLeft', 'half'], ['ArrowDown', 'peek'], ['End', 'full'], ['Home', 'peek'], ['Enter', 'half'], [' ', 'peek'], ['Enter', 'half']];
    for (const [key, want] of steps) {
      assert.equal(page.key(key).defaultPrevented, true, key);
      assert.equal(page.state.detent, want, key);
      const [now, words] = { peek: ['0', '收起'], half: ['1', '半屏'], full: ['2', '满屏'] }[want];
      assert.deepEqual([page.grip.getAttribute('aria-valuenow'), page.grip.getAttribute('aria-valuetext')], [now, words]);
    }
    assert.equal(page.key('a').defaultPrevented, false);
    page.find('#words').focus();
    assert.equal(page.key('Escape', { isComposing: true }).defaultPrevented, false);
    assert.equal(page.key('Escape').defaultPrevented, true);
    assert.equal(page.state.detent, 'peek');
    assert.equal(page.key('Escape').defaultPrevented, false, 'at peek Escape belongs to somebody else');
    page.rest();
    page.go({ detent: 'half' });
    page.rest();
    assert.equal(page.height(), 290);
    page.resize(700, 600);
    assert.equal(page.waiting, 0, 'no spring');
    assert.equal(page.height(), 300);
  });
});

describe('Unfold', () => {
  const PLACES = { '#card': { left: 150, top: 100, width: 120, height: 80 }, '#next': { left: 400, top: 100, width: 120, height: 80 }, '.unfold-shell': { left: 200, top: 90, width: 500, height: 400 } };
  const setup = (t, props = {}, options = {}) => {
    const state = { open: false, source: '#card', ...props };
    let present = true;
    let closed = 0;
    const page = openPage(t, (kinRef, now) => [
      jsx('main', { className: 'stage', children: [jsx('button', { id: 'card', children: 'Weather' }, 'c'), jsx('button', { id: 'next', children: 'Moon' }, 'n')] }),
      jsx('nav', { className: 'dock', children: jsx('button', { id: 'dock', children: 'Studio' }) }),
      jsx('section', { className: 'sheet' }),
      present && jsx(ui.Unfold, {
        kinRef, open: state.open, label: 'Weather', sourceEl: state.source && now.find(state.source), children: state.children,
        onClose: () => { state.open = false; now.update(); }, onClosed: () => { closed += 1; },
      }),
    ], { layout: (el) => Object.entries(PLACES).find(([selector]) => el.matches(selector))?.[1] ?? null, animated: true, frames: options.animated !== false, ...options });
    const [stage, dock, sheet] = ['.stage', '.dock', '.sheet'].map(page.find);
    return page.with({
      state, stage, dock, sheet,
      card: page.find('#card'), next: page.find('#next'),
      get overlay() { return page.find('.unfold'); },
      get shell() { return page.find('.unfold-shell'); },
      get closed() { return closed; },
      set(next) { Object.assign(state, next); page.update(); },
      takeAway() { present = false; page.update(); },
      running: () => page.doc.animations.filter((a) => a.state === 'running'),
    });
  };

  test('open: it is in reach, what lies behind is not, and the focus is in it', async (t) => {
    const p = setup(t);
    assert.equal(p.overlay, null, 'closed it is not in the page at all');
    p.sheet.inert = true; // its own business
    p.card.focus();
    p.set({ open: true });
    assert.equal(p.overlay.inert, false);
    assert.equal(p.overlay.hasAttribute('data-open'), true);
    assert.equal(p.overlay.getAttribute('data-form'), 'middle');
    assert.deepEqual([p.stage.inert, p.dock.inert, p.sheet.inert], [true, true, true]);
    p.focusIs(p.shell);
    assert.equal(p.click(p.find('#dock')), false);
    assert.equal(p.card.hasAttribute('data-lent'), true);
    const [opening] = p.running();
    assert.equal(opening.el, p.shell);
    assert.deepEqual(opening.frames, [{ opacity: 0 }, { opacity: 1 }]);
    assert.equal(opening.options.pseudoElement, '::after');
    p.frame();
    const box = () => ['left', 'top', 'width', 'height'].map(key => parseFloat(p.shell.style[key]));
    assert.ok(box()[2] > 120 && box()[2] < 652);
    p.rest();
    assert.deepEqual(box(), [24, 113, 652, 180]);
    opening.finish();

    // folding back: at once out of reach itself, and everything behind it is in reach again
    const { overlay, shell } = p;
    assert.equal(p.key('Escape').defaultPrevented, true);
    assert.equal(p.overlay, overlay, 'it is still seen');
    assert.equal(overlay.style.pointerEvents, 'none');
    assert.equal(shell.style.pointerEvents, 'auto');
    assert.equal(overlay.hasAttribute('data-open'), false);
    assert.deepEqual([p.stage.inert, p.dock.inert, p.sheet.inert], [false, false, true], 'what was inert before stays so');
    assert.equal(p.card.hasAttribute('data-lent'), true, 'the card is not back yet');
    assert.equal(p.closed, 0);
    p.rest();
    assert.deepEqual(box(), [20, 30, 120, 80]);
    assert.equal(p.card.dataset.lent, 'landing');
    const folding = p.running().at(-1);
    assert.deepEqual([folding.el, folding.options.fill, folding.frames[1].boxShadow], [shell, 'forwards', '0 0 0 0 transparent']);
    for (const animation of p.running()) animation.finish();
    await calm();
    assert.equal(p.overlay, null);
    assert.equal(p.closed, 1);
    assert.equal(p.card.hasAttribute('data-lent'), false);
    p.focusIs(p.card, 'the focus is where it was');
    p.key('Escape');
    assert.equal(p.closed, 1);
  });

  test('its own key, a press beside it, and a thing in it that asks for the focus', async (t) => {
    const p = setup(t, { children: jsx('input', { id: 'inside', 'data-autofocus': '' }) }, { animated: false });
    for (const way of [() => p.click(p.find('.unfold-close')), () => p.click(p.find('.unfold-scrim'))]) {
      p.next.focus();
      p.set({ open: true });
      assert.equal(p.focused.id, 'inside');
      assert.equal(way(), true);
      await calm();
      assert.equal(p.overlay, null);
      p.focusIs(p.next);
    }
    assert.equal(p.closed, 2);
    // Escape is for what lies on top of it
    p.set({ open: true });
    const note = p.doc.createElement('div');
    note.setAttribute('class', 'menu');
    p.kin.append(note);
    p.key('Escape');
    assert.equal(p.state.open, true);
    note.remove();
    p.hostField.focus();
    p.key('Escape');
    assert.equal(p.state.open, true, 'the host has the keyboard');
  });

  test('on a phone it is a sheet, and without a card it rises from below', (t) => {
    const p = setup(t, { source: null }, { pane: { left: 0, top: 0, width: 390, height: 800 } });
    p.set({ open: true });
    assert.equal(p.overlay.getAttribute('data-form'), 'sheet');
    assert.deepEqual(p.running()[0].frames[0], { opacity: 0 });
    p.frame();
    assert.ok(parseFloat(p.shell.style.top) > 572);
    p.rest();
    assert.equal(p.shell.style.top, '572px');
    assert.equal(p.shell.style.width, '374px');
    assert.equal(p.all('[data-lent]').length, 0);
  });

  test('taken away while it is open it leaves nothing behind', (t) => {
    const p = setup(t);
    p.card.focus();
    p.set({ open: true });
    p.takeAway();
    assert.equal(p.overlay, null);
    assert.deepEqual([p.stage.inert, p.dock.inert, p.sheet.inert], [false, false, false]);
    assert.equal(p.card.hasAttribute('data-lent'), false);
    p.focusIs(p.card);
    assert.deepEqual(p.running(), []);
    p.isQuiet();
    assert.equal(p.closed, 0);
  });

  test('a caught fold turns around, then releases its source before a different card opens', async (t) => {
    const p = setup(t);
    p.card.focus();
    p.set({ open: true });
    p.rest();
    const first = p.running()[0];
    p.set({ open: false });
    p.frame();
    assert.equal(p.overlay.style.pointerEvents, 'none');
    p.set({ open: true });
    assert.equal(p.overlay.style.pointerEvents, '');
    assert.deepEqual([p.stage.inert, p.dock.inert], [true, true]);
    p.focusIs(p.shell);
    assert.equal(first.state, 'cancelled');
    first.finish();
    p.rest();
    await calm();
    assert.equal(p.closed, 0);
    assert.ok(p.overlay.hasAttribute('data-open'));
    for (const [index, source] of [p.card, p.next].entries()) {
      if (index) p.set({ open: true, source: '#next' });
      p.rest();
      assert.equal(source.hasAttribute('data-lent'), true);
      p.set({ open: false });
      p.rest();
      for (const animation of p.running()) animation.finish();
      await calm();
      assert.deepEqual([p.closed, p.overlay, source.hasAttribute('data-lent')], [index + 1, null, false]);
    }
  });
});

describe('DraftTray', () => {
  const setup = (t, options) => {
    let present = true;
    const page = openPage(t, (kinRef) => [jsx('button', { id: 'elsewhere', children: 'Else' }), present && jsx(ui.DraftTray, { kinRef })], { timers: true, ...options });
    return page.with({
      tray: page.find('.tray'), fold: page.find('.fold'),
      get save() { return page.find('[data-solid]'); },
      get heading() { return page.find('.tray-text b').textContent; },
      stage: (key, before, after, more) => act(() => ui.stageDraft({ key, label: key.toUpperCase(), before, after, ...more })),
      tick: (ms) => act(() => t.mock.timers.tick(ms)),
      takeAway() { present = false; page.update(); },
      reach: () => ({ tray: !page.tray.inert, list: !page.fold.inert }),
    });
  };

  test('empty it is inert; one change opens it, two can be unfolded, and the list is inert until they are', (t) => {
    const page = setup(t);
    const elsewhere = page.find('#elsewhere');
    elsewhere.focus();
    assert.deepEqual([page.tray.inert, page.fold.inert], [true, true]);
    assert.equal(page.tray.hasAttribute('data-on'), false);
    page.save.focus();
    page.focusIs(elsewhere, 'nothing on it takes the focus');
    assert.equal(page.click(page.save), false);

    page.stage('glass', 'clear', 'solid');
    assert.deepEqual([page.tray.inert, page.fold.inert], [false, true]);
    assert.equal(page.tray.getAttribute('data-on'), '');
    assert.equal(page.heading, 'GLASS');
    assert.equal(page.find('.tray-text small').textContent, '已修改');
    page.focusIs(elsewhere, 'it comes without taking the focus');
    page.save.focus();
    page.focusIs(page.save);

    page.stage('sound', false, true);
    assert.equal(page.heading, '已修改 2 处');
    const toggle = page.find('.tray-text');
    const undoFirst = () => page.fold.querySelector('button');
    undoFirst().focus();
    page.focusIs(page.save, 'the list is folded and inert');
    assert.equal(page.click(undoFirst()), false);
    page.click(toggle);
    assert.deepEqual(page.reach(), { tray: true, list: true });
    assert.equal(page.fold.getAttribute('data-open'), '');
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(named(page, '.tray-item'), ['GLASS已修改', 'SOUND关闭 → 开启']);
    undoFirst().focus();
    page.focusIs(undoFirst());
    page.click(toggle);
    assert.deepEqual(page.reach(), { tray: true, list: false });
    undoFirst().focus();
    page.focusIs(toggle);

    // folding it with the focus inside would leave the focus nowhere, so it is lost, not hidden
    page.click(toggle);
    undoFirst().focus();
    page.click(undoFirst());
    assert.equal(page.heading, 'SOUND', 'one is left');
    assert.deepEqual(page.reach(), { tray: true, list: false });
    page.focusIs(null);
    page.stage('glass', 'clear', 'solid');
    assert.deepEqual(page.reach(), { tray: true, list: false }, 'a new one does not unfold it again');

    page.click(button(page, '全部撤销'));
    assert.deepEqual(ui.draftStore.getSnapshot(), {});
    assert.deepEqual([page.tray.inert, page.fold.inert], [true, true]);
    page.focusIs(null, 'the tray took the focus with it');

    page.stage('sound', false, true);
    page.save.focus();
    page.focusIs(page.save);
    page.takeAway();
    page.focusIs(null, 'unmount releases focus inside the tray');
  });

  test('keeping: pending, kept for a moment, then inert', async (t) => {
    const page = setup(t);
    const written = Promise.withResolvers();
    page.stage('glass', 'clear', 'solid', { onCommit: () => written.promise });
    page.click(page.save);
    assert.deepEqual([page.save.disabled, page.save.getAttribute('aria-busy'), page.find('.tray-row button').disabled], [true, 'true', true]);
    page.focusIs(null, 'the pending save button releases focus');
    assert.equal(page.click(page.save), false, 'it cannot be kept twice');
    assert.equal(page.tray.inert, false);
    assert.equal(page.tray.hasAttribute('data-saved'), false);
    written.resolve();
    await calm();
    assert.equal(page.tray.getAttribute('data-saved'), '');
    assert.equal(page.heading, '已保存');
    assert.equal(page.find('.tray-text').getAttribute('role'), 'status');
    page.tick(1499);
    assert.equal(page.tray.inert, false);
    page.tick(1);
    assert.equal(page.tray.inert, true);
    assert.equal(page.tray.hasAttribute('data-on'), false);
    page.stage('new', 0, 1);
    assert.equal(page.save.disabled, false, 'ready for the next one');
    assert.deepEqual(ui.toastStore.getSnapshot().items, []);
  });

  test('what could not be kept comes back on the tray, and is said', async (t) => {
    const page = setup(t);
    const written = Promise.withResolvers();
    const undone = [];
    page.stage('glass', 'clear', 'solid', { onCommit: () => written.promise, onUndo: ({ before }) => undone.push(before) });
    page.stage('sound', 1, 2, { onCommit: () => {} });
    page.find('.tray-text').focus();
    page.click(page.find('.tray-text'));
    assert.equal(page.fold.inert, false);
    page.key('s', { metaKey: true });
    assert.equal(page.fold.inert, true, 'keeping folds the list');
    assert.deepEqual(ui.draftStore.getSnapshot(), {});
    await calm();
    written.reject(new Error('offline'));
    await calm();
    assert.deepEqual(Object.keys(ui.draftStore.getSnapshot()), ['glass']);
    assert.deepEqual([page.heading, page.tray.inert, page.save.disabled], ['GLASS', false, false]);
    assert.deepEqual(ui.toastStore.getSnapshot().items.map(({ message, tone }) => [message, tone]), [['保存失败', 'bad']]);
    assert.equal(page.click(page.all('.tray-row button').find((el) => el.textContent === '撤销')), true);
    assert.equal(page.tray.inert, true, 'and can still be taken back');
    assert.deepEqual(undone, ['clear']);
  });

  test('new edits remain actionable when an earlier save completes', async (t) => {
    const page = setup(t);
    const pending = Promise.withResolvers();
    page.stage('a', 0, 1, { onCommit: () => pending.promise });
    page.click(page.save);
    assert.equal(page.save.disabled, true);
    page.stage('a', 1, 2);
    assert.equal(page.save.disabled, false, 'a new change need not wait for the old one');
    pending.resolve();
    await calm();
    assert.equal(page.save.disabled, false);
    assert.equal(page.tray.hasAttribute('data-saved'), false);
    assert.equal(page.tray.inert, false);
    assert.equal(page.find('.tray-text small').textContent, '1 → 2');
  });

  test('Cmd or Ctrl+S keeps, from anywhere in the pane, if there is anything to keep', async (t) => {
    const page = setup(t);
    const kept = [];
    page.find('#elsewhere').focus();
    assert.equal(page.key('s', { metaKey: true }).defaultPrevented, false, 'nothing to keep');
    page.stage('a', 0, 1, { onCommit: ({ after }) => { kept.push(after); } });
    for (const init of [{}, { ctrlKey: true, shiftKey: true }, { metaKey: true, altKey: true }]) assert.equal(page.key('s', init).defaultPrevented, false);
    assert.equal(page.key('s', { ctrlKey: true, repeat: true }).defaultPrevented, true);
    page.hostField.focus();
    assert.equal(page.key('s', { metaKey: true }).defaultPrevented, false, 'the host saves its own things');
    assert.deepEqual(kept, []);
    page.find('#elsewhere').focus();
    assert.equal(page.key('S', { ctrlKey: true }).defaultPrevented, true);
    await calm();
    assert.deepEqual(kept, [1]);
    assert.equal(page.heading, '已保存');
    page.takeAway();
    page.isQuiet();
    page.tick(5000);
  });
});

test('inert follows open and closed in every picture that is painted, in every part', async (t) => {
  const state = { detent: 'peek', posture: 'bead', unfold: false };
  const page = openPage(t, (kinRef) => [
    jsx('main', { className: 'stage' }), jsx('nav', { className: 'dock' }),
    jsx(ui.GlassSheet, { kinRef, label: 'Talk', onDetentChange() {}, footer: jsx('div', { className: 'composer' }), detent: state.detent, posture: state.posture }),
    jsx(ui.DraftTray, { kinRef }), jsx(ui.CommandFinder, { kinRef, items: [] }),
    jsx(ui.Unfold, { kinRef, open: state.unfold, sourceEl: null, label: 'Card', onClose() {} }),
  ], { animated: true });
  const inert = (selector) => page.find(selector)?.inert ?? null;
  let pictures = 0;
  const look = () => {
    pictures += 1;
    const drafts = Object.keys(ui.draftStore.getSnapshot()).length;
    assert.deepEqual({
      finder: inert('.finder'), plane: inert('.sheet-plane'), foot: inert('.composer'), tray: inert('.tray'), fold: inert('.fold'), unfold: inert('.unfold'), stage: inert('.stage'), dock: inert('.dock'), sheet: inert('.sheet'),
    }, {
      finder: !ui.navStore.getSnapshot().finderOpen,
      plane: state.detent === 'peek',
      foot: state.detent === 'peek' && state.posture === 'bead',
      tray: drafts === 0,
      fold: page.find('.tray-text').getAttribute('aria-expanded') !== 'true',
      unfold: page.find('.unfold') === null ? null : false,
      stage: state.unfold, dock: state.unfold, sheet: state.unfold,
    });
  };
  page.app.onPaint(look);
  look();
  const go = (next) => () => { Object.assign(state, next); page.update(); };
  const steps = [
    () => act(() => ui.setFinderOpen(true)), () => act(() => ui.setFinderOpen(false)),
    go({ detent: 'half' }), go({ detent: 'full' }), go({ detent: 'peek' }), go({ posture: 'line' }), go({ detent: 'half' }), go({ posture: 'bead' }), go({ detent: 'peek' }),
    () => act(() => ui.stageDraft({ key: 'a', label: 'A', before: 0, after: 1 })), () => act(() => ui.stageDraft({ key: 'b', label: 'B', before: 0, after: 1 })),
    () => page.click(page.find('.tray-text')), () => page.click(page.find('.tray-text')), () => page.click(page.find('.tray-text')), () => act(() => ui.undoDraft('a')), () => act(() => ui.discardAllDrafts()),
    go({ unfold: true }), go({ unfold: false }), go({ unfold: true }), go({ unfold: false }),
  ];
  for (const [i, step] of steps.entries()) {
    const before = pictures;
    step();
    assert.ok(pictures > before, `step ${i} was painted`);
    look();
  }
  for (const animation of page.doc.animations) if (animation.state === 'running') animation.finish();
  await calm();
  assert.equal(page.find('.unfold'), null);
});

describe('Controls', () => {
  /** A part that is given back what it asks for. */
  const setup = (t, Part, props, options) => {
    const asked = [];
    const state = { ...props };
    const page = openPage(t, () => jsx(Part, { label: 'Label', onChange: (value) => { asked.push(value); if ('checked' in state) state.checked = value; else state.value = value; page.update(); }, ...state }), options);
    return page.with({ asked, set(next) { Object.assign(state, next); page.update(); } });
  };

  test('a switch says what it is and asks for the other', (t) => {
    const page = setup(t, ui.Switch, { checked: false });
    const own = page.find('[role="switch"]');
    assert.equal(own.getAttribute('aria-checked'), 'false');
    page.click(own);
    assert.equal(own.getAttribute('aria-checked'), 'true');
    page.click(own);
    assert.deepEqual(page.asked, [true, false]);
    page.set({ disabled: true });
    assert.equal(page.click(own), false);
    page.send(own, 'click');
    assert.equal(page.asked.length, 2);
  });

  test('a busy button is disabled, says so, and cannot be pressed', (t) => {
    let pressed = 0;
    const state = { busy: true };
    const page = openPage(t, () => jsx(ui.GlassButton, { children: 'Keep', tone: 'solid', icon: 'check', onClick: () => { pressed += 1; }, ...state }));
    const own = page.find('button');
    assert.deepEqual([own.disabled, own.getAttribute('aria-busy'), own.getAttribute('data-busy'), own.getAttribute('data-solid'), own.getAttribute('type')], [true, 'true', '', '', 'button']);
    assert.equal(page.click(own), false);
    page.send(own, 'click');
    assert.equal(pressed, 0);
    own.focus();
    page.focusIs(null);
    state.busy = false;
    page.update();
    assert.deepEqual([own.disabled, own.getAttribute('aria-busy'), own.hasAttribute('data-busy')], [false, null, false]);
    assert.equal(page.click(own), true);
    assert.equal(pressed, 1);
    page.focusIs(own);
    const [sign] = own.children;
    assert.deepEqual([sign.localName, sign.getAttribute('aria-hidden'), sign.children.map((path) => path.getAttribute('d'))], ['svg', 'true', [...menu.ICON_PATHS.check]]);
  });

  test('a stepper stays on its grid and in its bounds, by key, by button and by hand', (t) => {
    const page = setup(t, ui.Stepper, { value: 1, min: 0, max: 1.6, step: 0.1, unit: 'm' });
    const field = page.find('[role="spinbutton"]');
    const [less, more] = [page.find('[aria-label="减少"]'), page.find('[aria-label="增加"]')];
    field.focus();
    const shows = () => [field.value, field.getAttribute('aria-valuenow'), field.getAttribute('aria-valuetext')];
    assert.deepEqual(shows(), ['1', '1', '1 m']);
    for (const _ of [1, 2, 3]) assert.equal(page.key('ArrowUp').defaultPrevented, true);
    assert.deepEqual(page.asked, [1.1, 1.2, 1.3], 'without the dust of floating point');
    page.click(less);
    page.click(more);
    field.focus();
    page.key('ArrowDown');
    assert.deepEqual(page.asked.splice(0), [1.1, 1.2, 1.3, 1.2, 1.3, 1.2]);

    page.type(field, '1,47');
    assert.deepEqual([field.value, page.asked], ['1,47', []], 'what is typed does not count yet');
    page.key('Enter');
    assert.deepEqual([field.value, page.asked.splice(0)], ['1.5', [1.5]]);
    page.type(field, 'many');
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    page.key('Escape');
    assert.deepEqual([field.value, field.getAttribute('aria-invalid')], ['1.5', null]);
    assert.equal(page.key('Escape').defaultPrevented, false, 'the next Escape is not for it');
    page.type(field, '99');
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    page.hostField.focus();
    assert.deepEqual([field.value, page.asked.splice(0)], ['1.6', [1.6]], 'leaving it is being done with it');
    assert.equal(more.disabled, true);
    assert.equal(page.click(more), false);
    field.focus();
    page.key('ArrowUp');
    assert.deepEqual(page.asked, [], 'at the end nothing is asked for');
    page.type(field, '');
    page.key('Enter');
    assert.deepEqual([field.value, page.asked], ['1.6', []]);
    page.set({ value: 0 });
    assert.equal(less.disabled, true);
    page.set({ disabled: true, value: 1 });
    assert.deepEqual([field.disabled, less.disabled, more.disabled], [true, true, true]);
  });

  test('a stepper moved past its last whole step ends at its bound', (t) => {
    const page = setup(t, ui.Stepper, { value: 1, max: 1.6 });
    page.find('[role="spinbutton"]').focus();
    page.key('ArrowUp');
    assert.deepEqual(page.asked, [1.6]);
  });

  const CHOICES = [{ value: 'a', label: 'A', disabled: true }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }, { value: 'd', label: 'D', disabled: true }];
  const row = (el) => ({ left: 130 + 10 + 50 * (el.textContent.charCodeAt(0) - 65), top: 74, width: 48, height: 24 });
  const inRow = { layout: (el) => (el.localName === 'button' ? row(el) : { left: 130, top: 70, width: 220, height: 32 }) };

  for (const [name, Part, prop, role, selected] of [['segments', () => ui.Segmented, 'options', 'radio', 'aria-checked'], ['tabs', () => ui.Tabs, 'tabs', 'tab', 'aria-selected']]) {
    test(`${name}: arrows go round and past what is disabled, one of them has the focus, and the lens lies under it`, (t) => {
      const page = setup(t, Part(), { [prop]: CHOICES, value: 'b' }, inRow);
      const all = page.all(`[role="${role}"]`);
      const lens = page.find('i');
      const look = () => ({ chosen: all.filter((el) => el.getAttribute(selected) === 'true').map((el) => el.textContent).join(), stop: all.filter((el) => el.getAttribute('tabindex') === '0').map((el) => el.textContent).join(), focus: page.focused.textContent, lens: lens.style.transform });
      const at = (x) => (role === 'radio' ? `translate(${x}px, 4px)` : `translateX(${x}px)`);
      assert.deepEqual([all[0].disabled, all[3].disabled], [true, true]);
      all[1].focus();
      assert.deepEqual(look(), { chosen: 'B', stop: 'B', focus: 'B', lens: at(60) });
      assert.deepEqual([lens.style.width, lens.style.opacity], ['48px', '1']);
      page.key('ArrowRight');
      assert.deepEqual(look(), { chosen: 'C', stop: 'C', focus: 'C', lens: at(110) });
      page.key('ArrowRight');
      assert.equal(look().focus, 'B', 'round the end, and past A');
      page.key('ArrowLeft');
      assert.equal(look().focus, 'C');
      page.key('Home');
      assert.equal(look().focus, 'B');
      page.key('End');
      assert.deepEqual(look(), { chosen: 'C', stop: 'C', focus: 'C', lens: at(110) });
      assert.deepEqual(page.asked.splice(0), ['c', 'b', 'c', 'b', 'c']);
      const down = page.key('ArrowDown');
      assert.equal(down.defaultPrevented, role === 'radio', 'in tabs up and down scroll the page');
      page.set({ value: 'b' });
      page.asked.length = 0;
      page.click(all[1]);
      assert.deepEqual(page.asked, [], 'what is chosen already is not chosen again');
      assert.equal(page.click(all[0]), false);
      page.click(all[2]);
      assert.deepEqual(page.asked, ['c']);
      // nothing sensible is chosen: the first one that can be is where the keyboard comes in
      page.set({ value: 'a' });
      assert.deepEqual([look().stop, look().chosen], ['B', 'A']);
      page.set({ value: 'nowhere' });
      assert.deepEqual([look().stop, look().chosen, lens.style.opacity], ['B', '', '0']);
    });
  }

  test('a slider says how far it is and how it reads', (t) => {
    const page = setup(t, ui.Slider, { value: 30, min: 20, max: 60, format: (v) => `${v} %` });
    const field = page.find('input');
    assert.deepEqual([field.style.getPropertyValue('--fill'), field.getAttribute('aria-valuetext'), page.find('output').textContent], ['25%', '30 %', '30 %']);
    page.type(field, '50');
    assert.deepEqual(page.asked, [50], 'a number, not words');
    assert.equal(field.style.getPropertyValue('--fill'), '75%');
    page.set({ format: false, value: 200 });
    assert.deepEqual([page.find('output'), field.style.getPropertyValue('--fill')], [null, '100%']);
  });
});

describe('toasts', () => {
  const setup = (t, options) => {
    const page = openPage(t, () => jsx(ui.ToastHost, {}), { timers: true, ...options });
    return page.with({
      push: (toast) => act(() => ui.pushToast(toast)),
      tick: (ms) => act(() => t.mock.timers.tick(ms)),
      words: () => named(page, '.toast > span'),
      hover: (type) => page.send(page.find('.toast'), type, { bubbles: false, pointerType: 'mouse' }),
    });
  };

  test('they stand for their time, longer while one looks at them, and go when pressed', async (t) => {
    const page = setup(t);
    page.push('Hello');
    page.push({ message: 'Bad', tone: 'bad', duration: 1000 });
    assert.deepEqual(page.words(), ['Bad', 'Hello']);
    assert.deepEqual(page.all('.toast').map((el) => [el.getAttribute('data-tone'), el.getAttribute('role')]), [['bad', 'alert'], ['info', null]]);
    page.tick(1000);
    await calm();
    assert.deepEqual(page.words(), ['Hello']);
    page.hover('pointerenter');
    page.tick(60_000);
    await calm();
    assert.deepEqual(page.words(), ['Hello'], 'it does not go while one is looking at it');
    page.hover('pointerleave');
    page.tick(3199);
    await calm();
    assert.deepEqual(page.words(), ['Hello']);
    page.tick(1);
    await calm();
    assert.deepEqual(page.words(), []);

    let ran = 0;
    page.push({ message: 'Undo?', duration: 0, action: { label: 'Undo', run: () => { ran += 1; } } });
    page.tick(1e6);
    await calm();
    assert.deepEqual(page.words(), ['Undo?'], 'without an end it stays');
    page.click(button(page, 'Undo'));
    await calm();
    assert.deepEqual([ran, page.words()], [1, []]);
    page.push({ message: 'Bye', duration: 0, action: { label: 'OK', run() {} } });
    page.click(page.find('.toast-act'));
    await calm();
    assert.deepEqual(page.words(), []);
  });

  test('a toast replaced mid-exit survives the old animation', async (t) => {
    const page = setup(t, { animated: true });
    page.push({ id: 'x', message: 'old', duration: 0, action: { label: 'OK', run() {} } });
    const [coming] = page.doc.animations;
    coming.finish();
    page.click(page.find('.toast-act'));
    const leaving = page.doc.animations.at(-1);
    assert.deepEqual([leaving.options.fill, leaving.state], ['forwards', 'running']);
    page.push({ id: 'x', message: 'new', duration: 0, action: { label: 'OK', run() {} } });
    leaving.finish();
    await calm();
    assert.equal(ui.toastStore.getSnapshot().items[0]?.message, 'new');
    assert.deepEqual(page.words(), ['new']);
    assert.equal(leaving.state, 'cancelled', 'the way out was cut short');
    assert.equal(page.all('.toast').length, 1);
    page.click(page.find('.toast-act'));
    page.doc.animations.at(-1).finish();
    await calm();
    assert.deepEqual(page.words(), [], 'the new one can go as well');
  });
});

describe('menu', () => {
  const setup = (t, options = {}) => {
    const page = openPage(t, () => [jsx('button', { id: 'anchor', children: 'More' }), jsx('button', { id: 'other', children: 'Other' })],
      { timers: true, frames: true, layout: (el) => (el.id === 'anchor' ? { left: 230, top: 170, width: 80, height: 30 } : el.matches('.menu') ? { width: 208, height: 180 } : null), ...options });
    const controller = ui.createMenuController(page.kin, { onStateChange: ui.menuStore.setState });
    const picked = [];
    const aimed = [];
    let closes = 0;
    return page.with({
      controller, picked, aimed, anchor: page.find('#anchor'), other: page.find('#other'),
      get closes() { return closes; },
      open: (items, more) => controller.open(more?.anchor ?? page.find('#anchor'), { items, onPick: (value, item) => picked.push(value ?? item.label), onAim: (value) => aimed.push(value), onClose: () => { closes += 1; }, ...more }),
      tick: (ms) => t.mock.timers.tick(ms),
      rows: () => named(page, '.menu-text'),
      lit: () => named(page, '[data-lit]').join(),
    });
  };

  test('menu skips locked results, restores parent aim and cancels stale picks and previews', (t) => {
    const page = setup(t);
    const items = [
      { label: 'Locked', disabled: true, items: [{ label: 'Offer' }] },
      { label: 'Group', items: [{ label: 'Off', disabled: true }, { label: 'Offer', value: 'ok' }] },
    ];
    const handle = page.open(items, { search: true, width: 330 });
    const [, find, list] = handle.node.children;
    assert.deepEqual([find.localName, list.getAttribute('role')], ['input', 'menu']);
    page.key('Home');
    assert.equal(page.lit(), 'Group', 'past the locked group');
    page.key('ArrowRight');
    assert.deepEqual([page.rows(), page.lit()], [['Off', 'Offer'], 'Offer'], 'one level down, past what is off');
    page.key('ArrowLeft');
    assert.deepEqual([page.rows(), page.lit()], [['Locked', 'Group'], 'Group'], 'back on the group it came from');
    page.key('ArrowRight');
    page.key('End');
    page.type(find, 'off');
    assert.deepEqual([page.rows(), page.lit()], [['Off', 'Offer'], 'Offer'], 'what a locked group holds is not found');
    page.tick(180);
    assert.deepEqual(page.aimed, [], 'the preview of before belongs to a row that is gone');
    page.key('Enter');
    page.open(items, { search: true, anchor: page.other });
    page.tick(200);
    assert.deepEqual(page.picked, [], 'the pick was on its way when another menu opened');
    page.key('Home');
    page.key('ArrowRight');
    page.key('Enter');
    page.key('Enter');
    page.tick(110);
    assert.deepEqual(page.picked, ['ok'], 'once');
    assert.equal(ui.menuStore.getSnapshot().open, false);
  });

  test('keys: arrows, letters, Escape, Tab, and a group that is off', (t) => {
    const page = setup(t);
    page.anchor.focus();
    const items = [{ label: 'Off group', disabled: true, items: [{ label: 'Hidden' }] }, { label: 'Copy' }, '-', { group: 'Danger' }, { label: 'Cut', danger: true }, { label: 'Paste', disabled: true }, { label: 'More', items: [{ label: 'Deep' }] }];
    const { id, node } = page.open(items, { title: 'Edit' });
    const list = page.find('.menu-list');
    page.focusIs(list);
    assert.deepEqual(ui.menuStore.getSnapshot(), { open: true, id, title: 'Edit', form: 'drop' });
    assert.deepEqual([page.anchor.getAttribute('aria-expanded'), page.anchor.hasAttribute('data-menu-open')], ['true', true]);
    assert.deepEqual([node.style.left, node.style.top], ['100px', '137px']);
    assert.deepEqual([page.rows(), page.lit()], [['Off group', 'Copy', 'Cut', 'Paste', 'More'], ''], 'nothing is meant until one says so');
    assert.deepEqual(named(page, '.menu-group'), ['Danger']);
    const step = (key, want) => {
      assert.equal(page.key(key).defaultPrevented, key.length > 1, key);
      assert.equal(page.lit(), want, key);
      assert.equal(list.getAttribute('aria-activedescendant'), page.find('[data-lit]').id);
    };
    for (const [key, want] of [['ArrowDown', 'Copy'], ['ArrowDown', 'Cut'], ['ArrowDown', 'More'], ['ArrowDown', 'Copy'], ['ArrowUp', 'More'], ['Home', 'Copy'], ['End', 'More'], ['c', 'Copy'], ['u', 'Cut']]) step(key, want);
    page.tick(0);
    const off = page.all('.menu-item')[0];
    page.send(off, 'pointerenter', { bubbles: false, pointerType: 'mouse' });
    assert.equal(page.lit(), 'Cut', 'a locked group is not aimed at');
    page.send(off, 'click');
    assert.deepEqual([page.rows().length, page.controller.isOpen()], [5, true], 'nor opened');
    page.send(page.all('.menu-item')[4], 'pointerenter', { bubbles: false, pointerType: 'mouse' });
    page.key('Enter');
    assert.deepEqual(page.rows(), ['Deep']);
    assert.equal(page.find('.menu-head b').textContent, 'More');
    page.key('Escape');
    assert.deepEqual([page.rows().length, page.lit(), page.controller.isOpen()], [5, 'More', true], 'the first Escape goes one level up');
    page.key('Escape');
    assert.equal(page.controller.isOpen(), false);
    assert.equal(node.isConnected, false);
    assert.deepEqual([page.focused, page.anchor.getAttribute('aria-expanded'), page.closes], [page.anchor, 'false', 1]);
    page.isQuiet();
    page.open(items);
    assert.equal(page.key('Tab').defaultPrevented, false);
    assert.deepEqual([page.controller.isOpen(), page.focused], [false, page.anchor]);
    assert.deepEqual(page.picked, []);
  });

  test('switches stay, choices are marked, previews come and are taken back', (t) => {
    const page = setup(t);
    page.open([{ label: 'Rain', value: 'rain' }, { label: 'Snow', value: 'snow' }, { label: 'Sound', value: 'sound', checked: false }], { value: 'snow' });
    const [rain, snow, sound] = page.all('.menu-item');
    assert.deepEqual([rain, snow, sound].map((el) => [el.getAttribute('role'), el.getAttribute('aria-selected'), el.getAttribute('aria-checked')]), [['option', 'false', null], ['option', 'true', null], ['menuitemcheckbox', null, 'false']]);
    assert.equal(page.lit(), 'Snow', 'it opens on what is chosen');
    page.key('ArrowUp');
    page.tick(159);
    assert.deepEqual(page.aimed, []);
    page.tick(1);
    assert.deepEqual(page.aimed, ['rain'], 'what one rests on is shown');
    page.click(sound);
    assert.deepEqual([page.picked, sound.getAttribute('aria-checked'), page.controller.isOpen()], [['sound'], 'true', true]);
    page.key('Escape');
    assert.deepEqual(page.aimed, ['rain', undefined], 'and taken back');
    page.open([{ label: 'Rain', value: 'rain' }]);
    page.click(page.find('.menu-item'));
    assert.deepEqual(page.picked, ['sound'], 'the press is seen for a moment');
    page.tick(90);
    assert.deepEqual([page.picked, page.controller.isOpen()], [['sound', 'rain'], false]);
  });

  test('it closes on a press elsewhere, on a new size, and when its anchor is pressed again', (t) => {
    const page = setup(t);
    const items = [{ label: 'One' }];
    page.open(items);
    page.send(page.other, 'pointerdown');
    assert.equal(page.controller.isOpen(), true, 'the press that opened it is still on its way up');
    page.tick(1);
    page.send(page.find('.menu-item'), 'pointerdown');
    page.send(page.anchor, 'pointerdown');
    assert.equal(page.controller.isOpen(), true);
    page.send(page.other, 'pointerdown');
    assert.equal(page.controller.isOpen(), false);
    page.open(items);
    assert.equal(page.open(items), null, 'the same anchor again: closed');
    assert.equal(page.controller.isOpen(), false);
    page.open(items);
    page.resize(700, 480);
    assert.equal(page.controller.isOpen(), true, 'the same size is no news');
    page.resize(640, 480);
    assert.equal(page.controller.isOpen(), false);
    page.controller.destroy();
    page.isQuiet();
  });

  test('a canceled phone drag snaps back, a completed pull dismisses the sheet', (t) => {
    const page = setup(t, { pane: { left: 0, top: 0, width: 360, height: 640 }, frames: true });
    const { node } = page.open([{ label: 'A' }]);
    assert.equal(node.getAttribute('data-form'), 'sheet');
    const scrim = page.find('.menu-scrim');
    let at = 0;
    const send = (target, type, clientY) => page.send(target, type, { button: 0, pointerId: 1, clientX: 0, clientY, timeStamp: (at += 200) });
    for (const end of ['pointercancel', 'pointerup']) {
      send(node, 'pointerdown', 0);
      send(page.doc.body, 'pointermove', 95);
      assert.equal(node.style.transform, 'translateY(95px)', 'under the finger');
      assert.equal(Number(scrim.style.opacity).toFixed(4), (1 - 95 / 180).toFixed(4));
      send(page.doc.body, end, 95);
      assert.equal(page.controller.isOpen(), end === 'pointercancel');
      page.rest();
      if (end === 'pointercancel') assert.deepEqual([node.style.transform, scrim.style.opacity, node.isConnected], ['translateY(0px)', '1', true]);
    }
    assert.deepEqual([node.isConnected, scrim.isConnected], [false, false]);
    assert.equal(page.closes, 1);
    // less than .38 of its height is not enough, a quick flick is
    const again = page.open([{ label: 'A' }]).node;
    send(again, 'pointerdown', 0);
    send(page.doc.body, 'pointermove', 60);
    send(page.doc.body, 'pointerup', 60);
    assert.equal(page.controller.isOpen(), true);
    page.rest();
    const flick = (type, clientY, timeStamp) => page.send(type === 'pointerdown' ? again : page.doc.body, type, { button: 0, pointerId: 1, clientX: 0, clientY, timeStamp });
    flick('pointerdown', 0, 5000);
    flick('pointermove', 20, 5016);
    flick('pointermove', 50, 5032);
    flick('pointerup', 50, 5033);
    assert.equal(page.controller.isOpen(), false);
  });
});

test('Kin mounts every primitive, toggles overlays and keeps the transcript at peek', async (t) => {
  let open = true;
  let closed = 0;
  let picked;
  const items = ['A', 'B'].map((label) => ({ id: label, label, run: () => { picked = label; } }));
  const enabled = { value: 'b', label: 'B' };
  const choices = [{ value: 'a', label: 'A', disabled: true }, enabled];
  const page = openPage(t, (kinRef) => {
    const shared = { kinRef, label: 'Panel', onClose() {}, onDetentChange() {}, sourceEl: null };
    return [
      jsx(ui.GlassSheet, { ...shared, detent: open ? 'half' : 'peek', children: jsx('div', { id: 'talk' }) }),
      jsx(ui.GlassPopover, { ...shared, anchor: { x: 200, y: 200 }, open }), jsx(ui.Unfold, { ...shared, open, onClosed: () => closed++ }),
      jsx(ui.DraftTray, shared), jsx(ui.CommandFinder, { ...shared, items }), jsx(ui.ToastHost, {}),
      jsx(ui.Segmented, { ...shared, options: choices, value: 'a' }), jsx(ui.Tabs, { ...shared, tabs: choices, value: 'a' }),
      jsx(ui.Switch, { ...shared, checked: true }), jsx(ui.Slider, { ...shared, value: 50 }), jsx(ui.GlassButton, { busy: true }),
      jsx(ui.Stepper, { ...shared, value: 1, max: 1.6, onChange: (n) => { picked = n; } }),
    ];
  });
  const transcript = page.find('#talk');
  assert.ok(transcript);
  assert.equal([...page.all('[role="radio"]'), ...page.all('[role="tab"]')].filter((el) => !el.disabled && el.getAttribute('tabindex') === '0').length, 2);
  assert.equal(page.find('[aria-busy]').disabled, true);
  assert.deepEqual(['.unfold', '.pop', '.sheet-plane', '.finder'].map((selector) => page.find(selector).inert), [false, true, false, true]);
  page.find('[role="spinbutton"]').focus();
  assert.notEqual(page.focused, page.find('[role="spinbutton"]'));
  open = false;
  page.update();
  await calm();
  page.find('[role="spinbutton"]').focus();
  page.key('ArrowUp');
  assert.equal(picked, 1.6);
  act(() => {
    ui.setFinderOpen(true);
    ui.pushToast({ message: 'Hello', duration: 0 });
  });
  await calm();
  assert.equal(closed, 1);
  assert.equal(page.find('#talk'), transcript);
  assert.equal(page.find('.sheet-plane').inert, true);
  assert.deepEqual([page.find('.unfold'), page.find('.pop')], [null, null]);
  assert.deepEqual(named(page, '.toast'), ['Hello']);
  page.focusIs(page.find('.finder input'));
  page.key('ArrowUp');
  page.key('Enter');
  assert.equal(picked, 'B');
  assert.equal(ui.navStore.getSnapshot().finderOpen, false);
  assert.equal(page.find('.finder').inert, true);
  page.unmount();
  page.isQuiet();
  assert.equal(page.kinRef.current, null);
});

test('phone pairing shows a scannable code, copies only temporary data, expires and renews', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 });
  const copied = [];
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => copied.push(text) } });
  t.after(() => {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
  });
  let calls = 0;
  const pair = { url: 'https://relay.example.test', code: '012345', tlsPinSha256: 'pin' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ...pair, code: ++calls === 1 ? pair.code : '998877', expiresIn: 2, kinToken: 'private', phoneToken: 'private',
  }));
  const page = openPage(t, () => jsx(ui.PhonePairing, {}));
  page.click(button(page, '生成配对二维码'));
  await calm();
  assert.match(page.find('.qr path').getAttribute('d'), /^M4 4h1v1h-1z/);
  assert.match(page.find('.unfold').textContent, /012345 · 2 秒/);
  assert.doesNotMatch(page.find('.unfold').textContent, /private/);
  page.click(button(page, '复制配对码'));
  page.click(button(page, '复制配对信息'));
  await calm();
  assert.deepEqual(copied, [pair.code, JSON.stringify(pair)]);
  act(() => t.mock.timers.tick(1000));
  assert.match(page.find('.unfold').textContent, /1 秒后过期/);
  act(() => t.mock.timers.tick(1000));
  assert.equal(page.find('.qr'), null);
  assert.equal(button(page, '复制配对码'), undefined);
  assert.match(page.find('.unfold').textContent, /已过期/);
  page.click(button(page, '重新生成'));
  await calm();
  assert.match(page.find('.unfold').textContent, /998877/);
  page.key('Escape');
  await calm();
  assert.equal(page.find('.unfold'), null);
});

test('voice listens again after interruption and stops immediately on a session change or hang-up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tracks = [], audio = [], requests = [];
  const media = {
    mediaDevices: { async getUserMedia() {
      const track = { stop() { this.stopped = true; } };
      tracks.push(track);
      return { getAudioTracks: () => [track], getTracks: () => [track] };
    } },
    AudioContext: class {
      createAnalyser() { return { getByteTimeDomainData(samples) { samples.fill(128); } }; }
      createMediaStreamSource() { return { connect() {} }; }
      close() {}
    },
    MediaRecorder: class {
      start() { this.state = 'recording'; }
      stop() { this.ondataavailable({ data: new Blob(['speech']) }); this.onstop?.(); }
    },
    Audio: class {
      currentTime = .25;
      duration = 1;
      async play() { audio.push(this); }
      pause() { this.paused = true; }
    },
  };
  for (const [key, value] of Object.entries(media)) {
    const target = key === 'mediaDevices' ? navigator : globalThis;
    const before = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    t.after(() => { if (before) Object.defineProperty(target, key, before); else delete target[key]; });
  }
  t.mock.method(globalThis, 'fetch', async (url, { body, signal }) => {
    if (url === 'api/kin/hear') return Response.json({ text: 'hello' });
    requests.push({ url, text: JSON.parse(body).text, signal });
    return new Response('sound');
  });
  let voice, stopped = 0;
  const host = {
    conversationId: 'first', answering: false, send: words => words === 'hello', stopAnswer: () => stopped++,
    onWrong: reason => assert.fail(reason), onEnd() {},
  };
  function Call() {
    voice = ui.useVoice(true, { ...host });
    return null;
  }
  const page = openPage(t, () => jsx(Call, {}));
  for (const [i, interrupt] of ['tap', 'switch', 'end'].entries()) {
    if (!voice.on) act(voice.start);
    await calm();
    assert.equal(voice.phase, 'listening');
    act(voice.tap);
    t.mock.timers.tick(50);
    await calm();
    assert.equal(voice.phase, 'thinking');
    host.answering = true;
    host.latest = { key: String(i), text: 'First. Still streaming', live: true };
    page.update();
    assert.equal(requests[i].text, 'First.');
    await calm();
    assert.equal(voice.phase, 'speaking');
    if (interrupt === 'tap') act(voice.tap);
    if (interrupt === 'switch') { host.conversationId = 'second'; page.update(); }
    if (interrupt === 'end') act(voice.end);
    assert.equal(requests[i].signal.aborted, true);
    assert.deepEqual([audio[i].paused, audio[i].currentTime], [true, 0]);
    await calm();
    assert.equal(voice.on, interrupt === 'tap');
    assert.equal(tracks.at(-1).enabled && !tracks.at(-1).stopped, interrupt === 'tap');
  }
  assert.equal(stopped, 1);
  assert.equal(audio.length, 3);
});
