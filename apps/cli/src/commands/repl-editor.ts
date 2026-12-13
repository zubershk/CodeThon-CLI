import { segmentGraphemes, stripAnsi } from '../ui/terminal-text';

/**
 * Pure REPL line-editor core (P3-05/P3-06, ADR 0001 seam).
 *
 * Cursor is a GRAPHEME index (not UTF-16 code units): wide chars,
 * combining sequences, flags, and ZWJ emoji move/delete as single
 * units and can never be split. All operations are pure state
 * transitions on EditorState so the keypress handler stays a thin
 * adapter and every operation is unit-testable without a terminal.
 */

export interface EditorState {
  text: string;
  /** Grapheme index into text (0..grapheme count). */
  cursor: number;
}

export function createEditorState(initial = ''): EditorState {
  return { text: initial, cursor: segmentGraphemes(initial).length };
}

export function resetEditor(state: EditorState, text = ''): void {
  state.text = text;
  state.cursor = segmentGraphemes(text).length;
}

export function replaceEditorText(state: EditorState, text: string): void {
  resetEditor(state, text);
}

function graphemesOf(state: EditorState): string[] {
  return segmentGraphemes(state.text);
}

function eplace(state: EditorState, gs: string[]): void {
  state.text = gs.join('');
}

export function insertText(state: EditorState, text: string): void {
  if (!text) return;
  const gs = graphemesOf(state);
  const inserted = segmentGraphemes(text);
  gs.splice(state.cursor, 0, ...inserted);
  eplace(state, gs);
  state.cursor += inserted.length;
}

export function backspace(state: EditorState): boolean {
  if (state.cursor <= 0) return false;
  const gs = graphemesOf(state);
  gs.splice(state.cursor - 1, 1);
  eplace(state, gs);
  state.cursor--;
  return true;
}

export function deleteForward(state: EditorState): boolean {
  const gs = graphemesOf(state);
  if (state.cursor >= gs.length) return false;
  gs.splice(state.cursor, 1);
  eplace(state, gs);
  return true;
}

export function moveCursor(state: EditorState, delta: number): boolean {
  const length = graphemesOf(state).length;
  const next = Math.max(0, Math.min(length, state.cursor + delta));
  const changed = next !== state.cursor;
  state.cursor = next;
  return changed;
}

export function home(state: EditorState): void {
  state.cursor = 0;
}

export function end(state: EditorState): void {
  state.cursor = graphemesOf(state).length;
}

function isSpaceGrapheme(g: string): boolean {
  return g === ' ' || g === '\t' || g === '\n' || g === '\r';
}

export function wordLeft(state: EditorState): boolean {
  const gs = graphemesOf(state);
  let i = state.cursor;
  while (i > 0 && isSpaceGrapheme(gs[i - 1])) i--;
  while (i > 0 && !isSpaceGrapheme(gs[i - 1])) i--;
  const changed = i !== state.cursor;
  state.cursor = i;
  return changed;
}

export function wordRight(state: EditorState): boolean {
  const gs = graphemesOf(state);
  let i = state.cursor;
  while (i < gs.length && isSpaceGrapheme(gs[i])) i++;
  while (i < gs.length && !isSpaceGrapheme(gs[i])) i++;
  const changed = i !== state.cursor;
  state.cursor = i;
  return changed;
}

/** Delete spaces before the cursor, then the word before them (Ctrl+W / Alt+Backspace semantics). */
export function deleteWordBack(state: EditorState): boolean {
  const gs = graphemesOf(state);
  let i = state.cursor;
  while (i > 0 && isSpaceGrapheme(gs[i - 1])) i--;
  while (i > 0 && !isSpaceGrapheme(gs[i - 1])) i--;
  if (i === state.cursor) return false;
  gs.splice(i, state.cursor - i);
  eplace(state, gs);
  state.cursor = i;
  return true;
}

export function deleteWordForward(state: EditorState): boolean {
  const gs = graphemesOf(state);
  let i = state.cursor;
  while (i < gs.length && isSpaceGrapheme(gs[i])) i++;
  while (i < gs.length && !isSpaceGrapheme(gs[i])) i++;
  if (i === state.cursor) return false;
  gs.splice(state.cursor, i - state.cursor);
  eplace(state, gs);
  return true;
}

/** Delete everything before the cursor (Ctrl+U). */
export function killToStart(state: EditorState): boolean {
  if (state.cursor <= 0) return false;
  const gs = graphemesOf(state);
  gs.splice(0, state.cursor);
  eplace(state, gs);
  state.cursor = 0;
  return true;
}

/** Convert a grapheme index to a UTF-16 code-unit index (interop with legacy callers). */
export function graphemeCursorToCodeUnit(text: string, graphemeIndex: number): number {
  const gs = segmentGraphemes(text);
  const clamped = Math.max(0, Math.min(graphemeIndex, gs.length));
  return gs.slice(0, clamped).join('').length;
}

/** Convert a UTF-16 code-unit index to a grapheme index. */
export function codeUnitCursorToGrapheme(text: string, codeUnitIndex: number): number {
  return segmentGraphemes(text.slice(0, Math.max(0, codeUnitIndex))).length;
}

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

function normalizePaste(text: string): string {
  return stripAnsi(text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
}

/** Length of the longest suffix of `text` that is a proper prefix of `marker` and at least minHold chars. */
function suffixPrefixHold(text: string, marker: string, minHold: number): number {
  const max = Math.min(text.length, marker.length - 1);
  for (let len = max; len >= minHold; len--) {
    if (text.endsWith(marker.slice(0, len))) return len;
  }
  return 0;
}

/**
 * Bracketed-paste accumulator (P3-06). Feed raw keypress chunks:
 * - returns null when the chunk is not paste-related (caller processes
 *   it as normal key input — plain typing, arrows, escape, Alt combos);
 * - otherwise returns the texts to insert now (possibly empty: a chunk
 *   consumed into the paste buffer or held as a partial marker).
 * Partial start/end markers split across chunks are held, not inserted.
 * Paste content is normalized (CRLF→LF, ANSI stripped) and must be
 * inserted as text — it never triggers submit handling.
 */
export class PasteAccumulator {
  private buffer: string | null = null;
  private pending = '';

  feed(chunk: string): string[] | null {
    let rest = this.pending + chunk;
    this.pending = '';

    if (this.buffer === null && !rest.includes(PASTE_START)) {
      const hold = suffixPrefixHold(rest, PASTE_START, 3);
      if (hold === 0) return null;
      this.pending = rest.slice(rest.length - hold);
      const emit = rest.slice(0, rest.length - hold);
      return emit ? [normalizePaste(emit)] : [];
    }

    const inserts: string[] = [];
    for (;;) {
      if (this.buffer === null) {
        const start = rest.indexOf(PASTE_START);
        if (start < 0) {
          const hold = suffixPrefixHold(rest, PASTE_START, 3);
          this.pending = rest.slice(rest.length - hold);
          const emit = rest.slice(0, rest.length - hold);
          if (emit) inserts.push(normalizePaste(emit));
          return inserts;
        }
        const before = rest.slice(0, start);
        if (before) inserts.push(normalizePaste(before));
        this.buffer = '';
        rest = rest.slice(start + PASTE_START.length);
        continue;
      }

      const end = rest.indexOf(PASTE_END);
      if (end < 0) {
        const hold = suffixPrefixHold(rest, PASTE_END, 1);
        this.buffer += rest.slice(0, rest.length - hold);
        this.pending = rest.slice(rest.length - hold);
        return inserts;
      }
      this.buffer += rest.slice(0, end);
      inserts.push(normalizePaste(this.buffer));
      this.buffer = null;
      rest = rest.slice(end + PASTE_END.length);
      if (!rest) return inserts;
    }
  }

  get pasting(): boolean {
    return this.buffer !== null;
  }

  reset(): void {
    this.buffer = null;
    this.pending = '';
  }
}
