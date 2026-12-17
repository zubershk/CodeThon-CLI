import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_KEYBINDS,
  KEYBIND_ACTIONS,
  actionForKeypress,
  chordKey,
  formatChord,
  formatChordDisplay,
  loadConfiguredKeybinds,
  normalizeKeypress,
  parseChord,
  resolveKeybinds,
} from '../src/commands/repl-keybinds';
import { configureReplKeybinds, handleKeypress, setReplKeybinds } from '../src/commands/repl';
import { FakeTerminal, tick } from './helpers/fake-terminal';

const quiet = () => undefined;

function resolvedWith(keybinds: Record<string, unknown>, warn: (m: string) => void = quiet) {
  return resolveKeybinds({ keybinds }, warn);
}

describe('parseChord (#164)', () => {
  it('parses canonical chords in any modifier order/case', () => {
    expect(parseChord('ctrl+k')).toEqual({ ctrl: true, meta: false, shift: false, name: 'k' });
    expect(parseChord('Alt+B')).toEqual({ ctrl: false, meta: true, shift: false, name: 'b' });
    expect(parseChord('shift+enter')).toEqual({ ctrl: false, meta: false, shift: true, name: 'return' });
    expect(parseChord('ctrl+alt+delete')).toEqual({ ctrl: true, meta: true, shift: false, name: 'delete' });
    expect(parseChord(' ctrl + w ')).toEqual({ ctrl: true, meta: false, shift: false, name: 'w' });
  });

  it('accepts modifier and key aliases', () => {
    expect(parseChord('control+k')).toEqual(parseChord('ctrl+k'));
    expect(parseChord('meta+b')).toEqual(parseChord('alt+b'));
    expect(parseChord('option+b')).toEqual(parseChord('alt+b'));
    expect(parseChord('shift+return')).toEqual(parseChord('shift+enter'));
    expect(parseChord('alt+esc')).toEqual(parseChord('alt+escape'));
  });

  it('rejects malformed, modifier-less, and unknown chords', () => {
    for (const bad of ['', '   ', 'k', 'ctrl+', 'ctrl++k', 'ctrl+ctrl+k', 'hyper+k', 'ctrl+unknownkey', 'alt+']) {
      expect(parseChord(bad), bad).toBeUndefined();
    }
    expect(parseChord(42)).toBeUndefined();
    expect(parseChord(null)).toBeUndefined();
    expect(parseChord(undefined)).toBeUndefined();
    expect(parseChord(['ctrl+k'])).toBeUndefined();
  });

  it('round-trips every default descriptor through formatChord', () => {
    for (const action of KEYBIND_ACTIONS) {
      for (const descriptor of DEFAULT_KEYBINDS[action]) {
        const parsed = parseChord(descriptor);
        expect(parsed, `${action}: ${descriptor}`).toBeDefined();
        expect(formatChord(parsed!)).toBe(descriptor);
      }
    }
  });

  it('formats display labels', () => {
    expect(formatChordDisplay(parseChord('ctrl+k')!)).toBe('Ctrl+K');
    expect(formatChordDisplay(parseChord('alt+backspace')!)).toBe('Alt+Backspace');
    expect(formatChordDisplay(parseChord('shift+enter')!)).toBe('Shift+Enter');
    expect(formatChordDisplay(parseChord('ctrl+alt+delete')!)).toBe('Ctrl+Alt+Delete');
  });
});

describe('normalizeKeypress (#164)', () => {
  it('normalizes readline shapes (Windows Terminal and Unix raw mode)', () => {
    expect(normalizeKeypress({ name: 'b', meta: true })).toEqual(parseChord('alt+b'));
    expect(normalizeKeypress({ name: 'return', shift: true })).toEqual(parseChord('shift+enter'));
    expect(normalizeKeypress({ name: 'enter', shift: true })).toEqual(parseChord('shift+enter'));
    expect(normalizeKeypress({ name: 'backspace', meta: true })).toEqual(parseChord('alt+backspace'));
    expect(normalizeKeypress({ name: 'k', ctrl: true })).toEqual(parseChord('ctrl+k'));
  });

  it('normalizes uppercase letters from either shift representation', () => {
    expect(normalizeKeypress({ name: 'a', shift: true }, 'A')).toEqual(parseChord('shift+a'));
    expect(normalizeKeypress({ name: 'A' }, 'A')).toEqual(parseChord('shift+a'));
  });

  it('returns undefined for keypresses without a usable key name', () => {
    expect(normalizeKeypress(undefined)).toBeUndefined();
    expect(normalizeKeypress({})).toBeUndefined();
    expect(normalizeKeypress({ name: '' })).toBeUndefined();
    expect(normalizeKeypress({ name: 'unknownkey' })).toBeUndefined();
  });

  it('chordKey distinguishes modifier sets and names', () => {
    expect(chordKey(parseChord('ctrl+k')!)).not.toBe(chordKey(parseChord('alt+k')!));
    expect(chordKey(parseChord('ctrl+k')!)).not.toBe(chordKey(parseChord('ctrl+j')!));
    expect(chordKey(parseChord('ctrl+k')!)).toBe(chordKey(parseChord('control+K')!));
  });
});

describe('resolveKeybinds (#164)', () => {
  it('defaults are byte-identical to the historical fixed chords', () => {
    const resolved = resolveKeybinds({}, quiet);
    expect(actionForKeypress('', { name: 'k', ctrl: true }, resolved)).toBe('palette');
    expect(actionForKeypress('', { name: 'd', ctrl: true }, resolved)).toBe('exit');
    expect(actionForKeypress('', { name: 'return', shift: true }, resolved)).toBe('newline');
    expect(actionForKeypress('', { name: 'w', ctrl: true }, resolved)).toBe('deleteWordBack');
    expect(actionForKeypress('', { name: 'backspace', meta: true }, resolved)).toBe('deleteWordBack');
    expect(actionForKeypress('', { name: 'b', meta: true }, resolved)).toBe('wordLeft');
    expect(actionForKeypress('', { name: 'f', meta: true }, resolved)).toBe('wordRight');
    expect(actionForKeypress('', { name: 'd', meta: true }, resolved)).toBe('deleteWordForward');
    expect(actionForKeypress('', { name: 'u', ctrl: true }, resolved)).toBe('killToStart');
    expect(actionForKeypress('', { name: 'a', ctrl: true }, resolved)).toBe('home');
    expect(actionForKeypress('', { name: 'e', ctrl: true }, resolved)).toBe('end');
    // Plain navigation/typing keys are never bound to configurable actions.
    expect(actionForKeypress('', { name: 'return' }, resolved)).toBeUndefined();
    expect(actionForKeypress('', { name: 'home' }, resolved)).toBeUndefined();
  });

  it('applies a valid remap and unbinds the old chord', () => {
    const resolved = resolvedWith({ palette: 'ctrl+g' });
    expect(actionForKeypress('', { name: 'g', ctrl: true }, resolved)).toBe('palette');
    expect(actionForKeypress('', { name: 'k', ctrl: true }, resolved)).toBeUndefined();
  });

  it('applies array remaps (multiple chords per action)', () => {
    const resolved = resolvedWith({ deleteWordBack: ['ctrl+t', 'alt+backspace'] });
    expect(actionForKeypress('', { name: 't', ctrl: true }, resolved)).toBe('deleteWordBack');
    expect(actionForKeypress('', { name: 'backspace', meta: true }, resolved)).toBe('deleteWordBack');
    expect(actionForKeypress('', { name: 'w', ctrl: true }, resolved)).toBeUndefined();
  });

  it('dedupes repeated spellings of the same chord within an action', () => {
    const resolved = resolvedWith({ palette: ['ctrl+g', 'control+G', 'ctrl+g'] });
    expect(resolved.byAction.palette).toHaveLength(1);
  });

  it('unknown actions and malformed values warn-and-fallback to defaults', () => {
    const warns: string[] = [];
    const resolved = resolvedWith({ bogusAction: 'ctrl+g', palette: 'hyper+g', exit: 42, newline: [] }, (m) =>
      warns.push(m),
    );
    expect(actionForKeypress('', { name: 'k', ctrl: true }, resolved)).toBe('palette');
    expect(actionForKeypress('', { name: 'd', ctrl: true }, resolved)).toBe('exit');
    expect(actionForKeypress('', { name: 'return', shift: true }, resolved)).toBe('newline');
    expect(warns.some((w) => w.includes('unknown keybind action "bogusAction"'))).toBe(true);
    expect(warns.some((w) => w.includes('malformed keybind chord'))).toBe(true);
    expect(warns.some((w) => w.includes('must be a chord string'))).toBe(true);
    expect(warns.some((w) => w.includes('has no chords'))).toBe(true);
  });

  it('a malformed entry in an array is skipped; valid siblings still bind', () => {
    const warns: string[] = [];
    const resolved = resolvedWith({ palette: ['nonsense', 'ctrl+g'] }, (m) => warns.push(m));
    expect(actionForKeypress('', { name: 'g', ctrl: true }, resolved)).toBe('palette');
    expect(warns.some((w) => w.includes('malformed keybind chord "nonsense"'))).toBe(true);
  });

  it('non-object keybinds config warns and uses defaults', () => {
    const warns: string[] = [];
    const resolved = resolveKeybinds({ keybinds: 'ctrl+g' as unknown as Record<string, unknown> }, (m) =>
      warns.push(m),
    );
    expect(actionForKeypress('', { name: 'k', ctrl: true }, resolved)).toBe('palette');
    expect(warns.some((w) => w.includes('must be an object'))).toBe(true);
  });

  it('conflict: remapping onto an earlier-precedence default falls back', () => {
    const warns: string[] = [];
    const resolved = resolvedWith({ killToStart: 'ctrl+k' }, (m) => warns.push(m));
    expect(actionForKeypress('', { name: 'k', ctrl: true }, resolved)).toBe('palette');
    expect(actionForKeypress('', { name: 'u', ctrl: true }, resolved)).toBe('killToStart');
    expect(warns.some((w) => w.includes('keybind conflict'))).toBe(true);
    expect(warns.some((w) => w.includes('falls back to its defaults'))).toBe(true);
  });

  it('conflict: two remaps to one chord — earlier action wins, later resets to defaults', () => {
    const resolved = resolvedWith({ wordLeft: 'ctrl+f', wordRight: 'ctrl+f' });
    expect(actionForKeypress('', { name: 'f', ctrl: true }, resolved)).toBe('wordLeft');
    expect(actionForKeypress('', { name: 'f', meta: true }, resolved)).toBe('wordRight');
  });

  it('conflict: earlier action remapped onto a later default unbinds the later action (warned)', () => {
    const warns: string[] = [];
    const resolved = resolvedWith({ palette: 'ctrl+u' }, (m) => warns.push(m));
    expect(actionForKeypress('', { name: 'u', ctrl: true }, resolved)).toBe('palette');
    expect(resolved.byAction.killToStart).toHaveLength(0);
    expect(warns.some((w) => w.includes('unbound'))).toBe(true);
  });

  it('loads from a layered codethon.jsonc via loadConfiguredKeybinds', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-keybinds-'));
    const cwd = path.join(root, 'work');
    fs.mkdirSync(path.join(cwd, '.codethon'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.codethon', 'codethon.jsonc'), '{ "keybinds": { "palette": "ctrl+g" } }');
    const resolved = loadConfiguredKeybinds(cwd, { warn: quiet });
    expect(actionForKeypress('', { name: 'g', ctrl: true }, resolved)).toBe('palette');
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('real readline parsing -> action (#164)', () => {
  it('synthesized control/alt sequences normalize to the bound actions', async () => {
    const term = new FakeTerminal();
    const { keypresses, close } = term.attachReadline();
    term.writeInput('\x07'); // ctrl+g
    await tick(2);
    term.writeInput('\x1bb'); // alt+b (ESC must not coalesce with neighbours)
    await tick(2);
    term.writeInput('\x17'); // ctrl+w
    await tick(2);
    term.writeInput('\x0b'); // ctrl+k
    await tick(2);
    close();

    const resolved = resolvedWith({ palette: 'ctrl+g' });
    // Node reports meta (Alt) keypresses with an undefined sequence
    // argument (the sequence lives on key.sequence), so look up by
    // parsed name+modifiers rather than the raw sequence string.
    const actionOf = (name: string, mods: { ctrl?: boolean; meta?: boolean }) => {
      const kp = keypresses.find((k) => k.name === name && k.ctrl === !!mods.ctrl && k.meta === !!mods.meta);
      expect(kp, `keypress captured for ${name} ${JSON.stringify(mods)}`).toBeDefined();
      return actionForKeypress(kp!.sequence, { name: kp!.name, ctrl: kp!.ctrl, meta: kp!.meta }, resolved);
    };
    expect(actionOf('g', { ctrl: true })).toBe('palette');
    expect(actionOf('b', { meta: true })).toBe('wordLeft');
    expect(actionOf('w', { ctrl: true })).toBe('deleteWordBack');
    expect(actionOf('k', { ctrl: true })).toBeUndefined(); // ctrl+k unbound after remap
  });
});

describe('README keybind table sync (#164)', () => {
  it('both READMEs document every action and default chord from the code table', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    for (const rel of ['README.md', 'apps/cli/README.md']) {
      const text = fs.readFileSync(path.join(repoRoot, rel), 'utf-8');
      expect(text, rel).toContain('Configurable REPL keybinds');
      for (const action of KEYBIND_ACTIONS) {
        expect(text, `${rel} action ${action}`).toContain(`\`${action}\``);
        for (const descriptor of DEFAULT_KEYBINDS[action]) {
          expect(text, `${rel} chord ${descriptor}`).toContain(`\`${descriptor}\``);
        }
      }
    }
  });
});

// --- Handler integration: drive the real handleKeypress with captured stdout.

const chunks: string[] = [];

function captureStart(): void {
  chunks.length = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as never);
}

function segmentSince(mark: number): string {
  return chunks.slice(mark).join('');
}

function mark(): number {
  return chunks.length;
}

function resetEditorViaCtrlC(): void {
  handleKeypress('', { name: 'c', ctrl: true });
  chunks.length = 0;
}

function typeText(text: string): void {
  handleKeypress(text, {});
}

afterEach(() => {
  setReplKeybinds(undefined);
  vi.restoreAllMocks();
});

describe('handleKeypress with configured keybinds (#164)', () => {
  it('defaults unchanged without config: ctrl+w deletes the word, hint shows Ctrl+K', () => {
    captureStart();
    setReplKeybinds(undefined);
    resetEditorViaCtrlC();
    const beforeType = mark();
    typeText('hello world');
    const frame = segmentSince(beforeType);
    expect(frame).toContain('hello world');
    expect(frame).toContain('Ctrl+K palette');
    expect(frame).toContain('Shift+Enter newline');

    const m = mark();
    handleKeypress('', { name: 'w', ctrl: true });
    const seg = segmentSince(m);
    expect(seg).toContain('hello');
    expect(seg).not.toContain('world');
  });

  it('remapped palette chord performs the action; old chord does not', () => {
    captureStart();
    setReplKeybinds(resolvedWith({ palette: 'ctrl+g' }));
    resetEditorViaCtrlC();

    handleKeypress('', { name: 'k', ctrl: true }); // old default: now unbound
    typeText('x');
    let seg = chunks.join('');
    expect(seg).toContain('Ctrl+G palette');
    expect(seg).not.toContain('navigate');

    chunks.length = 0;
    handleKeypress('', { name: 'g', ctrl: true }); // remapped palette
    seg = chunks.join('');
    expect(seg).toContain('navigate'); // suggestion palette opened
  });

  it('remapped deleteWordBack chord performs the action; ctrl+w no longer does', () => {
    captureStart();
    setReplKeybinds(resolvedWith({ deleteWordBack: 'ctrl+t' }));
    resetEditorViaCtrlC();
    typeText('hello world');

    chunks.length = 0;
    handleKeypress('', { name: 'w', ctrl: true });
    expect(chunks.join('')).toBe(''); // unbound: no re-render happened

    handleKeypress('', { name: 't', ctrl: true });
    const seg = chunks.join('');
    expect(seg).toContain('hello');
    expect(seg).not.toContain('world');
  });

  it('remapped newline (ctrl+enter) inserts a newline instead of submitting', () => {
    captureStart();
    setReplKeybinds(resolvedWith({ newline: 'ctrl+enter' }));
    resetEditorViaCtrlC();
    typeText('ab');
    handleKeypress('', { name: 'return', ctrl: true });
    typeText('cd');
    const seg = chunks.join('');
    // If ctrl+enter had submitted, the editor would have cleared and
    // commandInFlight would suppress later frames entirely.
    expect(seg).toContain('ab');
    expect(seg).toContain('cd');
  });

  it('configureReplKeybinds loads layered config and applies it to the handler', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-keybinds-handler-'));
    const cwd = path.join(root, 'work');
    fs.mkdirSync(path.join(cwd, '.codethon'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.codethon', 'codethon.jsonc'), '{ "keybinds": { "palette": "ctrl+g" } }');
    captureStart();
    configureReplKeybinds(cwd);
    resetEditorViaCtrlC();
    handleKeypress('', { name: 'g', ctrl: true });
    expect(chunks.join('')).toContain('navigate');
    setReplKeybinds(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
