import { buildPromptLayout, padByDisplayWidth, segmentGraphemes, sliceByDisplayWidth, stringWidth, stripAnsi, truncateText, wrapText } from '../src/ui/terminal-text';

describe('terminal-text', () => {
  it('strips ANSI escape sequences', () => {
    expect(stripAnsi('\x1b[31mhello\x1b[0m')).toBe('hello');
  });

  it('truncates long text with ellipsis', () => {
    expect(truncateText('abcdefgh', 5)).toBe('abcd…');
    expect(truncateText('abc', 5)).toBe('abc');
  });

  it('wraps text to the requested width', () => {
    expect(wrapText('hello world from codethon', 10)).toEqual([
      'hello',
      'world from',
      'codethon',
    ]);
  });

  it('computes prompt layout for wrapped input', () => {
    const layout = buildPromptLayout('1234567890abcd', 14, 12, 4);
    expect(layout.lines).toEqual(['12345678', '90abcd']);
    expect(layout.cursorRow).toBe(1);
    expect(layout.cursorCol).toBe(6);
  });

  it('respects explicit newlines in prompt layout', () => {
    const layout = buildPromptLayout('abc\ndef', 7, 20, 4);
    expect(layout.lines).toEqual(['abc', 'def']);
    expect(layout.cursorRow).toBe(1);
    expect(layout.cursorCol).toBe(3);
  });

  it('measures display width by grapheme, not code units', () => {
    expect(stringWidth('hello')).toBe(5);
    expect(stringWidth('你好')).toBe(4);
    expect(stringWidth('é')).toBe(1);
    expect(stringWidth('👨‍👩‍👧')).toBe(2);
    expect(stringWidth('🇺🇸')).toBe(2);
    expect(stringWidth('a🎉b')).toBe(4);
    expect(stringWidth('\x1b[31mhello\x1b[0m')).toBe(5);
  });

  it('slices by display width without splitting graphemes', () => {
    expect(sliceByDisplayWidth('你好世界', 4)).toBe('你好');
    expect(sliceByDisplayWidth('a你b', 2)).toBe('a');
    expect(sliceByDisplayWidth('👨‍👩‍👧x', 2)).toBe('👨‍👩‍👧');
    expect(padByDisplayWidth('你好', 6)).toBe('你好  ');
    expect(stringWidth(padByDisplayWidth('你好', 6))).toBe(6);
  });

  it('truncates wide text by cells and never emits lone surrogates', () => {
    expect(truncateText('你好世界你好', 5)).toBe('你好…');
    const out = truncateText('a👨‍👩‍👧b🇺🇸cdef', 5);
    expect(stringWidth(out)).toBeLessThanOrEqual(5);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
    expect(segmentGraphemes('👨‍👩‍👧')).toHaveLength(1);
  });

  it('wraps wide text by display width', () => {
    expect(wrapText('你好 世界 你好', 4)).toEqual(['你好', '世界', '你好']);
  });

  it('places the prompt cursor by grapheme index after wide characters', () => {
    // safeWidth floors at 8, so row-0 capacity is 8 - promptWidth(4) = 4 cells.
    const layout = buildPromptLayout('你好世界', 1, 6, 4);
    expect(layout.lines).toEqual(['你好', '世界']);
    expect(layout.cursorRow).toBe(0);
    expect(layout.cursorCol).toBe(6);
  });
});
