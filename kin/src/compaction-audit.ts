/** Checks a fresh checkpoint against what it replaces and restores the handles it dropped. */

import { checklistEntry, clip, extractIdentifierAtoms, extractIdentifiers } from './compaction-identifiers.js';
import { stripInternalMarkers } from './compaction-markers.js';

const DEFAULT_TARGET_HEADING = '在办的事、文件与技术细节';
const FALLBACK_HEADING = 'Active Handles';
const DEFAULT_ACTIVE_HEADINGS: readonly string[] = [
  '在办', '进行中', '待办', '待处理', '未完成', '下一步',
  'Active', 'Pending', 'In Progress', 'Next Step', 'To Do', 'TODO', 'Remaining',
];
const DEFAULT_DONE_HEADING = /已(?:完成|办|解决|结束|关闭)|\b(?<!\b(?:not|of|be) )(?:done|completed|finished|resolved)\b/i;

const MAX_REMINDER_LINES = 20;
const MAX_REMINDER_LINE = 240;

export interface AuditHandlesOptions {
  previousCheckpoint?: string | null;
  transcript: string;
  nextCheckpoint: string;
  targetHeading?: string;
  doneHeading?: string;
  maxAppendedLines?: number;
}

// ---------------------------------------------------------------------------------------------
// Checkpoint structure

interface CheckpointLine {
  text: string;
  /** Title, when this line is itself a heading. */
  heading?: string;
  /** Titles of the enclosing headings, outermost first. */
  trail: string[];
  /** Under a done heading, or carrying a completed marker itself or on a parent bullet. */
  done: boolean;
}

/** `## Title`, `##标题`, or a line that is nothing but bold text (ranked below every `#`). */
const HEADING = /^ {0,3}(#{1,6})(?:\s+|(?=[^\s#\w]))(.+)|^\s*\*\*([^*]+)\*\*\s*[:：]?\s*$/;
const BULLET = /^\s*(?:(?:[-*+•]|\d+[.)])\s+)?/;
const DONE_MARK = /^(?:\[x\]|[✅☑✔])/iu;
const DONE_PHRASES = [
  /^~~.+~~$/,
  /^[[(（【*]*(?:已完成(?=[\])）】*:：\s]|$)|(?:done|completed)\s*[\])）】*:：–—-])/i,
  /(?:[✅☑✔]\ufe0f?|(?<![否到待若果未])已完成|[-–—:：([（【]\s*(?:done|completed))[\])）】*.。!！\s]*$/iu,
];

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
}

function bulletBody(line: string): string {
  return line.replace(BULLET, '').trimEnd();
}

/** Case-insensitive containment that starts on a word, so "Active" does not match "Inactive". */
function matchesHeading(title: string, wanted: string): boolean {
  const name = wanted.replace(/^[#\s]+/, '').trimEnd();
  return name !== '' && new RegExp(`(?<![a-z0-9])${escapeRegExp(name)}`, 'i').test(title);
}

function isActiveHeading(title: string): boolean {
  return DEFAULT_ACTIVE_HEADINGS.some((wanted) => matchesHeading(title, wanted));
}

function isDoneHeading(title: string, doneHeading?: string): boolean {
  if (DONE_MARK.test(title)) return true;
  if (doneHeading) return matchesHeading(title, doneHeading);
  return DEFAULT_DONE_HEADING.test(title) && !isActiveHeading(title);
}

function isCompleted(line: string): boolean {
  const body = bulletBody(line);
  if (body.startsWith('[ ]')) return false;
  return DONE_MARK.test(body) || DONE_PHRASES.some((phrase) => phrase.test(body));
}

function scanCheckpoint(markdown: string, doneHeading?: string): CheckpointLine[] {
  const open: { level: number; title: string }[] = [];
  let fence = '';
  let doneIndent = Infinity;
  return markdown.split('\n').map((text) => {
    const trimmed = text.trim();
    const match = fence ? null : HEADING.exec(text);
    if (fence) {
      if (trimmed.startsWith(fence) && !trimmed.replaceAll(fence[0], '')) fence = '';
    } else {
      fence = /^(?:`{3,}(?=[^`]*$)|~{3,})/.exec(trimmed)?.[0] ?? '';
    }
    if (match) {
      const level = match[1]?.length ?? 7;
      const title = (match[2] ?? match[3]).trim();
      while (open.length && open[open.length - 1].level >= level) open.pop();
      open.push({ level, title });
      doneIndent = Infinity;
    }
    const trail = open.map(({ title }) => title);
    const indent = text.length - text.trimStart().length;
    if (!match && trimmed) {
      if (indent <= doneIndent) doneIndent = isCompleted(text) ? indent : Infinity;
    }
    const nestedOpenTask = indent > doneIndent && bulletBody(text).startsWith('[ ]');
    const done = trail.some((title) => isDoneHeading(title, doneHeading)) || (doneIndent < Infinity && !nestedOpenTask);
    return { text, heading: match ? trail[trail.length - 1] : undefined, trail, done };
  });
}

// ---------------------------------------------------------------------------------------------
// Audit

function atomKey(atom: string): string {
  return atom.includes('://') ? atom : atom.replace(/\/+$/, '');
}

/** Plain code names and commands can lose their backticks in a summary. */
function mentionsCode(text: string, atom: string): boolean {
  if (/[/:]/.test(atom)) return false;
  return new RegExp(`(?<![\\w./:?#&=-])${escapeRegExp(atom)}(?!\\w|[-./:?#&=]\\w)`).test(text);
}

function appendUnderHeading(checkpoint: string, targetHeading: string, added: readonly string[]): string {
  const lines = checkpoint.split('\n');
  const headings = scanCheckpoint(checkpoint).map(({ heading }) => heading);
  const find = (wanted: string) => {
    const exact = headings.indexOf(wanted);
    return exact >= 0 ? exact : headings.findIndex((title) => title !== undefined && matchesHeading(title, wanted));
  };
  const target = [targetHeading, FALLBACK_HEADING].map(find).find((at) => at >= 0);
  if (target === undefined) {
    const body = checkpoint.trimEnd();
    return `${body}${body && '\n\n'}## ${FALLBACK_HEADING}\n${added.join('\n')}\n`;
  }
  const next = headings.findIndex((title, at) => at > target && title !== undefined);
  let end = next < 0 ? lines.length : next;
  while (end > target + 1 && !lines[end - 1].trim()) end--;
  return lines.toSpliced(end, 0, ...added).join('\n');
}

/**
 * Appends to `nextCheckpoint` every active handle line it lost: first unfinished lines of the
 * previous checkpoint, then transcript identifiers, newest first. A line is lost only if one of its
 * atoms appears nowhere in the checkpoint, so rewording never re-adds it and a repeated audit is a
 * no-op. Handles beyond `maxAppendedLines` stay missing until the next audit.
 */
export function auditCheckpointHandles(opts: AuditHandlesOptions): { checkpoint: string; appended: string[] } {
  const { nextCheckpoint, targetHeading = DEFAULT_TARGET_HEADING, doneHeading, maxAppendedLines = 24 } = opts;

  const carried = scanCheckpoint(stripInternalMarkers(opts.previousCheckpoint ?? ''), doneHeading)
    .filter(({ done }) => !done)
    .map(({ text, heading }) => ({
      line: `- ${heading ?? bulletBody(text)}`,
      atoms: extractIdentifierAtoms(text),
    }));
  const mentioned = extractIdentifiers(stripInternalMarkers(opts.transcript))
    .filter(({ line }) => !isCompleted(line))
    .reverse()
    .map((identifier) => ({ line: checklistEntry(identifier), atoms: [identifier.value] }));

  let text = stripInternalMarkers(nextCheckpoint);
  const known = new Set(text.split('\n').flatMap(extractIdentifierAtoms).map(atomKey));
  const appended: string[] = [];
  for (const { line, atoms } of [...carried, ...mentioned]) {
    if (appended.length >= maxAppendedLines) break;
    if (atoms.every((atom) => known.has(atomKey(atom)) || mentionsCode(text, atom))) continue;
    appended.push(line);
    text += `\n${line}`;
    for (const atom of extractIdentifierAtoms(line)) known.add(atomKey(atom));
  }
  const checkpoint = appended.length ? appendUnderHeading(nextCheckpoint, targetHeading, appended) : nextCheckpoint;
  return { checkpoint, appended };
}

// ---------------------------------------------------------------------------------------------
// Resume reminder

const NOTHING_LEFT =
  /^(?:(?:目前|当前|暂时?)*(?:无|没有)(?:在办|进行中|待办|待处理|未完成|剩余)?的?(?:事项|任务|工作|事情?|内容)?|全部已?完成|none|nothing|nil|n\/a|all (?:done|completed?)|(?:no|nothing) (?:active|pending|remaining|open|outstanding|further|left)\b[^,;`]*)$/i;

function isEmptyItem(line: string): boolean {
  const body = bulletBody(line).replace(/^\[ \]\s*/, '').replace(/^[\s(（*_]+|[\s)）*_.。!！]+$/g, '');
  return !/[\p{L}\p{N}]/u.test(body) || NOTHING_LEFT.test(body);
}

export function buildPostCompactionResumeReminder(
  checkpointText: string,
  activeHeadings: readonly string[] = DEFAULT_ACTIVE_HEADINGS,
): string {
  const body = stripInternalMarkers(checkpointText).replace(/<identifiers>[\s\S]*?<\/identifiers>/g, '');
  const sections = new Map<string, string[]>();
  let total = 0;
  for (const { text, heading, trail, done } of scanCheckpoint(body)) {
    if (done || heading !== undefined || isEmptyItem(text)) continue;
    const from = trail.findIndex((title) => activeHeadings.some((wanted) => matchesHeading(title, wanted)));
    if (from < 0 || ++total > MAX_REMINDER_LINES) continue;
    const label = trail.slice(from).join(' › ');
    const short = clip(text.trimEnd(), MAX_REMINDER_LINE);
    sections.set(label, [...(sections.get(label) ?? []), short === text.trimEnd() ? short : `${short}…`]);
  }
  if (!total) return '';
  const hidden = total - MAX_REMINDER_LINES;
  return [
    '<post_compaction_reminder>',
    'The conversation was just compacted into the checkpoint above. This one-time note is for you, not from the user: do not mention it. The work below is unfinished; continue it from where it stands without redoing finished steps, unless the latest user message asks for something else.',
    ...Array.from(sections, ([label, lines]) => `\n${label}\n${lines.join('\n')}`),
    ...(hidden > 0 ? [`(${hidden} more lines in the checkpoint)`] : []),
    '</post_compaction_reminder>',
  ].join('\n');
}
