/**
 * Conversation history helpers: Claude turns are stored on the server
 * (`/api/v1/conversations/`), so the history follows the user from one device
 * to another. PowerShell lines (`!cmd`) are not part of it.
 */
import { Message } from '../models';
import { ChatEntry, EntryState } from './chat-log';

const TITLE_MAX = 80;

/** The history title: the first line of the first message, shortened. */
export function conversationTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (firstLine.length === 0) {
    return 'Conversation';
  }
  return firstLine.length > TITLE_MAX ? `${firstLine.slice(0, TITLE_MAX - 1)}…` : firstLine;
}

const STATES: Record<Message['status'], EntryState> = {
  pending: 'running',
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
};

/** Stored messages as chat bubbles; system and tool messages are not shown. */
export function entriesFromMessages(messages: Message[]): ChatEntry[] {
  const entries: ChatEntry[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      entries.push({ id: message.id, kind: 'user', text: message.content });
    } else if (message.role === 'assistant') {
      const state = STATES[message.status] ?? 'done';
      const error = message.metadata?.['error'];
      entries.push({
        id: message.id,
        kind: 'claude',
        text: message.content,
        state,
        ...(state === 'failed' && typeof error === 'string' && error ? { error } : {}),
      });
    }
  }
  return entries;
}
