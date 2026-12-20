import { describe, expect, it } from 'vitest';
import { completePath, type PathEntry } from '../src/commands/repl-path-completion';

/**
 * File-path Tab completion (pure core): the filesystem listing is injected,
 * so matching/merging rules are testable without touching disk.
 */

const entries: PathEntry[] = [
  { name: 'index.ts', isDir: false },
  { name: 'index.html', isDir: false },
  { name: 'insert.ts', isDir: false },
  { name: 'src', isDir: true },
  { name: 'scripts', isDir: true },
  { name: '.env.example', isDir: false },
];

describe('completePath', () => {
  it('completes a unique file match exactly', () => {
    expect(completePath('inse', entries)).toEqual({ completed: 'insert.ts', candidates: ['insert.ts'] });
  });

  it('completes a unique directory match with a trailing slash', () => {
    expect(completePath('scr', entries)).toEqual({ completed: 'scripts/', candidates: ['scripts'] });
  });

  it('extends to the common prefix when several match', () => {
    // index.ts / index.html / insert.ts share "in" -> common prefix "in"
    const result = completePath('i', entries);
    expect(result.completed).toBe('in');
    expect(result.candidates).toEqual(['index.ts', 'index.html', 'insert.ts']);
  });

  it('keeps the directory part and completes inside it', () => {
    const inside: PathEntry[] = [
      { name: 'main.ts', isDir: false },
      { name: 'helpers', isDir: true },
    ];
    expect(completePath('src/mai', inside)).toEqual({ completed: 'src/main.ts', candidates: ['main.ts'] });
    expect(completePath('src/hel', inside)).toEqual({ completed: 'src/helpers/', candidates: ['helpers'] });
  });

  it('returns no completion when nothing matches', () => {
    expect(completePath('zzz', entries)).toEqual({ candidates: [] });
  });

  it('hides dotfiles unless the partial starts with a dot', () => {
    expect(completePath('', entries).candidates).not.toContain('.env.example');
    expect(completePath('.e', entries).completed).toBe('.env.example');
  });

  it('is a no-op with an empty entry list', () => {
    expect(completePath('src/', [])).toEqual({ candidates: [] });
  });
});
