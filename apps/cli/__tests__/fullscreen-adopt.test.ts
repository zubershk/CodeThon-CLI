import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { isFullscreenPrototypeEnabled, shouldUseFullscreenPresenter } from '../src/tui/fullscreen-prototype';

/**
 * Fullscreen adoption (#201, ADR 0004 verdict: adopt as opt-in):
 * scrollback stays the default; CODETHON_TUI=fullscreen or an
 * explicit --tui flag selects the fullscreen presenter for execute
 * runs — never in --print mode (stdout contract is scrollback-only).
 */

const root = path.join(__dirname, '../../..');

describe('fullscreen presenter selection (#201)', () => {
  it('env gate: only the exact value "fullscreen" enables', () => {
    expect(isFullscreenPrototypeEnabled({ CODETHON_TUI: 'fullscreen' })).toBe(true);
    expect(isFullscreenPrototypeEnabled({ CODETHON_TUI: '1' })).toBe(false);
    expect(isFullscreenPrototypeEnabled({ CODETHON_TUI: 'Fullscreen' })).toBe(false);
    expect(isFullscreenPrototypeEnabled({})).toBe(false);
  });

  it('selector: env or explicit flag, never in print mode', () => {
    expect(shouldUseFullscreenPresenter({ printMode: false, env: { CODETHON_TUI: 'fullscreen' } })).toBe(true);
    expect(shouldUseFullscreenPresenter({ printMode: false, tuiFlag: true, env: {} })).toBe(true);
    expect(shouldUseFullscreenPresenter({ printMode: true, tuiFlag: true, env: { CODETHON_TUI: 'fullscreen' } })).toBe(
      false,
    );
    expect(shouldUseFullscreenPresenter({ printMode: false, env: {} })).toBe(false);
    expect(shouldUseFullscreenPresenter({ printMode: false, tuiFlag: false, env: {} })).toBe(false);
  });

  it('execute.ts wires the fullscreen presenter behind the selector', () => {
    const source = fs.readFileSync(path.join(root, 'apps/cli/src/commands/execute.ts'), 'utf-8');
    expect(source).toContain('shouldUseFullscreenPresenter');
    expect(source).toContain('FullscreenPrototypePresenter');
  });

  it('CLI passes tui=true only when --tui is explicitly present', () => {
    // ADR 0007: the execute/auto registrations moved out of index.ts.
    const source = fs.readFileSync(path.join(root, 'apps/cli/src/cli/core-commands.ts'), 'utf-8');
    expect(source).toContain("getOptionValue('tui') === true");
    expect(source).not.toContain("getOptionValue('tui') !== false");
  });

  it('executeCommand defaults tuiPreference to false (opt-in)', () => {
    const source = fs.readFileSync(path.join(root, 'apps/cli/src/commands/execute.ts'), 'utf-8');
    expect(source).toContain('tuiPreference = false');
  });
});
