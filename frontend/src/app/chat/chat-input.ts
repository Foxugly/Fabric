export type ChatLine =
  | { kind: 'empty' }
  | { kind: 'claude'; text: string }
  | { kind: 'powershell'; command: string };

/** Everything goes to Claude; `!command` runs one PowerShell command instead. */
export function routeChatLine(line: string): ChatLine {
  const text = line.trim();
  if (text.startsWith('!')) {
    const command = text.slice(1).trim();
    return command.length > 0 ? { kind: 'powershell', command } : { kind: 'empty' };
  }
  return text.length > 0 ? { kind: 'claude', text } : { kind: 'empty' };
}
