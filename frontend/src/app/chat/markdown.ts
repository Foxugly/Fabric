/**
 * A small markdown reader for Claude's answers. It turns text into blocks that the
 * chat renders through Angular bindings only: no HTML from Claude ever reaches the
 * DOM (Fabric drives the operator's PC, so no innerHTML, no markdown library).
 * Covers what Claude Code writes: paragraphs, headings, lists, bold, inline code
 * and fenced code blocks (an unclosed fence, mid-stream, runs to the end).
 */
export interface Span {
  text: string;
  bold?: true;
  code?: true;
}

export type Block =
  | { type: 'p'; spans: Span[] }
  | { type: 'h'; spans: Span[] }
  | { type: 'ul' | 'ol'; items: Span[][] }
  | { type: 'code'; lang: string; text: string };

const FENCE = /^\s*```\s*([\w+#.-]*)\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const INLINE = /\*\*([^*\n]+?)\*\*|`([^`\n]+)`/g;

export function parseMarkdown(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];

  const flush = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'p', spans: parseInline(paragraph.join('\n')) });
      paragraph = [];
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    const fence = FENCE.exec(line);
    if (fence !== null) {
      flush();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: 'code', lang: fence[1], text: body.join('\n') });
      continue;
    }

    if (line.trim() === '') {
      flush();
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      blocks.push({ type: 'h', spans: parseInline(heading[1].trim()) });
      continue;
    }

    const bullet = BULLET.exec(line);
    const numbered = bullet === null ? NUMBERED.exec(line) : null;
    if (bullet !== null || numbered !== null) {
      flush();
      const type = bullet !== null ? 'ul' : 'ol';
      const item = parseInline(((bullet ?? numbered) as RegExpExecArray)[1]);
      const last = blocks[blocks.length - 1];
      if (last !== undefined && last.type === type) {
        last.items.push(item);
      } else {
        blocks.push({ type, items: [item] });
      }
      continue;
    }

    paragraph.push(line);
  }
  flush();
  return blocks;
}

function parseInline(text: string): Span[] {
  const spans: Span[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > last) {
      spans.push({ text: text.slice(last, start) });
    }
    spans.push(match[1] !== undefined ? { text: match[1], bold: true } : { text: match[2], code: true });
    last = start + match[0].length;
  }
  if (last < text.length) {
    spans.push({ text: text.slice(last) });
  }
  return spans;
}
