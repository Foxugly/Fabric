import { parseMarkdown } from './markdown';

describe('parseMarkdown', () => {
  it('splits paragraphs on blank lines and keeps line breaks inside one', () => {
    expect(parseMarkdown('one\ntwo\n\nthree')).toEqual([
      { type: 'p', spans: [{ text: 'one\ntwo' }] },
      { type: 'p', spans: [{ text: 'three' }] },
    ]);
  });

  it('reads headings', () => {
    expect(parseMarkdown('# Title\n### Sub')).toEqual([
      { type: 'h', spans: [{ text: 'Title' }] },
      { type: 'h', spans: [{ text: 'Sub' }] },
    ]);
  });

  it('reads bullet and numbered lists', () => {
    expect(parseMarkdown('- a\n* b\n\n1. c\n2) d')).toEqual([
      { type: 'ul', items: [[{ text: 'a' }], [{ text: 'b' }]] },
      { type: 'ol', items: [[{ text: 'c' }], [{ text: 'd' }]] },
    ]);
  });

  it('keeps a fenced block verbatim with its language', () => {
    expect(parseMarkdown('Voici :\n```python\ndef f():\n    return **x**\n```\nfin')).toEqual([
      { type: 'p', spans: [{ text: 'Voici :' }] },
      { type: 'code', lang: 'python', text: 'def f():\n    return **x**' },
      { type: 'p', spans: [{ text: 'fin' }] },
    ]);
  });

  it('renders an unclosed fence (still streaming) as code to the end', () => {
    expect(parseMarkdown('```\nls -la\ncd')).toEqual([{ type: 'code', lang: '', text: 'ls -la\ncd' }]);
  });

  it('reads bold and inline code spans', () => {
    expect(parseMarkdown('Run `npm test` **now** please')).toEqual([
      {
        type: 'p',
        spans: [
          { text: 'Run ' },
          { text: 'npm test', code: true },
          { text: ' ' },
          { text: 'now', bold: true },
          { text: ' please' },
        ],
      },
    ]);
  });

  it('leaves unmatched markers and HTML as literal text', () => {
    expect(parseMarkdown('a ** b ` c <script>x</script>')).toEqual([
      { type: 'p', spans: [{ text: 'a ** b ` c <script>x</script>' }] },
    ]);
  });

  it('returns nothing for empty text', () => {
    expect(parseMarkdown('')).toEqual([]);
    expect(parseMarkdown('\n\n')).toEqual([]);
  });

  it('accepts Windows line endings', () => {
    expect(parseMarkdown('a\r\n\r\n- b')).toEqual([
      { type: 'p', spans: [{ text: 'a' }] },
      { type: 'ul', items: [[{ text: 'b' }]] },
    ]);
  });
});
