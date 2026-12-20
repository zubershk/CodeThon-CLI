/**
 * Ctrl+R reverse history search (pure core): the REPL keypress handler
 * owns rendering and the editor; this module owns the matching rules.
 */

export interface ReverseSearchState {
  active: boolean;
  query: string;
  /** History index of the current match, null when nothing matched. */
  matchIndex: number | null;
}

export function createReverseSearchState(): ReverseSearchState {
  return { active: false, query: '', matchIndex: null };
}

/**
 * Newest history entry containing `query` (case-insensitive substring),
 * searching strictly older than `from` (exclusive; default: whole history).
 * Empty query matches any entry. Returns null when nothing matches.
 */
export function searchBackward(history: string[], query: string, from: number = history.length): number | null {
  const needle = query.toLowerCase();
  const start = Math.min(from, history.length) - 1;
  for (let i = start; i >= 0; i--) {
    if (history[i].toLowerCase().includes(needle)) return i;
  }
  return null;
}
