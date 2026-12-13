/**
 * Terminal text measurement on grapheme clusters and display width
 * (P3-04; formerly UTF-16 code-unit math, which misaligned CJK/wide
 * characters and could split surrogate pairs).
 *
 * Width convention: a grapheme is 2 cells when any constituent is a
 * wide (East-Asian Wide/Fullwidth) or Extended_Pictographic codepoint,
 * or carries U+FE0F (emoji presentation); otherwise 1. Control-only
 * graphemes are 0, tab is 1. ANSI escape sequences are zero-width.
 * All whole-string helpers strip ANSI first where the legacy behavior
 * did (truncateText/wrapText return plain text); slice/pad helpers are
 * ANSI-aware so styled strings keep their codes.
 */

export function stripAnsi(text: string): string {
  return text.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

const ANSI_SEGMENT_RE = /(\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]))/g;

const segmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;

/** Split into grapheme clusters (never splits surrogate pairs, ZWJ sequences, flags, or combining sequences). */
export function segmentGraphemes(text: string): string[] {
  if (!segmenter) return Array.from(text);
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

const WIDE_RANGES: Array<[number, number]> = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe52],
  [0xfe54, 0xfe66],
  [0xfe68, 0xfe6b],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4f],
  [0x17000, 0x187f7],
  [0x18800, 0x18cd5],
  [0x1b000, 0x1b2fb],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f200, 0x1f202],
  [0x1f210, 0x1f23b],
  [0x1f240, 0x1f248],
  [0x1f250, 0x1f251],
  [0x1f260, 0x1f265],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

export function graphemeWidth(grapheme: string): number {
  if (!grapheme) return 0;
  if (grapheme === '\t') return 1;
  const codePoints = Array.from(grapheme, (ch) => ch.codePointAt(0) ?? 0);
  if (codePoints.length > 0 && codePoints.every((cp) => cp < 32 || (cp >= 0x7f && cp < 0xa0))) return 0;
  if (grapheme.includes('\uFE0F')) return 2;
  if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme)) return 2;
  if (codePoints.some((cp) => WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi))) return 2;
  return 1;
}

function isAnsiSegment(segment: string): boolean {
  return segment.startsWith('\x1B');
}

/** Grapheme segments with ANSI sequences kept as separate zero-width segments. */
function graphemeSegmentsWithAnsi(text: string): string[] {
  const parts = text.split(ANSI_SEGMENT_RE).filter((part) => part.length > 0);
  const out: string[] = [];
  for (const part of parts) {
    if (isAnsiSegment(part)) out.push(part);
    else out.push(...segmentGraphemes(part));
  }
  return out;
}

/** Display width in terminal cells (ANSI ignored). */
export function stringWidth(text: string): number {
  let total = 0;
  for (const segment of graphemeSegmentsWithAnsi(text)) {
    if (!isAnsiSegment(segment)) total += graphemeWidth(segment);
  }
  return total;
}

/** Longest prefix fitting maxWidth cells; never splits a grapheme. ANSI sequences pass through zero-width. */
export function sliceByDisplayWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  let used = 0;
  let out = '';
  for (const segment of graphemeSegmentsWithAnsi(text)) {
    if (isAnsiSegment(segment)) {
      out += segment;
      continue;
    }
    const w = graphemeWidth(segment);
    if (used + w > maxWidth) break;
    out += segment;
    used += w;
  }
  return out;
}

/** Pad with spaces to the target display width (styled text preserved; existing wider text unchanged). */
export function padByDisplayWidth(text: string, width: number): string {
  const missing = width - stringWidth(text);
  return missing > 0 ? text + ' '.repeat(missing) : text;
}

export function truncateText(text: string, width: number): string {
  const plain = stripAnsi(text);
  if (width <= 0) return '';
  if (stringWidth(plain) <= width) return plain;
  if (width === 1) return '…';
  return sliceByDisplayWidth(plain, width - 1) + '…';
}

export function wrapText(text: string, width: number): string[] {
  const plain = stripAnsi(text).replace(/\r/g, '');
  if (width <= 0) return [''];

  const sourceLines = plain.split('\n');
  const wrapped: string[] = [];

  for (const line of sourceLines) {
    if (!line) {
      wrapped.push('');
      continue;
    }

    let remaining = line;
    while (stringWidth(remaining) > width) {
      // Last space whose preceding width fits (mirrors the legacy
      // lastIndexOf(' ', width) semantics, including a space exactly at
      // the boundary), measured in grapheme widths.
      const graphemes = segmentGraphemes(remaining);
      let used = 0;
      let splitGrapheme = -1;
      for (let i = 0; i < graphemes.length; i++) {
        if (graphemes[i] === ' ' && used <= width) splitGrapheme = i;
        used += graphemeWidth(graphemes[i]);
        if (used > width) break;
      }
      if (splitGrapheme > 0) {
        wrapped.push(graphemes.slice(0, splitGrapheme).join('').trimEnd());
        remaining = graphemes.slice(splitGrapheme).join('').trimStart();
        continue;
      }
      const prefix = sliceByDisplayWidth(remaining, width);
      if (!prefix) {
        // Single grapheme wider than the line: emit it whole to guarantee progress.
        const first = graphemes[0] ?? '';
        wrapped.push(first);
        remaining = remaining.slice(first.length).trimStart();
        continue;
      }
      wrapped.push(prefix.trimEnd());
      remaining = remaining.slice(prefix.length).trimStart();
    }
    wrapped.push(remaining);
  }

  return wrapped.length > 0 ? wrapped : [''];
}

export interface PromptLayout {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
}

/**
 * Lay out prompt input over terminal lines. `cursorPos` is a GRAPHEME
 * index (not a UTF-16 code-unit index); callers with code-unit cursors
 * convert via segmentGraphemes(input.slice(0, cursor)).length.
 */
export function buildPromptLayout(
  input: string,
  cursorPos: number,
  terminalWidth: number,
  promptWidth: number,
): PromptLayout {
  const safeWidth = Math.max(8, terminalWidth);
  const graphemes = segmentGraphemes(input);
  const lines: string[] = [];
  let current = '';
  let row = 0;
  let col = 0;
  let cursorRow = 0;
  let cursorCol = promptWidth;

  const cursorGrapheme = Math.max(0, Math.min(cursorPos, graphemes.length));

  const flushLine = () => {
    lines.push(current);
    current = '';
    row++;
    col = 0;
  };

  for (let i = 0; i <= graphemes.length; i++) {
    if (i === cursorGrapheme) {
      cursorRow = row;
      cursorCol = row === 0 ? promptWidth + col : col;
    }

    if (i === graphemes.length) break;

    const grapheme = graphemes[i];
    if (grapheme === '\n' || grapheme === '\r' || grapheme === '\r\n') {
      flushLine();
      continue;
    }

    const lineWidth = row === 0 ? safeWidth - promptWidth : safeWidth;
    if (lineWidth <= 0) {
      lines.push('');
      row++;
      col = 0;
    }

    const gw = graphemeWidth(grapheme);
    const maxWidthBefore = row === 0 ? safeWidth - promptWidth : safeWidth;
    if (maxWidthBefore > 0 && col > 0 && col + gw > maxWidthBefore) {
      flushLine();
    }

    current += grapheme;
    col += gw;

    const maxWidth = row === 0 ? safeWidth - promptWidth : safeWidth;
    if (maxWidth > 0 && col >= maxWidth) {
      flushLine();
    }
  }

  lines.push(current);

  if (cursorGrapheme === graphemes.length) {
    cursorRow = row;
    cursorCol = row === 0 ? promptWidth + col : col;
  }

  return {
    lines,
    cursorRow,
    cursorCol,
  };
}
