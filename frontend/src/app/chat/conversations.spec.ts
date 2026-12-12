import { Message } from '../models';
import { conversationTitle, entriesFromMessages } from './conversations';

function message(partial: Partial<Message>): Message {
  return {
    id: 'm',
    conversation: 'c',
    command_id: null,
    role: 'user',
    content: '',
    status: 'succeeded',
    external_id: '',
    metadata: {},
    created_at: '',
    updated_at: '',
    ...partial,
  };
}

describe('conversationTitle', () => {
  it('keeps the first line of the first message', () => {
    expect(conversationTitle('  Corrige le bug\ndu login  ')).toBe('Corrige le bug');
  });

  it('shortens a long line', () => {
    const title = conversationTitle('a'.repeat(200));
    expect(title.length).toBe(80);
    expect(title.endsWith('…')).toBe(true);
  });

  it('never returns an empty title', () => {
    expect(conversationTitle('   ')).toBe('Conversation');
  });
});

describe('entriesFromMessages', () => {
  it('turns stored messages into chat bubbles, in order', () => {
    const entries = entriesFromMessages([
      message({ id: '1', role: 'user', content: 'Bonjour' }),
      message({ id: '2', role: 'assistant', content: 'Salut', status: 'succeeded' }),
    ]);
    expect(entries).toEqual([
      { id: '1', kind: 'user', text: 'Bonjour' },
      { id: '2', kind: 'claude', text: 'Salut', state: 'done' },
    ]);
  });

  it('shows a failed answer with its error', () => {
    const [entry] = entriesFromMessages([
      message({ id: '3', role: 'assistant', status: 'failed', metadata: { error: 'policy_refused' } }),
    ]);
    expect(entry).toEqual({ id: '3', kind: 'claude', text: '', state: 'failed', error: 'policy_refused' });
  });

  it('keeps an unfinished answer running and skips other roles', () => {
    const entries = entriesFromMessages([
      message({ id: '4', role: 'system', content: 'x' }),
      message({ id: '5', role: 'assistant', status: 'running', content: 'en cours' }),
    ]);
    expect(entries).toEqual([{ id: '5', kind: 'claude', text: 'en cours', state: 'running' }]);
  });
});
