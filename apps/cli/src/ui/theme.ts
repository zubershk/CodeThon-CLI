import { currentDisplayMode } from './display-mode';
import { loadLayeredConfig, configuredThemeName, type LayeredConfig } from '../utils/layered-config';

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface ThemeColors {
  primary: RGB;
  secondary: RGB;
  success: RGB;
  warning: RGB;
  error: RGB;
  info: RGB;
  text: RGB;
  textDim: RGB;
  textBright: RGB;
  background: RGB;
  border: RGB;
  accent: RGB;
}

/**
 * Real selectable palettes (#163, epic #159). `oled-dark` is the
 * historical fixed palette, kept byte-identical as the default. Themes
 * only change hue assignments: the display-mode contract stays supreme
 * — under NO_COLOR / TERM=dumb / screen-reader the emitters below
 * return '' regardless of palette (see colorEnabled()).
 */
export type ThemeName = 'oled-dark' | 'contrast' | 'mono';

export const THEME_NAMES: readonly ThemeName[] = ['oled-dark', 'contrast', 'mono'];
export const DEFAULT_THEME_NAME: ThemeName = 'oled-dark';
export const THEME_ENV_VAR = 'CODETHON_THEME';

const OLED_DARK_THEME: ThemeColors = {
  primary: { r: 116, g: 215, b: 255 },
  secondary: { r: 223, g: 255, b: 114 },
  success: { r: 130, g: 247, b: 166 },
  warning: { r: 255, g: 207, b: 92 },
  error: { r: 255, g: 92, b: 122 },
  info: { r: 116, g: 215, b: 255 },
  text: { r: 224, g: 230, b: 225 },
  textDim: { r: 137, g: 150, b: 145 },
  textBright: { r: 255, g: 255, b: 255 },
  background: { r: 0, g: 0, b: 0 },
  border: { r: 58, g: 68, b: 64 },
  accent: { r: 223, g: 255, b: 114 },
};

/** Higher luminance separation than oled-dark: near-white text/borders, saturated hues. */
const CONTRAST_THEME: ThemeColors = {
  primary: { r: 0, g: 229, b: 255 },
  secondary: { r: 255, g: 255, b: 0 },
  success: { r: 0, g: 255, b: 133 },
  warning: { r: 255, g: 179, b: 0 },
  error: { r: 255, g: 77, b: 77 },
  info: { r: 0, g: 229, b: 255 },
  text: { r: 255, g: 255, b: 255 },
  textDim: { r: 214, g: 214, b: 214 },
  textBright: { r: 255, g: 255, b: 255 },
  background: { r: 0, g: 0, b: 0 },
  border: { r: 189, g: 189, b: 189 },
  accent: { r: 255, g: 255, b: 0 },
};

/** Single-hue (green) palette: every color shares one hue, steps carry meaning by luminance. */
const MONO_THEME: ThemeColors = {
  primary: { r: 70, g: 220, b: 140 },
  secondary: { r: 120, g: 255, b: 170 },
  success: { r: 90, g: 240, b: 155 },
  warning: { r: 170, g: 255, b: 195 },
  error: { r: 220, g: 255, b: 225 },
  info: { r: 70, g: 220, b: 140 },
  text: { r: 175, g: 255, b: 200 },
  textDim: { r: 95, g: 150, b: 110 },
  textBright: { r: 230, g: 255, b: 240 },
  background: { r: 0, g: 10, b: 4 },
  border: { r: 55, g: 95, b: 70 },
  accent: { r: 120, g: 255, b: 170 },
};

const THEMES: Record<ThemeName, ThemeColors> = {
  'oled-dark': OLED_DARK_THEME,
  contrast: CONTRAST_THEME,
  mono: MONO_THEME,
};

const THEME_ALIASES: Record<string, ThemeName> = {
  oled: 'oled-dark',
  dark: 'oled-dark',
  'high-contrast': 'contrast',
};

export function isThemeName(value: unknown): value is ThemeName {
  return typeof value === 'string' && (THEME_NAMES as readonly string[]).includes(value);
}

/** Deep copy so callers cannot mutate the shared palette definitions. */
export function paletteForTheme(name: ThemeName): ThemeColors {
  const src = THEMES[name];
  const out = {} as ThemeColors;
  for (const key of Object.keys(src) as Array<keyof ThemeColors>) {
    out[key] = { ...src[key] };
  }
  return out;
}

/**
 * Resolve a requested theme value (config string, env string, …) to a
 * known palette. Absent → default, silently. Unknown → warn-and-fallback
 * to the default (never a broken terminal).
 */
export function resolveThemeName(
  requested: unknown,
  warn: (msg: string) => void = (msg) => console.error(`[codethon] warning: ${msg}`),
): ThemeName {
  if (requested === undefined || requested === null) return DEFAULT_THEME_NAME;
  if (typeof requested !== 'string') {
    warn(`theme config must be a string (got ${typeof requested}; using ${DEFAULT_THEME_NAME})`);
    return DEFAULT_THEME_NAME;
  }
  const normalized = requested.trim().toLowerCase();
  if (normalized === '') return DEFAULT_THEME_NAME;
  if (isThemeName(normalized)) return normalized;
  const alias = THEME_ALIASES[normalized];
  if (alias) return alias;
  warn(`unknown theme "${requested.trim()}" (using ${DEFAULT_THEME_NAME}; available: ${THEME_NAMES.join(', ')})`);
  return DEFAULT_THEME_NAME;
}

export function themeDisplayName(name: ThemeName): string {
  switch (name) {
    case 'contrast':
      return 'CONTRAST';
    case 'mono':
      return 'MONO';
    default:
      return 'OLED DARK';
  }
}

export function rgbToHex({ r, g, b }: RGB): string {
  const channel = (v: number): string =>
    Math.min(255, Math.max(0, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

/** CODETHON_THEME value (trimmed) when set and non-empty, else undefined. */
export function themeNameFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env[THEME_ENV_VAR]?.trim();
  return value ? value : undefined;
}

let warnedEnvTheme: string | undefined;

/**
 * Theme (#163): palette switching was removed in P3 because setMode
 * ignored its argument and toggle always selected dark — a fake API.
 * This restores honest switching: every name in THEME_NAMES renders a
 * real, distinct palette through style()/colors here. Selection order:
 * CODETHON_THEME env (per-process, re-resolved on access, wins) >
 * layered-config `theme` key (applied once at startup via
 * applyConfiguredTheme) > oled-dark default. Color *emission* still
 * honors the display-mode contract (#105) per call.
 */
export class Theme {
  private configuredName: ThemeName;

  constructor(initial?: unknown, warn?: (msg: string) => void) {
    this.configuredName = resolveThemeName(initial ?? DEFAULT_THEME_NAME, warn);
  }

  /** Effective palette name: env override wins over the configured name. */
  get name(): ThemeName {
    const fromEnv = themeNameFromEnv();
    if (fromEnv !== undefined) {
      if (!isThemeName(fromEnv.toLowerCase()) && !THEME_ALIASES[fromEnv.toLowerCase()] && warnedEnvTheme !== fromEnv) {
        warnedEnvTheme = fromEnv;
        console.error(
          `[codethon] warning: unknown ${THEME_ENV_VAR} "${fromEnv}" (using ${DEFAULT_THEME_NAME}; available: ${THEME_NAMES.join(', ')})`,
        );
      }
      return resolveThemeName(fromEnv, () => undefined);
    }
    return this.configuredName;
  }

  get colors(): ThemeColors {
    return paletteForTheme(this.name);
  }

  /** Set the configured palette (env override, when present, still wins on read). */
  setTheme(requested: unknown, warn?: (msg: string) => void): ThemeName {
    this.configuredName = resolveThemeName(requested, warn);
    return this.name;
  }

  /** Back to the default palette (tests, /theme resets). */
  resetTheme(): ThemeName {
    this.configuredName = DEFAULT_THEME_NAME;
    return this.name;
  }

  /**
   * Color emission honors the resolved display mode (#105): under
   * NO_COLOR / TERM=dumb / non-TTY / screen-reader the code emitters
   * return '' and style()/gradient() degrade to raw text, so captures
   * contain zero ESC sequences. Re-resolved per call so env changes
   * (and tests) take effect without caching. The theme never overrides
   * this contract — it only changes which RGB values are emitted when
   * color is enabled.
   */
  colorEnabled(): boolean {
    return currentDisplayMode().color;
  }

  rgb(color: RGB): string {
    if (!this.colorEnabled()) return '';
    return `\x1b[38;2;${color.r};${color.g};${color.b}m`;
  }

  bgRgb(color: RGB): string {
    if (!this.colorEnabled()) return '';
    return `\x1b[48;2;${color.r};${color.g};${color.b}m`;
  }

  reset(): string {
    return this.colorEnabled() ? '\x1b[0m' : '';
  }

  bold(): string {
    return this.colorEnabled() ? '\x1b[1m' : '';
  }

  dim(): string {
    return this.colorEnabled() ? '\x1b[2m' : '';
  }

  italic(): string {
    return this.colorEnabled() ? '\x1b[3m' : '';
  }

  underline(): string {
    return this.colorEnabled() ? '\x1b[4m' : '';
  }

  style(text: string, color: keyof ThemeColors, ...modifiers: Array<'bold' | 'dim' | 'italic' | 'underline'>): string {
    if (!this.colorEnabled()) return text;
    const colorCode = this.rgb(this.colors[color]);
    const modCodes = modifiers.map((m) => this[m]()).join('');
    return `${colorCode}${modCodes}${text}${this.reset()}`;
  }

  gradient(text: string, startColor: RGB, endColor: RGB): string {
    if (!this.colorEnabled()) return text;
    let result = '';
    for (let i = 0; i < text.length; i++) {
      const t = text.length > 1 ? i / (text.length - 1) : 0;
      const r = Math.round(startColor.r + (endColor.r - startColor.r) * t);
      const g = Math.round(startColor.g + (endColor.g - startColor.g) * t);
      const b = Math.round(startColor.b + (endColor.b - startColor.b) * t);
      result += `${this.rgb({ r, g, b })}${text[i]}${this.reset()}`;
    }
    return result;
  }
}

export const theme = new Theme();

export interface ApplyConfiguredThemeOptions {
  cwd?: string;
  homeDir?: string;
  warn?: (msg: string) => void;
}

/**
 * Apply the layered-config `theme` key to the singleton (startup hook,
 * called from index.ts after dotenv). CODETHON_THEME still wins on
 * read via Theme.name. Loaded config is also returned via the warn
 * channel only — callers needing other keys load it themselves.
 */
export function applyConfiguredTheme(options: ApplyConfiguredThemeOptions = {}): ThemeName {
  const warn = options.warn ?? ((msg: string) => console.error(`[codethon] warning: ${msg}`));
  let config: LayeredConfig = {};
  try {
    config = loadLayeredConfig({ cwd: options.cwd ?? process.cwd(), homeDir: options.homeDir, warn }).config;
  } catch {
    return theme.name;
  }
  const requested = configuredThemeName(config);
  if (requested !== undefined) return theme.setTheme(requested, warn);
  return theme.name;
}

export type ThemedStyleFn = ((text: string) => string) & { bold: (text: string) => string };

/**
 * Palette-aware chalk-style function bound to the singleton theme.
 * Resolution happens per call, so swapping the palette (config, env,
 * setTheme) re-colors existing consumers without re-importing them.
 * Migration surface for #163: logger/experience `oled` maps; remaining
 * chalk.hex literals elsewhere are documented follow-up scope.
 */
export function themedStyle(key: keyof ThemeColors): ThemedStyleFn {
  const fn = ((text: string) => theme.style(text, key)) as ThemedStyleFn;
  fn.bold = (text: string) => theme.style(text, key, 'bold');
  return fn;
}
