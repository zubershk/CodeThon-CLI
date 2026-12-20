import { describe, expect, it } from 'vitest';
import { setTerminalTitle, titleSequence } from '../src/ui/terminal-title';

/**
 * Terminal title updates (OSC 0): the tab/title bar shows what ct is doing,
 * so a long run is visible while the terminal is in the background.
 */

describe('titleSequence', () => {
  it('wraps the title in an OSC 0 sequence terminated by BEL', () => {
    expect(titleSequence('ct execute')).toBe('\x1b]0;ct execute\x07');
  });

  it('strips control characters so a goal cannot inject terminal escapes', () => {
    expect(titleSequence('ct \x1b]0;pwned\x07 execute')).toBe('\x1b]0;ct ]0;pwned execute\x07');
    expect(titleSequence('a\nb\tc')).toBe('\x1b]0;a b c\x07');
  });

  it('truncates long titles (tab bars are narrow)', () => {
    const seq = titleSequence('x'.repeat(300));
    expect(seq.length).toBeLessThan(140);
    expect(seq.endsWith('\x07')).toBe(true);
  });

  it('falls back to the plain app name for an empty title', () => {
    expect(titleSequence('   ')).toBe('\x1b]0;ct\x07');
  });
});

describe('setTerminalTitle', () => {
  it('writes nothing when stdout is not a TTY', () => {
    const writes: string[] = [];
    const stream = { isTTY: false, write: (s: string) => writes.push(s) };
    setTerminalTitle('ct execute', stream as unknown as NodeJS.WriteStream);
    expect(writes).toEqual([]);
  });

  it('writes the sequence on a TTY', () => {
    const writes: string[] = [];
    const stream = { isTTY: true, write: (s: string) => writes.push(s) };
    setTerminalTitle('ct execute', stream as unknown as NodeJS.WriteStream);
    expect(writes).toEqual(['\x1b]0;ct execute\x07']);
  });
});
