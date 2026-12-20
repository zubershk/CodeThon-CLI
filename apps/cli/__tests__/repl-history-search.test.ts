import { describe, expect, it } from 'vitest';
import { createReverseSearchState, searchBackward } from '../src/commands/repl-history-search';

/**
 * Ctrl+R reverse history search (pure core): find the newest history entry
 * containing the query, case-insensitively, searching strictly older than a
 * bound so repeated Ctrl+R walks backwards.
 */

const history = ['npm test', 'git status', 'npm run build', 'git commit -m "x"', 'NPM install'];

describe('searchBackward', () => {
  it('returns null for empty history', () => {
    expect(searchBackward([], 'npm')).toBeNull();
  });

  it('empty query matches the newest entry', () => {
    expect(searchBackward(history, '')).toBe(history.length - 1);
  });

  it('matches case-insensitively, newest first', () => {
    expect(searchBackward(history, 'npm')).toBe(4); // 'NPM install'
    expect(searchBackward(history, 'npm', 4)).toBe(2); // 'npm run build'
    expect(searchBackward(history, 'npm', 2)).toBe(0); // 'npm test'
    expect(searchBackward(history, 'npm', 0)).toBeNull(); // nothing older
  });

  it('skips non-matching entries', () => {
    expect(searchBackward(history, 'git')).toBe(3);
    expect(searchBackward(history, 'git', 3)).toBe(1);
    expect(searchBackward(history, 'git', 1)).toBeNull();
  });

  it('returns null when nothing matches', () => {
    expect(searchBackward(history, 'zzz')).toBeNull();
  });

  it('clamps a from bound beyond the history length', () => {
    expect(searchBackward(history, 'npm', 999)).toBe(4);
  });

  it('createReverseSearchState starts inactive and empty', () => {
    expect(createReverseSearchState()).toEqual({ active: false, query: '', matchIndex: null });
  });
});
