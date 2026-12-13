import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PasteAccumulator,
  backspace,
  codeUnitCursorToGrapheme,
  createEditorState,
  deleteForward,
  deleteWordBack,
  deleteWordForward,
  end,
  graphemeCursorToCodeUnit,
  home,
  insertText,
  killToStart,
  moveCursor,
  replaceEditorText,
  wordLeft,
  wordRight,
} from '../src/commands/repl-editor';
import { ReplHistoryStore } from '../src/utils/repl-history';
import { scheduleResizeRender } from '../src/commands/repl';

const tempDirs: string[] = [];

function tempFile(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, 'history.jsonl');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('repl editor core (#98)', () => {
  it('inserts and deletes by grapheme, never splitting wide/combining/ZWJ clusters', () => {
    const state = createEditorState('a你b');
    expect(state.cursor).toBe(3);
    state.cursor = 1;
    insertText(state, 'X');
    expect(state.text).toBe('aX你b');
    expect(state.cursor).toBe(2);

    const emoji = createEditorState('a👨‍👩‍👧');
    expect(emoji.cursor).toBe(2);
    expect(backspace(emoji)).toBe(true);
    expect(emoji.text).toBe('a');

    const combining = createEditorState('éx');
    expect(backspace(combining)).toBe(true);
    expect(combining.text).toBe('é');
    expect(combining.cursor).toBe(1);

    combining.cursor = 0;
    expect(deleteForward(combining)).toBe(true);
    expect(combining.text).toBe('');
    expect(deleteForward(combining)).toBe(false);
  });

  it('moves, homes, ends, and kills by grapheme', () => {
    const state = createEditorState('a🎉b');
    expect(moveCursor(state, -1)).toBe(true);
    expect(state.cursor).toBe(2);
    expect(moveCursor(state, -99)).toBe(true);
    expect(state.cursor).toBe(0);
    expect(moveCursor(state, -1)).toBe(false);
    end(state);
    expect(state.cursor).toBe(3);
    home(state);
    expect(state.cursor).toBe(0);
    state.cursor = 2;
    expect(killToStart(state)).toBe(true);
    expect(state.text).toBe('b');
    expect(state.cursor).toBe(0);
    expect(killToStart(state)).toBe(false);
  });

  it('word operations skip spaces then the word', () => {
    const state = createEditorState('hello world  ');
    expect(wordLeft(state)).toBe(true);
    expect(state.cursor).toBe(6);
    // At word start, deleteWordBack removes the preceding word + space.
    expect(deleteWordBack(state)).toBe(true);
    expect(state.text).toBe('world  ');
    expect(state.cursor).toBe(0);
    expect(deleteWordBack(state)).toBe(false);

    // From the end: trailing spaces first, then the word.
    const tail = createEditorState('hello world  ');
    expect(deleteWordBack(tail)).toBe(true);
    expect(tail.text).toBe('hello ');

    const fwd = createEditorState('hello world');
    fwd.cursor = 0;
    expect(wordRight(fwd)).toBe(true);
    expect(fwd.cursor).toBe(5);
    expect(deleteWordForward(fwd)).toBe(true);
    expect(fwd.text).toBe('hello');

    const mid = createEditorState('hello world');
    mid.cursor = 5;
    expect(deleteWordForward(mid)).toBe(true);
    expect(mid.text).toBe('hello');
  });

  it('replaces text with cursor at end and converts cursor units', () => {
    const state = createEditorState('old');
    replaceEditorText(state, 'a🎉b');
    expect(state.text).toBe('a🎉b');
    expect(state.cursor).toBe(3);
    expect(graphemeCursorToCodeUnit('a🎉b', 2)).toBe(3);
    expect(codeUnitCursorToGrapheme('a🎉b', 3)).toBe(2);
    expect(codeUnitCursorToGrapheme('a🎉b', 99)).toBe(3);
  });
});

describe('PasteAccumulator (#99)', () => {
  it('passes plain typing and escape/arrow chunks through untouched', () => {
    const acc = new PasteAccumulator();
    expect(acc.feed('hello')).toBeNull();
    expect(acc.feed('\x1b[A')).toBeNull();
    expect(acc.feed('\x1b')).toBeNull();
    expect(acc.feed('\x1bb')).toBeNull();
  });

  it('inserts a whole paste from one chunk, normalizing CRLF and stripping ANSI', () => {
    const acc = new PasteAccumulator();
    expect(acc.feed('\x1b[200~line1\r\n\x1b[31mred\x1b[0m\x1b[201~')).toEqual(['line1\nred']);
    expect(acc.pasting).toBe(false);
  });

  it('handles content and markers split across chunks', () => {
    const acc = new PasteAccumulator();
    expect(acc.feed('\x1b[200~abc')).toEqual([]);
    expect(acc.pasting).toBe(true);
    expect(acc.feed('def\x1b[201~')).toEqual(['abcdef']);

    const splitEnd = new PasteAccumulator();
    expect(splitEnd.feed('\x1b[200~ab\x1b[20')).toEqual([]);
    expect(splitEnd.feed('1~')).toEqual(['ab']);
  });

  it('handles a start marker split across chunks and text around a paste', () => {
    const acc = new PasteAccumulator();
    expect(acc.feed('xy\x1b[20')).toEqual(['xy']);
    expect(acc.feed('0~zz\x1b[201~')).toEqual(['zz']);

    const around = new PasteAccumulator();
    expect(around.feed('pre\x1b[200~in\x1b[201~post')).toEqual(['pre', 'in', 'post']);
  });
});

describe('ReplHistoryStore (#98)', () => {
  it('round-trips entries in order and suppresses consecutive duplicates only', () => {
    const file = tempFile('codethon-history-');
    const store = new ReplHistoryStore(file);
    store.append('first');
    store.append('first');
    store.append('second');
    store.append('first');

    expect(store.entries()).toEqual(['first', 'second', 'first']);
    expect(new ReplHistoryStore(file).load()).toEqual(['first', 'second', 'first']);
  });

  it('redacts secrets before writing and caps by rewriting the tail', () => {
    const file = tempFile('codethon-history-');
    const store = new ReplHistoryStore(file, 3);
    store.append('auth add sk-1234567890abcdef');
    store.append('one');
    store.append('two');
    store.append('three');

    const raw = fs.readFileSync(file, 'utf-8');
    expect(raw).not.toContain('sk-1234567890abcdef');
    expect(store.entries()).toHaveLength(3);
    expect(store.entries()).toEqual(['one', 'two', 'three']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('tolerates corrupt lines and reports them', () => {
    const file = tempFile('codethon-history-');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ ts: 't', cmd: 'good one' }),
        '{not json',
        JSON.stringify({ cmd: 123 }),
        JSON.stringify({ ts: 't', cmd: 'good two' }),
        '',
      ].join('\n'),
      'utf-8',
    );
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const store = new ReplHistoryStore(file);
    expect(store.load()).toEqual(['good one', 'good two']);
    expect(errSpy).toHaveBeenCalled();
  });
});

describe('resize debounce (#100)', () => {
  it('coalesces a resize burst into one re-render with no ESC c reset', () => {
    vi.useFakeTimers();
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => {
      chunks.push(String(chunk));
      return true;
    }) as any);

    scheduleResizeRender();
    scheduleResizeRender();
    scheduleResizeRender();
    scheduleResizeRender();
    scheduleResizeRender();
    expect(chunks).toHaveLength(0);

    vi.advanceTimersByTime(100);
    const joined = chunks.join('');
    expect(joined).not.toContain('\x1bc');
    expect(joined).toContain('╭');
    spy.mockRestore();
  });
});
