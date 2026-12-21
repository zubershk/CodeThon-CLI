import { describe, expect, it } from 'vitest';
import { firstClipboardLine, sanitizePastedInput } from '../src/utils/prompt';

describe('sanitizePastedInput (#294)', () => {
  it('strips bracketed paste markers', () => {
    expect(sanitizePastedInput('\x1b[200~nvapi-abc123\x1b[201~')).toBe('nvapi-abc123');
  });

  it('strips ANSI sequences around the pasted key', () => {
    expect(sanitizePastedInput('\x1b[31mnvapi\x1b[0m-abc')).toBe('nvapi-abc');
  });

  it('keeps plain text and line terminators intact', () => {
    expect(sanitizePastedInput('nvapi-abc\r\n')).toBe('nvapi-abc\r\n');
  });

  it('keeps a bracketed paste ending with CRLF intact after the key', () => {
    const cleaned = sanitizePastedInput('\x1b[200~nvapi-key\x1b[201~\r\n');
    expect(cleaned).toBe('nvapi-key\r\n');
    expect(cleaned.indexOf('\r')).toBe('nvapi-key'.length);
  });
});

describe('firstClipboardLine (#294)', () => {
  it('picks the first non-empty line and trims it', () => {
    expect(firstClipboardLine('\n  nvapi-abc  \nsecond')).toBe('nvapi-abc');
  });

  it('returns empty for empty or whitespace clipboards', () => {
    expect(firstClipboardLine('')).toBe('');
    expect(firstClipboardLine(' \n\t\n')).toBe('');
  });
});
