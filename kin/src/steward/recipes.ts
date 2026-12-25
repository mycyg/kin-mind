/**
 * Spots sessions worth saving as a reusable workflow. Fully deterministic: signals are counted
 * from the transcript and matched against fixed slots, without any model call.
 */

export interface SessionTurnSignalInput {
  role: 'user' | 'assistant';
  text?: string;
  attachments?: readonly string[];
  toolCalls?: readonly { name: string; ok: boolean; writtenFiles?: readonly string[] }[];
}

/** All lists hold distinct values in order of first appearance. */
export interface SessionSignals {
  userTurns: number;
  /** Built-in tools that succeeded at least once. */
  toolNames: string[];
  /** MCP tools that succeeded at least once. */
  mcpToolNames: string[];
  /** Files written by successful tool calls. */
  filesWritten: string[];
  attachments: string[];
  /** User turns that corrected the assistant. */
  corrections: number;
  /** Number of distinct files the session produced. */
  artifactCount: number;
}

const CORRECTION =
  /\b(?:instead|actually|change it|redo|should be)\b|(?<!对)不对|改成|重新|修正|换成|注意/i;

/** MCP tools carry their server's name: "mcp__github__create_issue", "github:create_issue". */
const MCP_TOOL_NAME = /__|:/;

export function computeSessionSignals(turns: readonly SessionTurnSignalInput[]): SessionSignals {
  const userTurns = turns.filter((turn) => turn.role === 'user');
  const calls = turns.flatMap((turn) => turn.toolCalls ?? []).filter((call) => call.ok);
  const names = distinct(calls.map((call) => call.name));
  const filesWritten = distinct(calls.flatMap((call) => call.writtenFiles ?? []));

  return {
    userTurns: userTurns.length,
    toolNames: names.filter((name) => !MCP_TOOL_NAME.test(name)),
    mcpToolNames: names.filter((name) => MCP_TOOL_NAME.test(name)),
    filesWritten,
    attachments: distinct(turns.flatMap((turn) => turn.attachments ?? [])),
    corrections: userTurns.filter((turn) => CORRECTION.test(turn.text ?? '')).length,
    artifactCount: filesWritten.length,
  };
}

function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export interface RecipeSlot {
  key: string;
  label: string;
  filled: (signals: SessionSignals) => boolean;
}

export interface Recipe {
  id: string;
  title: string;
  description: string;
  slots: readonly RecipeSlot[];
}

export interface RecipeMatch {
  id: string;
  title: string;
  description: string;
  /** Every slot is filled. */
  ready: boolean;
  filledCount: number;
  totalSlots: number;
  slots: Array<{ key: string; label: string; filled: boolean }>;
}

const DOCUMENT = /\.(?:md|mdx|txt|rtf|docx?|odt|pdf|pptx?|key|xlsx?|csv|html?)$/i;
const CODE =
  /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kts?|swift|c|cc|cpp|h|hpp|cs|php|scala|sh|sql|vue|svelte|css|scss)$/i;

/** Matches a whole word of a tool name: "Read", "read_file", "WebSearch", "mcp__docs__search". */
function usedTool(signals: SessionSignals, words: readonly string[]): boolean {
  return [...signals.toolNames, ...signals.mcpToolNames].some((name) => {
    const parts = name
      .replace(/(?<=[a-z\d])(?=[A-Z])/g, ' ')
      .toLowerCase()
      .split(/[^a-z\d]+/);
    // WebSearch and mcp__web__search count as research via "web", not as code searches.
    return parts.some((word) => words.includes(word) && !(word === 'search' && parts.includes('web')));
  });
}

export const RECIPES: readonly Recipe[] = [
  {
    id: 'repeatable-doc-task',
    title: 'Repeatable document task',
    description: 'Turns source material into a document whose format was settled through feedback.',
    slots: [
      { key: 'source', label: 'Source material attached', filled: (s) => s.attachments.length > 0 },
      { key: 'document', label: 'Document written', filled: (s) => s.filesWritten.some((f) => DOCUMENT.test(f)) },
      { key: 'feedback', label: 'Refined by a correction', filled: (s) => s.corrections > 0 },
    ],
  },
  {
    id: 'tool-pipeline',
    title: 'Tool pipeline',
    description: 'Chains a connected service with other tools to produce a file.',
    slots: [
      { key: 'connector', label: 'Connected (MCP) tool used', filled: (s) => s.mcpToolNames.length > 0 },
      {
        key: 'chain',
        label: 'At least three different tools used',
        filled: (s) => s.toolNames.length + s.mcpToolNames.length >= 3,
      },
      { key: 'output', label: 'File produced', filled: (s) => s.artifactCount > 0 },
    ],
  },
  {
    id: 'code-review-workflow',
    title: 'Code review workflow',
    description: 'Reads code, runs checks and applies fixes over several rounds.',
    slots: [
      {
        key: 'inspect',
        label: 'Code read or searched',
        filled: (s) => usedTool(s, ['read', 'grep', 'glob', 'search', 'view', 'diff', 'review']),
      },
      {
        key: 'verify',
        label: 'Command or check run',
        filled: (s) => usedTool(s, ['bash', 'shell', 'exec', 'execute', 'terminal', 'command', 'run', 'test', 'lint']),
      },
      { key: 'fix', label: 'Code file changed', filled: (s) => s.filesWritten.some((f) => CODE.test(f)) },
      { key: 'rounds', label: 'More than one round with the user', filled: (s) => s.userTurns >= 2 },
    ],
  },
  {
    id: 'knowledge-synthesis',
    title: 'Knowledge synthesis',
    description: 'Combines looked-up information with provided material into a written summary.',
    slots: [
      {
        key: 'research',
        label: 'Information looked up',
        filled: (s) => usedTool(s, ['search', 'fetch', 'browse', 'browser', 'query', 'web']),
      },
      { key: 'material', label: 'Material provided', filled: (s) => s.attachments.length > 0 },
      { key: 'summary', label: 'Summary written', filled: (s) => s.filesWritten.some((f) => DOCUMENT.test(f)) },
    ],
  },
];

/** Every recipe with its slots filled in, in `RECIPES` order. */
export function evaluateRecipes(signals: SessionSignals): RecipeMatch[] {
  return RECIPES.map(({ id, title, description, slots: definitions }) => {
    const slots = definitions.map(({ key, label, filled }) => ({ key, label, filled: filled(signals) }));
    const filledCount = slots.filter((slot) => slot.filled).length;
    return { id, title, description, ready: filledCount === slots.length, filledCount, totalSlots: slots.length, slots };
  });
}

/** Only the recipes with every slot filled. */
export function readyRecipes(signals: SessionSignals): RecipeMatch[] {
  return evaluateRecipes(signals).filter((match) => match.ready);
}
