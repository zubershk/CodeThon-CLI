import { loadLayeredConfig, type LayeredConfig } from '../utils/layered-config';

/**
 * Configurable REPL keybinds (#164, epic #159): single source for
 * chord parsing, validation, and the defaults table consumed by the
 * keypress handler in repl.ts and the README keybind table.
 *
 * Config shape (layered `codethon.jsonc`):
 *   { "keybinds": { "palette": "ctrl+g", "deleteWordBack": ["ctrl+w", "alt+backspace"] } }
 *
 * Rules (documented precedence, tested):
 * - Actions are checked in KEYBIND_ACTIONS order (the handler's
 *   historical order); that order is the conflict precedence.
 * - Every bindable chord needs at least one modifier (ctrl/alt/shift):
 *   unmodified keys (arrows, Home/End, Tab, plain Enter, typing) keep
 *   their always-on editor behavior and cannot be stolen.
 * - Unknown actions, malformed descriptors, and non-string/array
 *   values warn-and-fallback to that action's defaults. Duplicates:
 *   the earlier-precedence action keeps the chord; a later
 *   user-configured action resets to its defaults once, and if the
 *   defaults still collide it loses just the conflicting chord
 *   (warned; possibly unbound — the plain-key fallbacks still work).
 * - With no config at all, resolution is byte-identical to the
 *   historical fixed chords.
 */

/** Precedence order = the order handleKeypress has always checked these. */
export const KEYBIND_ACTIONS = [
  'palette',
  'exit',
  'newline',
  'deleteWordBack',
  'wordLeft',
  'wordRight',
  'deleteWordForward',
  'killToStart',
  'home',
  'end',
] as const;

export type KeybindAction = (typeof KEYBIND_ACTIONS)[number];

export function isKeybindAction(value: string): value is KeybindAction {
  return (KEYBIND_ACTIONS as readonly string[]).includes(value);
}

export interface KeyChord {
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  /** Normalized key name: lowercase letter/digit/punctuation, or a named key (return, backspace, …). */
  name: string;
}

/** Canonical descriptor defaults — the table the README keybind section mirrors. */
export const DEFAULT_KEYBINDS: Record<KeybindAction, readonly string[]> = {
  palette: ['ctrl+k'],
  exit: ['ctrl+d'],
  newline: ['shift+enter'],
  deleteWordBack: ['ctrl+w', 'alt+backspace'],
  wordLeft: ['alt+b'],
  wordRight: ['alt+f'],
  deleteWordForward: ['alt+d'],
  killToStart: ['ctrl+u'],
  home: ['ctrl+a'],
  end: ['ctrl+e'],
};

const NAMED_KEYS = new Set([
  'backspace',
  'delete',
  'return',
  'tab',
  'escape',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageup',
  'pagedown',
  'insert',
]);

export function normalizeKeyName(name: string): string {
  const lower = name.toLowerCase();
  switch (lower) {
    case 'enter':
      return 'return';
    case 'esc':
      return 'escape';
    case 'del':
      return 'delete';
    case 'bksp':
      return 'backspace';
    default:
      return lower;
  }
}

function isValidKeyName(name: string): boolean {
  return NAMED_KEYS.has(name) || (name.length === 1 && name > ' ' && name !== '+');
}

/**
 * Parse a chord descriptor (`ctrl+k`, `alt+b`, `shift+enter`,
 * `ctrl+alt+delete`, …) to a normalized chord. Modifiers: ctrl/control,
 * alt/meta/option, shift (any order, no duplicates). Returns undefined
 * for malformed input, unknown modifiers/keys, or modifier-less chords.
 */
export function parseChord(descriptor: unknown): KeyChord | undefined {
  if (typeof descriptor !== 'string') return undefined;
  const trimmed = descriptor.trim().toLowerCase();
  if (!trimmed) return undefined;
  const parts = trimmed.split('+').map((p) => p.trim());
  if (parts.some((p) => p === '')) return undefined;
  const keyToken = parts[parts.length - 1];
  const name = normalizeKeyName(keyToken);
  if (!isValidKeyName(name)) return undefined;

  const chord: KeyChord = { ctrl: false, meta: false, shift: false, name };
  for (const mod of parts.slice(0, -1)) {
    if (mod === 'ctrl' || mod === 'control') {
      if (chord.ctrl) return undefined;
      chord.ctrl = true;
    } else if (mod === 'alt' || mod === 'meta' || mod === 'option') {
      if (chord.meta) return undefined;
      chord.meta = true;
    } else if (mod === 'shift') {
      if (chord.shift) return undefined;
      chord.shift = true;
    } else {
      return undefined;
    }
  }
  if (!chord.ctrl && !chord.meta && !chord.shift) return undefined;
  return chord;
}

/** Canonical map key for a chord (exact modifier-set match). */
export function chordKey(chord: KeyChord): string {
  return `${chord.ctrl ? 1 : 0}${chord.meta ? 1 : 0}${chord.shift ? 1 : 0}:${chord.name}`;
}

/** Canonical descriptor spelling (inverse of parseChord for valid chords). */
export function formatChord(chord: KeyChord): string {
  const parts: string[] = [];
  if (chord.ctrl) parts.push('ctrl');
  if (chord.meta) parts.push('alt');
  if (chord.shift) parts.push('shift');
  const key = chord.name === 'return' ? 'enter' : chord.name;
  return [...parts, key].join('+');
}

/** Human label for UI hints: `Ctrl+K`, `Alt+Backspace`, `Shift+Enter`. */
export function formatChordDisplay(chord: KeyChord): string {
  const parts: string[] = [];
  if (chord.ctrl) parts.push('Ctrl');
  if (chord.meta) parts.push('Alt');
  if (chord.shift) parts.push('Shift');
  const key =
    chord.name.length === 1
      ? chord.name.toUpperCase()
      : chord.name === 'return'
        ? 'Enter'
        : chord.name === 'escape'
          ? 'Esc'
          : chord.name.charAt(0).toUpperCase() + chord.name.slice(1);
  return [...parts, key].join('+');
}

export interface KeypressLike {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/**
 * Normalize a readline keypress event to the chord space parseChord
 * produces. Handles both Windows Terminal and Unix raw-mode shapes:
 * readline reports named keys identically (`return`, `backspace`, …),
 * Alt arrives as `meta`, and an uppercase letter arrives either with
 * `shift: true` or as an uppercase sequence string — both normalize
 * to shift+<lowercase letter>.
 */
export function normalizeKeypress(key: KeypressLike | undefined | null, str?: string): KeyChord | undefined {
  if (!key || typeof key.name !== 'string' || key.name === '') return undefined;
  const name = normalizeKeyName(key.name);
  if (!isValidKeyName(name)) return undefined;
  const upperCaseLetter =
    typeof str === 'string' && str.length === 1 && str >= 'A' && str <= 'Z' && name === str.toLowerCase();
  return {
    ctrl: key.ctrl === true,
    meta: key.meta === true,
    shift: key.shift === true || upperCaseLetter,
    name,
  };
}

export interface ResolvedKeybinds {
  byAction: Record<KeybindAction, KeyChord[]>;
  byChord: Map<string, KeybindAction>;
}

type Warn = (msg: string) => void;
const defaultWarn: Warn = (msg) => console.error(`[codethon] warning: ${msg}`);

function defaultChords(action: KeybindAction): KeyChord[] {
  const out: KeyChord[] = [];
  for (const descriptor of DEFAULT_KEYBINDS[action]) {
    const parsed = parseChord(descriptor);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Resolve the defaults table with no config (historical chords, byte-identical). */
export function defaultKeybinds(): ResolvedKeybinds {
  return resolveKeybinds({});
}

export function resolveKeybinds(config: LayeredConfig, warn: Warn = defaultWarn): ResolvedKeybinds {
  const selection = new Map<KeybindAction, KeyChord[]>();
  const userConfigured = new Set<KeybindAction>();
  for (const action of KEYBIND_ACTIONS) selection.set(action, defaultChords(action));

  const raw: unknown = config.keybinds;
  if (raw !== undefined) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      warn('keybinds config must be an object mapping actions to chords (using defaults)');
    } else {
      for (const [actionName, value] of Object.entries(raw)) {
        if (!isKeybindAction(actionName)) {
          warn(`unknown keybind action "${actionName}" (ignored; known: ${KEYBIND_ACTIONS.join(', ')})`);
          continue;
        }
        const descriptors: unknown[] = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
        if (typeof value !== 'string' && !Array.isArray(value)) {
          warn(`keybind "${actionName}" must be a chord string or array of chords (using defaults)`);
          continue;
        }
        if (descriptors.length === 0) {
          warn(`keybind "${actionName}" has no chords (using defaults)`);
          continue;
        }
        const parsed: KeyChord[] = [];
        const seen = new Set<string>();
        for (const descriptor of descriptors) {
          const chord = parseChord(descriptor);
          if (!chord) {
            warn(`malformed keybind chord ${JSON.stringify(descriptor)} for "${actionName}" (skipped)`);
            continue;
          }
          const key = chordKey(chord);
          if (!seen.has(key)) {
            seen.add(key);
            parsed.push(chord);
          }
        }
        if (parsed.length === 0) {
          warn(`keybind "${actionName}" has no valid chords (using defaults)`);
          continue;
        }
        selection.set(actionName, parsed);
        userConfigured.add(actionName);
      }
    }
  }

  // Collision resolution in precedence order (see module doc).
  const resetAttempted = new Set<KeybindAction>();
  for (let round = 0; round < KEYBIND_ACTIONS.length + 2; round++) {
    const claimed = new Map<string, KeybindAction>();
    const conflicts = new Map<KeybindAction, KeyChord[]>();
    for (const action of KEYBIND_ACTIONS) {
      const kept: KeyChord[] = [];
      for (const chord of selection.get(action) ?? []) {
        const key = chordKey(chord);
        const owner = claimed.get(key);
        if (owner && owner !== action) {
          const list = conflicts.get(action) ?? [];
          list.push(chord);
          conflicts.set(action, list);
        } else {
          claimed.set(key, action);
          kept.push(chord);
        }
      }
      selection.set(action, kept);
    }
    if (conflicts.size === 0) break;
    for (const [action, lost] of conflicts) {
      const lostLabels = lost.map(formatChord).join(', ');
      if (userConfigured.has(action) && !resetAttempted.has(action)) {
        resetAttempted.add(action);
        warn(
          `keybind conflict: ${lostLabels} already bound to an earlier action; "${action}" falls back to its defaults`,
        );
        selection.set(action, defaultChords(action));
      } else {
        warn(`keybind conflict: ${lostLabels} already bound to an earlier action; "${action}" loses that chord`);
        if ((selection.get(action) ?? []).length === 0) {
          warn(`keybind action "${action}" is now unbound (plain navigation keys still work)`);
        }
      }
    }
  }

  const byAction = {} as Record<KeybindAction, KeyChord[]>;
  const byChord = new Map<string, KeybindAction>();
  for (const action of KEYBIND_ACTIONS) {
    const chords = selection.get(action) ?? [];
    byAction[action] = chords;
    for (const chord of chords) byChord.set(chordKey(chord), action);
  }
  return { byAction, byChord };
}

/** Load + resolve keybinds from the layered config for `cwd`. Never throws. */
export function loadConfiguredKeybinds(cwd: string, options: { homeDir?: string; warn?: Warn } = {}): ResolvedKeybinds {
  const warn = options.warn ?? defaultWarn;
  try {
    const { config } = loadLayeredConfig({ cwd, homeDir: options.homeDir, warn });
    return resolveKeybinds(config, warn);
  } catch {
    return defaultKeybinds();
  }
}

/** The configured action for a keypress, if the chord is bound. */
export function actionForKeypress(
  str: string | undefined,
  key: KeypressLike | undefined | null,
  resolved: ResolvedKeybinds,
): KeybindAction | undefined {
  const chord = normalizeKeypress(key, str);
  if (!chord) return undefined;
  return resolved.byChord.get(chordKey(chord));
}

/** First configured chord for an action (UI hint labels), if bound. */
export function primaryChord(resolved: ResolvedKeybinds, action: KeybindAction): KeyChord | undefined {
  return resolved.byAction[action][0];
}
