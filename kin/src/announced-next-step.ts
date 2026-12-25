/** How many times in a row a run may be nudged before its stop is taken at face value. */
export const MAX_ANNOUNCED_CONTINUES = 3;

export const ANNOUNCED_NUDGE =
  'Your previous message announced a next step without invoking any tool, so that step did not run. Execute it now with your tools, or if nothing remains, state that briefly.';

/** The step depends on the user, so stopping was right. */
const CONDITIONAL_OFFER = new RegExp(
  [
    String.raw`\bif you(?:'d| would)? (?:want|like|prefer|approve|confirm|agree|say yes)\b`,
    String.raw`\bwould you like\b`,
    String.raw`\b(?:should|shall) i\b`,
    String.raw`\b(?:do you want|want me to)\b`,
    // "Once you approve, I'll merge": a nudge here would push the run past the user's say-so.
    String.raw`\b(?:once|after|unless|until|as soon as) you\b|\bwhen you(?:'re| are)\b`,
    '如果',
    // Not the tail of 主要是, 只要是, 需要是, ...
    '(?<![主只需重必])要是',
    '要不要',
    '是否',
    '的话',
  ].join('|'),
);

/** The message hands over or closes the turn on purpose. */
const SIGN_OFF =
  /\bi(?:'ll| will) stop here\b|\blet me know\b|\bwaiting for you\b|先到这|先这样|先停|继续盯着|等你/;

/**
 * Verbs that take a tool call. Talking ("explain", "summarize"), waiting ("wait", "monitor")
 * and promising ("remember", "keep") are left out: those need no tool to be true.
 */
const ACTION_VERBS = [
  'add', 'address', 'adjust', 'analy[sz]e', 'apply', 'audit', 'begin', 'build', 'call', 'change',
  String.raw`check(?!\s+(?:back|in)\b)`,
  String.raw`check in (?:the|this|that|our|your) (?!morning|afternoon|evening)`,
  'clean', 'clone', 'collect', 'commit', 'compare', 'compile', 'configure', 'confirm',
  String.raw`continue(?!\s+(?:to\s+)?(?:monitor|watch|keep))`,
  'convert', 'copy', 'create', 'debug', 'delete', 'deploy', 'diagnose', 'dig', 'download', 'draft',
  'edit', 'examine', 'execute', 'explore', 'extract', 'fetch', 'find', 'fix', 'gather', 'generate',
  String.raw`get(?!\s+back\b)`, 'grab', 'grep', 'handle', 'implement', 'inspect', 'install',
  'investigate', 'kill', 'launch', 'list', 'load', 'locate', String.raw`look(?!\s+forward\b)`,
  String.raw`make(?!\s+sure\s+to\b)`, 'merge', 'modify', 'move', 'open', 'optimi[sz]e', 'patch',
  'prepare', 'proceed', 'profile', 'pull', 'push', 'query', 'read', 'rebase', 'refactor', 'remove',
  'rename', 'replace', 'reproduce', 'restart', 'restore', 'retry', 'revert', 'review', 'rewrite',
  String.raw`run(?!\s+out of\b)`, 'scan', 'search', String.raw`see\s+(?:what|if|whether|how|why|which|where)`, 'send',
  'set', 'start', 'switch', 'tackle', String.raw`(?:take|have)\s+(?:a|another)\s+(?:\w+\s+)?look`,
  'test', 'trace', String.raw`try(?!\s+to\b)`, String.raw`update(?!\s+you\b)`, 'upgrade', 'upload',
  'validate', 'verify', String.raw`work\s+on`, 'write',
];

const ENGLISH_LEAD = new RegExp(
  String.raw`^(?:let me|i(?:'ll| will)|(?:(?:i'm|i am)\s+)?going to)\s+` +
    String.raw`(?:(?:now|just|quickly|first|next|then|also|immediately|go ahead and|go and|try to)\s+){0,3}` +
    String.raw`(?:re-?|double-)?(?:${ACTION_VERBS.join('|')})\b`,
);
const CHINESE_LEAD = /^(?:我(?:这就|马上|先去|来看)|让我先?[看查]|我?(?:这就去|立刻去|正在查))/;

/** Connectives that may precede the lead within its clause: "Now let me ...", "那我这就 ...". */
const CONNECTIVES =
  /^(?:(?:ok|okay|alright|great|good|perfect|sure|now|next|first|then|so|and|but|also|finally)\b\s*|(?:好的?|那么?|现在|接下来|然后|所以|下面|首先|先)\s*)+/;

const CLAUSE_BREAK =
  /[,，;；:：、()（）—–]|\s-+\s|\s(?:and|but|so|then)\s+(?=(?:(?:now|then)\s+)?(?:let me|i'll|i will|i'm|i am|going to)\b)/;

const SENTENCE_BREAK = /\n+|(?<=[。！？])|(?<=(?<!\b(?:e\.g|i\.e|vs))[.!?…]["'”’)\]]*)\s+/;

/**
 * True when a finished step says what it is about to do but called no tool, i.e. the run
 * stopped by accident and should be nudged to carry on.
 */
export function announcedNextStep(
  step: { finishReason?: string; toolCalls?: readonly unknown[]; text?: string } | undefined,
): boolean {
  if (step?.finishReason !== 'stop' || (step.toolCalls?.length ?? 0) > 0) return false;

  // The lookbehind keeps this linear: without it, every position in a long run is a new start.
  const text = (step.text ?? '').replace(/(?<![\s*_~`])[\s*_~`]+$/, '');
  if (/[:：]$/.test(text)) return true;
  if (/[?？]$/.test(text)) return false;

  const sentence = lastSentence(text);
  if (CONDITIONAL_OFFER.test(sentence) || SIGN_OFF.test(sentence)) return false;
  return sentence.split(CLAUSE_BREAK).some(startsWithLead);
}

/** Last sentence that has any words, lowercased and without inline markup. */
function lastSentence(text: string): string {
  const plain = text
    .replace(/[*_~`]/g, '')
    .replace(/[‘’]/g, "'")
    // A wrapped clause still belongs to the same conditional offer or announcement.
    .replace(/([,，;；])[ \t]*\r?\n/g, '$1 ')
    .toLowerCase();
  return plain.split(SENTENCE_BREAK).findLast((part) => /[\p{L}\p{N}]/u.test(part)) ?? '';
}

function startsWithLead(clause: string): boolean {
  const start = clause
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/^\d+[.)、]\s*/, '')
    .replace(CONNECTIVES, '');
  return ENGLISH_LEAD.test(start) || CHINESE_LEAD.test(start);
}
