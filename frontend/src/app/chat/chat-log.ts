/** What the chat shows, in order. Pure helpers: every change returns a new array. */
export type EntryState = 'running' | 'done' | 'failed' | 'cancelled';

/** What Claude is busy with while no text flows: a tool (by name), or thinking. */
export interface ClaudeActivity {
  kind: 'tool' | 'thinking';
  name: string;
}

export type ChatEntry =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'claude'; text: string; state: EntryState; error?: string; activity?: ClaudeActivity }
  | {
      id: string;
      kind: 'shell';
      command: string;
      output: string;
      /** PowerShell's error stream, shown apart (in red). */
      stderr?: string;
      state: EntryState;
      exitCode?: number;
      error?: string;
    }
  | {
      id: string;
      kind: 'permission';
      requestId: string;
      tool: string;
      hint: string;
      decision: 'pending' | 'allowed' | 'denied' | 'expired';
      reason?: string;
    }
  | { id: string; kind: 'notice'; text: string };

/** Under the terminal prefix so AuthService.clearSession wipes it too (F-M1). */
export const CHAT_LOG_STORAGE_KEY = 'fabric.terminal.chat';
export const CHAT_LOG_MAX_ENTRIES = 200;
export const CHAT_LOG_MAX_CHARS = 120_000;
const TRIM_MARKER = '[…]\n';

export function newEntryId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Streams a delta into a Claude bubble or a PowerShell block (`stderr` goes to
 * the block's error part); a huge one keeps its tail.
 */
export function appendText(
  log: ChatEntry[],
  id: string,
  delta: string,
  stream: 'stdout' | 'stderr' = 'stdout',
): ChatEntry[] {
  return log.map((entry) => {
    if (entry.id !== id) {
      return entry;
    }
    if (entry.kind === 'claude') {
      return { ...entry, text: keepTail(entry.text + delta, CHAT_LOG_MAX_CHARS) };
    }
    if (entry.kind === 'shell') {
      return stream === 'stderr'
        ? { ...entry, stderr: keepTail((entry.stderr ?? '') + delta, CHAT_LOG_MAX_CHARS) }
        : { ...entry, output: keepTail(entry.output + delta, CHAT_LOG_MAX_CHARS) };
    }
    return entry;
  });
}

const ACTIVITY_NAME_MAX = 64;

/** The activity an agent `activity` progress event announces, or null for any other event. */
export function readActivity(payload: Record<string, unknown>): ClaudeActivity | null {
  if (payload['event'] !== 'activity') {
    return null;
  }
  const kind = payload['kind'];
  if (kind !== 'tool' && kind !== 'thinking') {
    return null;
  }
  const name = typeof payload['name'] === 'string' ? payload['name'].slice(0, ACTIVITY_NAME_MAX) : '';
  return { kind, name };
}

/** Shows (or, with null, clears) the activity line of a Claude bubble. */
export function setActivity(log: ChatEntry[], id: string, activity: ClaudeActivity | null): ChatEntry[] {
  return log.map((entry) => {
    if (entry.id !== id || entry.kind !== 'claude') {
      return entry;
    }
    if (activity === null) {
      if (entry.activity === undefined) {
        return entry;
      }
      const { activity: _cleared, ...rest } = entry;
      return rest;
    }
    return { ...entry, activity };
  });
}

/**
 * After a reload, only the restored command (`followedId`) can still finish its
 * entry: every other `running` entry is interrupted. With no command to follow,
 * pending permission cards are dead too.
 */
export function interruptStale(log: ChatEntry[], followedId: string | null): ChatEntry[] {
  return log.map((entry) => {
    if ((entry.kind === 'claude' || entry.kind === 'shell') && entry.state === 'running' && entry.id !== followedId) {
      return { ...entry, state: 'cancelled' as const };
    }
    if (followedId === null && entry.kind === 'permission' && entry.decision === 'pending') {
      return { ...entry, decision: 'expired' as const };
    }
    return entry;
  });
}

/**
 * Shows a permission card. Claude asks one question at a time, so any older card
 * still pending is stale: it is expired, never left with live buttons. A request
 * already shown (replayed after a reload) is not added twice.
 */
export function openPermission(
  log: ChatEntry[],
  card: Extract<ChatEntry, { kind: 'permission' }>,
): ChatEntry[] {
  if (log.some((entry) => entry.kind === 'permission' && entry.requestId === card.requestId)) {
    return log;
  }
  const expired = log.map((entry) =>
    entry.kind === 'permission' && entry.decision === 'pending' ? { ...entry, decision: 'expired' as const } : entry,
  );
  return [...expired, card];
}

export function updateEntry(log: ChatEntry[], id: string, patch: Partial<ChatEntry>): ChatEntry[] {
  return log.map((entry) => (entry.id === id ? ({ ...entry, ...patch } as ChatEntry) : entry));
}

function size(entry: ChatEntry): number {
  switch (entry.kind) {
    case 'shell':
      return entry.command.length + entry.output.length + (entry.stderr?.length ?? 0);
    case 'permission':
      return entry.hint.length;
    default:
      return entry.text.length;
  }
}

function keepTail(text: string, max: number): string {
  return text.length <= max ? text : TRIM_MARKER + text.slice(-max);
}

/** Keeps the conversation bounded: oldest entries go first, a lone giant keeps its tail. */
export function capLog(
  log: ChatEntry[],
  maxEntries = CHAT_LOG_MAX_ENTRIES,
  maxChars = CHAT_LOG_MAX_CHARS,
): ChatEntry[] {
  let kept = log.slice(-maxEntries);
  let total = kept.reduce((sum, entry) => sum + size(entry), 0);
  while (kept.length > 1 && total > maxChars) {
    total -= size(kept[0]);
    kept = kept.slice(1);
  }
  if (kept.length === 1 && total > maxChars) {
    const only = kept[0];
    if (only.kind === 'shell') {
      kept = [{ ...only, output: keepTail(only.output, maxChars) }];
    } else if (only.kind === 'claude' || only.kind === 'user' || only.kind === 'notice') {
      kept = [{ ...only, text: keepTail(only.text, maxChars) }];
    }
  }
  return kept;
}

const isString = (value: unknown): value is string => typeof value === 'string';

function isActivity(value: unknown): value is ClaudeActivity {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const a = value as Record<string, unknown>;
  return (a['kind'] === 'tool' || a['kind'] === 'thinking') && isString(a['name']);
}

function isEntry(value: unknown): value is ChatEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const e = value as Record<string, unknown>;
  if (!isString(e['id'])) {
    return false;
  }
  switch (e['kind']) {
    case 'user':
    case 'notice':
      return isString(e['text']);
    case 'claude':
      return isString(e['text']) && isString(e['state']) && (e['activity'] === undefined || isActivity(e['activity']));
    case 'shell':
      return (
        isString(e['command']) &&
        isString(e['output']) &&
        isString(e['state']) &&
        (e['stderr'] === undefined || isString(e['stderr']))
      );
    case 'permission':
      return isString(e['requestId']) && isString(e['tool']) && isString(e['hint']) && isString(e['decision']);
    default:
      return false;
  }
}

/** Reads the stored conversation; anything unreadable is dropped, never thrown. */
export function loadLog(raw: string | null): ChatEntry[] {
  if (raw === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}
