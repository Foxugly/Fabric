import { TERMINAL_STORAGE_PREFIX } from '../services/auth.service';
import {
  CHAT_LOG_MAX_CHARS,
  CHAT_LOG_STORAGE_KEY,
  ChatEntry,
  appendText,
  capLog,
  interruptStale,
  loadLog,
  openPermission,
  readActivity,
  setActivity,
  updateEntry,
} from './chat-log';
import { routeChatLine } from './chat-input';

const claude = (id: string, text: string): ChatEntry => ({ id, kind: 'claude', text, state: 'running' });

describe('chat log', () => {
  it('is stored under the prefix the sign-out wipes', () => {
    expect(CHAT_LOG_STORAGE_KEY.startsWith(TERMINAL_STORAGE_PREFIX)).toBe(true);
  });

  it('appends a delta to a Claude bubble and to a shell block', () => {
    const log: ChatEntry[] = [
      claude('a', 'Hel'),
      { id: 'b', kind: 'shell', command: 'dir', output: 'x', state: 'running' },
    ];
    const next = appendText(appendText(log, 'a', 'lo'), 'b', 'y');
    expect(next[0]).toEqual(claude('a', 'Hello'));
    expect(next[1]).toMatchObject({ output: 'xy' });
    expect(log[0]).toEqual(claude('a', 'Hel'));
  });

  it('keeps only the tail of an entry that streams past the cap', () => {
    const [entry] = appendText([claude('a', 'x'.repeat(CHAT_LOG_MAX_CHARS))], 'a', 'END');
    expect(entry.kind === 'claude' && entry.text.endsWith('END')).toBe(true);
    expect(entry.kind === 'claude' && entry.text.length).toBeLessThanOrEqual(CHAT_LOG_MAX_CHARS + 10);
  });

  it('marks as interrupted every running entry but the one still followed', () => {
    const log: ChatEntry[] = [
      claude('a', 'x'),
      { id: 'b', kind: 'shell', command: 'dir', output: '', state: 'running' },
      claude('c', 'y'),
      { id: 'd', kind: 'claude', text: 'z', state: 'done' },
      { id: 'p', kind: 'permission', requestId: 'r', tool: 'Bash', hint: '', decision: 'pending' },
    ];
    const next = interruptStale(log, 'c');
    expect(next.map((e) => ('state' in e ? e.state : e.kind === 'permission' ? e.decision : ''))).toEqual([
      'cancelled',
      'cancelled',
      'running',
      'done',
      'pending',
    ]);
    const all = interruptStale(log, null);
    expect(all.map((e) => ('state' in e ? e.state : e.kind === 'permission' ? e.decision : ''))).toEqual([
      'cancelled',
      'cancelled',
      'cancelled',
      'done',
      'expired',
    ]);
  });

  it('keeps PowerShell errors apart from the normal output', () => {
    const log: ChatEntry[] = [{ id: 'b', kind: 'shell', command: 'dir', output: '', state: 'running' }];
    const next = appendText(appendText(appendText(log, 'b', 'ok\n'), 'b', 'boom', 'stderr'), 'b', '!', 'stderr');
    expect(next[0]).toMatchObject({ output: 'ok\n', stderr: 'boom!' });
  });

  it('loads a stored PowerShell block with or without errors', () => {
    const raw = JSON.stringify([
      { id: 'a', kind: 'shell', command: 'x', output: '', state: 'done' },
      { id: 'b', kind: 'shell', command: 'x', output: '', stderr: 'e', state: 'done' },
      { id: 'c', kind: 'shell', command: 'x', output: '', stderr: 3, state: 'done' },
    ]);
    expect(loadLog(raw).map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('ignores a delta for an unknown entry', () => {
    const log = [claude('a', 'x')];
    expect(appendText(log, 'zz', 'y')).toEqual(log);
  });

  it('opens a permission card and expires any older pending one', () => {
    const log: ChatEntry[] = [
      { id: 'p1', kind: 'permission', requestId: 'old', tool: 'Bash', hint: '', decision: 'pending' },
      { id: 'p0', kind: 'permission', requestId: 'done', tool: 'Bash', hint: '', decision: 'allowed' },
    ];
    const next = openPermission(log, { id: 'p2', kind: 'permission', requestId: 'new', tool: 'Write', hint: 'x', decision: 'pending' });
    expect(next.map((e) => (e.kind === 'permission' ? `${e.requestId}:${e.decision}` : e.id))).toEqual([
      'old:expired',
      'done:allowed',
      'new:pending',
    ]);
  });

  it('does not reopen a request already shown', () => {
    const card: ChatEntry = { id: 'p1', kind: 'permission', requestId: 'r', tool: 'Bash', hint: '', decision: 'pending' };
    expect(openPermission([card], { ...card, id: 'p9' })).toEqual([card]);
  });

  it('patches one entry', () => {
    const next = updateEntry([claude('a', 'x'), claude('b', 'y')], 'b', { state: 'done' });
    expect(next[1]).toMatchObject({ id: 'b', state: 'done', text: 'y' });
    expect(next[0]).toMatchObject({ state: 'running' });
  });

  it('drops the oldest entries past the entry cap', () => {
    const log = Array.from({ length: 5 }, (_, i) => claude(String(i), 'x'));
    expect(capLog(log, 3, 1000).map((e) => e.id)).toEqual(['2', '3', '4']);
  });

  it('drops the oldest entries past the character cap', () => {
    const log = [claude('a', 'x'.repeat(60)), claude('b', 'y'.repeat(60))];
    expect(capLog(log, 10, 100).map((e) => e.id)).toEqual(['b']);
  });

  it('keeps the tail of a single entry larger than the cap', () => {
    const [only] = capLog([claude('a', 'a'.repeat(50) + 'END')], 10, 20);
    expect(only.kind === 'claude' && only.text.endsWith('END')).toBe(true);
    expect(only.kind === 'claude' && only.text.length <= 40).toBe(true);
  });

  it('loads a stored log and drops malformed entries', () => {
    const raw = JSON.stringify([
      claude('a', 'ok'),
      { id: 'b', kind: 'user' },
      { kind: 'notice', text: 'no id' },
      { id: 'c', kind: 'alien', text: 'x' },
      { id: 'd', kind: 'user', text: 'hi' },
    ]);
    expect(loadLog(raw).map((e) => e.id)).toEqual(['a', 'd']);
  });

  it('starts empty on missing or corrupt storage', () => {
    expect(loadLog(null)).toEqual([]);
    expect(loadLog('{not json')).toEqual([]);
    expect(loadLog('{"a":1}')).toEqual([]);
  });
});

describe('routeChatLine', () => {
  it('sends plain text to Claude', () => {
    expect(routeChatLine('  tu es là ?\n')).toEqual({ kind: 'claude', text: 'tu es là ?' });
  });

  it('runs !command in PowerShell', () => {
    expect(routeChatLine('! git status ')).toEqual({ kind: 'powershell', command: 'git status' });
  });

  it('treats blank input and a lone ! as nothing', () => {
    expect(routeChatLine('   ')).toEqual({ kind: 'empty' });
    expect(routeChatLine('!  ')).toEqual({ kind: 'empty' });
  });
});

describe('Claude activity', () => {
  it('reads a tool or thinking activity event, and nothing else', () => {
    expect(readActivity({ event: 'activity', kind: 'tool', name: 'Bash' })).toEqual({ kind: 'tool', name: 'Bash' });
    expect(readActivity({ event: 'activity', kind: 'thinking' })).toEqual({ kind: 'thinking', name: '' });
    expect(readActivity({ event: 'activity', kind: 'other' })).toBeNull();
    expect(readActivity({ event: 'message.delta', delta: 'x' })).toBeNull();
    expect(readActivity({ event: 'activity', kind: 'tool', name: 'x'.repeat(200) })?.name.length).toBe(64);
  });

  it('sets then clears the activity of a Claude bubble only', () => {
    const log: ChatEntry[] = [claude('a', ''), { id: 'u', kind: 'user', text: 'q' }];
    const busy = setActivity(log, 'a', { kind: 'tool', name: 'Bash' });
    expect(busy[0]).toEqual({ id: 'a', kind: 'claude', text: '', state: 'running', activity: { kind: 'tool', name: 'Bash' } });
    expect(setActivity(busy, 'u', { kind: 'thinking', name: '' })[1]).toEqual(log[1]);
    expect(setActivity(busy, 'a', null)[0]).toEqual(claude('a', ''));
  });

  it('keeps a stored activity when the log is reloaded', () => {
    const log: ChatEntry[] = [{ id: 'a', kind: 'claude', text: '', state: 'running', activity: { kind: 'tool', name: 'Read' } }];
    expect(loadLog(JSON.stringify(log))).toEqual(log);
  });
});
