import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_NAMES,
  applyConfiguredTheme,
  paletteForTheme,
  resolveThemeName,
  rgbToHex,
  theme,
  themeDisplayName,
} from '../src/ui/theme';
import { configuredThemeName } from '../src/utils/layered-config';
import { logger } from '../src/utils/logger';

const ENV_KEYS = ['NO_COLOR', 'FORCE_COLOR', 'TERM', 'CODETHON_THEME'] as const;
const savedEnv = new Map<string, string | undefined>();

function setEnv(vars: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    const value = vars[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  theme.resetTheme();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  vi.restoreAllMocks();
});

describe('resolveThemeName (#163)', () => {
  it('defaults silently when absent or empty', () => {
    const warn = vi.fn();
    expect(resolveThemeName(undefined, warn)).toBe('oled-dark');
    expect(resolveThemeName(null, warn)).toBe('oled-dark');
    expect(resolveThemeName('', warn)).toBe('oled-dark');
    expect(resolveThemeName('   ', warn)).toBe('oled-dark');
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts known names case-insensitively with trimming', () => {
    const warn = vi.fn();
    expect(resolveThemeName('contrast', warn)).toBe('contrast');
    expect(resolveThemeName(' MONO ', warn)).toBe('mono');
    expect(resolveThemeName('Oled-Dark', warn)).toBe('oled-dark');
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts documented aliases', () => {
    expect(resolveThemeName('oled')).toBe('oled-dark');
    expect(resolveThemeName('dark')).toBe('oled-dark');
    expect(resolveThemeName('high-contrast')).toBe('contrast');
  });

  it('warns and falls back on unknown names and non-strings', () => {
    const warn = vi.fn();
    expect(resolveThemeName('solarized', warn)).toBe('oled-dark');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown theme "solarized"'));
    expect(resolveThemeName(42, warn)).toBe('oled-dark');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('must be a string'));
    expect(resolveThemeName({ name: 'mono' }, warn)).toBe('oled-dark');
  });
});

describe('palettes (#163)', () => {
  it('oled-dark is byte-identical to the historical fixed palette', () => {
    const p = paletteForTheme('oled-dark');
    expect(p.primary).toEqual({ r: 116, g: 215, b: 255 });
    expect(p.accent).toEqual({ r: 223, g: 255, b: 114 });
    expect(p.textDim).toEqual({ r: 137, g: 150, b: 145 });
    expect(p.background).toEqual({ r: 0, g: 0, b: 0 });
  });

  it('every palette defines all roles and returns an isolated copy', () => {
    const keys = Object.keys(paletteForTheme('oled-dark')).sort();
    for (const name of THEME_NAMES) {
      const p = paletteForTheme(name);
      expect(Object.keys(p).sort()).toEqual(keys);
      p.primary.r = -999;
      expect(paletteForTheme(name).primary.r).not.toBe(-999);
    }
  });

  it('contrast separates dim text/borders from oled-dark by luminance', () => {
    const sum = (c: { r: number; g: number; b: number }) => c.r + c.g + c.b;
    const oled = paletteForTheme('oled-dark');
    const contrast = paletteForTheme('contrast');
    expect(sum(contrast.textDim)).toBeGreaterThan(sum(oled.textDim));
    expect(sum(contrast.border)).toBeGreaterThan(sum(oled.border));
    expect(sum(contrast.text)).toBeGreaterThan(sum(oled.text));
  });

  it('mono is single-hue (green is the max channel for every role)', () => {
    for (const color of Object.values(paletteForTheme('mono'))) {
      expect(color.g).toBeGreaterThanOrEqual(color.r);
      expect(color.g).toBeGreaterThanOrEqual(color.b);
    }
  });

  it('display names are honest labels', () => {
    expect(themeDisplayName('oled-dark')).toBe('OLED DARK');
    expect(themeDisplayName('contrast')).toBe('CONTRAST');
    expect(themeDisplayName('mono')).toBe('MONO');
  });
});

describe('configuredThemeName (layered config) (#163)', () => {
  it('reads the theme key; rejects non-strings silently', () => {
    expect(configuredThemeName({ theme: ' mono ' })).toBe('mono');
    expect(configuredThemeName({ theme: '' })).toBeUndefined();
    expect(configuredThemeName({ theme: 7 as unknown as string })).toBeUndefined();
    expect(configuredThemeName({})).toBeUndefined();
  });

  function tempHomeWithTheme(json: string): { home: string; cwd: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-theme-'));
    const home = path.join(root, 'home');
    const cwd = path.join(root, 'work');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(home, 'codethon.jsonc'), json);
    return { home, cwd };
  }

  it('applyConfiguredTheme applies the global layered config theme', () => {
    setEnv({ CODETHON_THEME: undefined });
    const { home, cwd } = tempHomeWithTheme('{ "theme": "mono" }');
    expect(applyConfiguredTheme({ cwd, homeDir: home, warn: () => undefined })).toBe('mono');
    expect(theme.name).toBe('mono');
  });

  it('unknown configured theme warns and falls back to oled-dark', () => {
    setEnv({ CODETHON_THEME: undefined });
    const { home, cwd } = tempHomeWithTheme('{ "theme": "no-such-theme" }');
    const warn = vi.fn();
    expect(applyConfiguredTheme({ cwd, homeDir: home, warn })).toBe('oled-dark');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown theme "no-such-theme"'));
  });

  it('no config leaves the default palette in place', () => {
    setEnv({ CODETHON_THEME: undefined });
    const { home, cwd } = tempHomeWithTheme('{}');
    expect(applyConfiguredTheme({ cwd, homeDir: home, warn: () => undefined })).toBe('oled-dark');
  });
});

describe('env precedence and display-mode contract (#163)', () => {
  it('CODETHON_THEME wins over the configured palette', () => {
    setEnv({ CODETHON_THEME: 'contrast' });
    theme.setTheme('mono');
    expect(theme.name).toBe('contrast');
    expect(theme.colors.primary).toEqual({ r: 0, g: 229, b: 255 });
  });

  it('unknown CODETHON_THEME warns once per value and falls back', () => {
    setEnv({ CODETHON_THEME: 'bogus-env-theme' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(theme.name).toBe('oled-dark');
    expect(theme.name).toBe('oled-dark');
    const warnings = errSpy.mock.calls.flat().join(' ');
    expect(warnings).toContain('unknown CODETHON_THEME "bogus-env-theme"');
    expect(warnings.match(/bogus-env-theme/g)).toHaveLength(1);
  });

  it('each named theme renders distinguishable output under FORCE_COLOR', () => {
    setEnv({ CODETHON_THEME: undefined, FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const rendered = new Map<string, string>();
    for (const name of THEME_NAMES) {
      theme.setTheme(name);
      const out = theme.style('hello', 'accent');
      expect(out).toContain('\x1b[');
      rendered.set(name, out);
    }
    expect(new Set(rendered.values()).size).toBe(THEME_NAMES.length);
    expect(rendered.get('oled-dark')).toContain('38;2;223;255;114');
    expect(rendered.get('contrast')).toContain('38;2;255;255;0');
    expect(rendered.get('mono')).toContain('38;2;120;255;170');
  });

  it('NO_COLOR capture remains zero-ESC under every theme', () => {
    setEnv({ CODETHON_THEME: undefined, NO_COLOR: '1', FORCE_COLOR: undefined, TERM: 'xterm-256color' });
    for (const name of THEME_NAMES) {
      theme.setTheme(name);
      expect(theme.style('hello', 'accent', 'bold')).toBe('hello');
      expect(theme.rgb(theme.colors.accent)).toBe('');
      expect(theme.bgRgb(theme.colors.accent)).toBe('');
      expect(theme.gradient('ab', theme.colors.accent, theme.colors.primary)).toBe('ab');
      expect(theme.reset()).toBe('');
      expect(theme.colors.accent).toEqual(paletteForTheme(name).accent);
    }
  });

  it('theme selection never overrides the display contract (env theme + NO_COLOR)', () => {
    setEnv({ CODETHON_THEME: 'mono', NO_COLOR: '1', FORCE_COLOR: undefined, TERM: 'xterm-256color' });
    expect(theme.name).toBe('mono');
    expect(theme.style('hello', 'accent')).toBe('hello');
  });

  it('TERM=dumb strips color under every theme', () => {
    setEnv({ CODETHON_THEME: undefined, TERM: 'dumb', FORCE_COLOR: '1', NO_COLOR: undefined });
    for (const name of THEME_NAMES) {
      theme.setTheme(name);
      expect(theme.style('hello', 'primary')).toBe('hello');
    }
  });
});

describe('rgbToHex + logger surface (#163)', () => {
  it('rgbToHex pads and clamps channels', () => {
    expect(rgbToHex({ r: 0, g: 15, b: 255 })).toBe('#000fff');
    expect(rgbToHex({ r: 300, g: -5, b: 114 })).toBe('#ff0072');
  });

  it('logger section header names the active palette', () => {
    setEnv({ CODETHON_THEME: undefined, NO_COLOR: undefined, FORCE_COLOR: undefined, TERM: 'xterm-256color' });
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      theme.setTheme('oled-dark');
      logger.section('Alpha');
      theme.setTheme('mono');
      logger.section('Beta');
    } finally {
      console.log = originalLog;
    }
    const text = lines.join('\n');
    expect(text).toContain('OLED DARK');
    expect(text).toContain('MONO');
  });
});
