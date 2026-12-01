/**
 * Turn-discipline guard (domain, pure).
 *
 * A model can spend a whole turn reading: it opens files it already
 * opened, greps for things it already grepped, and never writes. Every
 * one of those calls is individually reasonable, so nothing in the
 * request stream looks wrong — but the turn makes no progress, and the
 * user is left waiting for an edit that never comes.
 *
 * This module reads the tool calls a turn has already made and says when
 * that turn is stalling. Two patterns are detected:
 *
 *  1. EXPLORE STALL — a run of read-only calls (inspecting files,
 *     searching, listing) with no write among them. A write ends the
 *     run: reading the files around an edit is how you verify, not how
 *     you stall.
 *  2. REPEAT STALL — the SAME call made again and again: the same tool
 *     with the same arguments. The answer to the same question does not
 *     change, so the turn is going in circles. Calls are compared by
 *     tool name AND arguments, so three greps with different patterns
 *     are three different questions and count as normal work.
 *
 * Tool names are matched by token, not by substring: the host namespaces
 * and camelCases them (`view_file`, `readFile`, `semantic_search`), and a
 * substring match would call `catalog` a read because it contains "cat".
 * A token is a run of alphanumerics, with camelCase split into words.
 */

/** Reads in a row before the turn counts as stalled. */
export const DEFAULT_EXPLORE_STALL_THRESHOLD = 8;
/** Identical calls in one turn before the turn counts as stalled. */
export const DEFAULT_REPEAT_STALL_THRESHOLD = 3;

/** Tokens that mark a call as reading rather than changing. */
const READ_TOKENS = new Set([
  'view',
  'read',
  'grep',
  'glob',
  'search',
  'find',
  'list',
  'ls',
  'cat',
  'diff',
  'show',
  'inspect',
  'preview',
  'usage',
  'usages',
  'problem',
  'problems',
  'session',
  'status',
  'lookup',
]);

/** Tokens that mark a call as changing something. */
const WRITE_TOKENS = new Set([
  'edit',
  'write',
  'create',
  'patch',
  'apply',
  'replace',
  'delete',
  'insert',
  'remove',
  'rename',
  'move',
  'commit',
  'format',
  'save',
  'install',
]);

/**
 * Dispatches to a sub-agent: not a read of the repo, not a change to
 * it. `write_agent` carries a write token, so it is excluded by name
 * before the token rules run.
 */
const DELEGATE_NAMES = new Set(['task', 'write_agent', 'subagent', 'minimax_subagent']);

/** One tool call a turn has already made. */
export interface TurnToolCall {
  /** The tool's name, as the host named it. */
  readonly name: string;
  /** The call's arguments, as the host passed them. */
  readonly input?: unknown;
}

/**
 * Split a tool name into lowercase words: separators are dropped and
 * camelCase is split, so `readFile` and `read_file` both yield `read`.
 */
export function toolNameTokens(name: string): ReadonlyArray<string> {
  const words: string[] = [];
  for (const segment of name.split(/[^A-Za-z0-9]+/)) {
    if (segment.length === 0) continue;
    const parts = segment
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(' ');
    for (const part of parts) {
      if (part.length > 0) words.push(part);
    }
  }
  return words;
}

/**
 * True when the tool name marks a call that only looks at the repo.
 *
 * A name that marks a write wins over one that marks a read: a
 * "preview_edit" tool changes nothing, but it is aimed at a change, so
 * it is not evidence of a stall.
 */
export function isReadTool(name: string): boolean {
  const lower = name.toLowerCase();
  if (DELEGATE_NAMES.has(lower)) return false;
  const tokens = toolNameTokens(name);
  if (tokens.some((token) => WRITE_TOKENS.has(token))) return false;
  return tokens.some((token) => READ_TOKENS.has(token));
}

/** True when the tool name marks a call that changes the repo. */
export function isWriteTool(name: string): boolean {
  const lower = name.toLowerCase();
  if (DELEGATE_NAMES.has(lower)) return false;
  return toolNameTokens(name).some((token) => WRITE_TOKENS.has(token));
}

export interface TurnDisciplineOptions {
  /** Reads in a row before the turn is stalled. Defaults to 8. */
  readonly exploreStallThreshold?: number;
  /** Identical calls in a turn before the turn is stalled. Defaults to 3. */
  readonly repeatStallThreshold?: number;
}

export interface TurnDisciplineVerdict {
  /** True when the turn is reading or repeating instead of working. */
  readonly stalled: boolean;
  /** What the model is told to do instead, when stalled. */
  readonly directive?: string;
  /** The call made over and over, when the repeat pattern tripped. */
  readonly repeatedCall?: string;
  /** The number of reads in a row with no write among them. */
  readonly readRun: number;
}

/**
 * The identity of a call: its name and its arguments. Two calls with the
 * same identity are the same question asked twice.
 */
function callIdentity(call: TurnToolCall): string {
  const name = call.name.toLowerCase();
  if (call.input === undefined) return name;
  let args: string;
  try {
    args = JSON.stringify(call.input) ?? '';
  } catch {
    args = '[unserializable]';
  }
  return `${name} ${args}`;
}

/**
 * Decide whether the tool calls a turn has already made add up a
 * stall, and say what to do about it.
 *
 * The read run is counted from the last write forward: a turn that
 * reads, edits, and reads again is making progress, and only the
 * reads after the last write count against it.
 */
export function assessTurnDiscipline(
  calls: ReadonlyArray<TurnToolCall>,
  options?: TurnDisciplineOptions,
): TurnDisciplineVerdict {
  const exploreThreshold = options?.exploreStallThreshold ?? DEFAULT_EXPLORE_STALL_THRESHOLD;
  const repeatThreshold = options?.repeatStallThreshold ?? DEFAULT_REPEAT_STALL_THRESHOLD;

  const identities = new Map<string, number>();
  let readRun = 0;
  for (const call of calls) {
    const name = call.name.toLowerCase();
    if (isWriteTool(name)) {
      readRun = 0;
      identities.clear();
      continue;
    }
    if (isReadTool(name)) {
      readRun += 1;
      continue;
    }
    const identity = callIdentity(call);
    identities.set(identity, (identities.get(identity) ?? 0) + 1);
  }

  let repeatedIdentity: string | undefined;
  let repeatedCount = 0;
  for (const [identity, count] of identities) {
    if (count > repeatedCount) {
      repeatedCount = count;
      repeatedIdentity = identity;
    }
  }

  if (repeatedIdentity !== undefined && repeatedCount >= repeatThreshold) {
    const label = repeatedIdentity.split(' ')[0] ?? repeatedIdentity;
    return {
      stalled: true,
      repeatedCall: repeatedIdentity,
      readRun,
      directive:
        `You have made the same \`${label}\` call ${String(repeatedCount)} times in this turn, ` +
        'with the same arguments. The answer will not change. Either act on what you already ' +
        'have — make the edit, run the check, answer the question — or state the one thing ' +
        'you are still missing.',
    };
  }

  if (readRun >= exploreThreshold) {
    return {
      stalled: true,
      readRun,
      directive:
        `You have read ${String(readRun)} files in a row in this turn without changing ` +
        'anything. Stop exploring. Make the edit the task asks for, or answer the question ' +
        'with what you have already read.',
    };
  }

  return { stalled: false, readRun };
}
