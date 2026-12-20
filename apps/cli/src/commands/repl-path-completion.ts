/**
 * File-path Tab completion (pure core): given the word before the cursor and
 * a listing of one directory, compute the completion. The caller reads the
 * filesystem (and decides which directory the partial points into), so the
 * matching and common-prefix rules stay unit-testable.
 */

export interface PathEntry {
  name: string;
  isDir: boolean;
}

export interface PathCompletion {
  /** Replacement for the partial word (dir part kept), when there is progress. */
  completed?: string;
  /** Matching entry names in the target directory, for listing. */
  candidates: string[];
}

/** Longest common prefix of the given strings ('' for none). */
function commonPrefix(values: string[]): string {
  if (values.length === 0) return '';
  let prefix = values[0];
  for (const value of values.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < value.length && prefix[i] === value[i]) i++;
    prefix = prefix.slice(0, i);
    if (!prefix) break;
  }
  return prefix;
}

export function completePath(partial: string, entries: PathEntry[]): PathCompletion {
  // Split off the directory part, keeping the separator in the output.
  const slash = Math.max(partial.lastIndexOf('/'), partial.lastIndexOf('\\'));
  const dirPart = slash >= 0 ? partial.slice(0, slash + 1) : '';
  const base = partial.slice(slash + 1);
  const wantsHidden = base.startsWith('.');

  const matches = entries.filter(
    (entry) => entry.name.startsWith(base) && (wantsHidden || !entry.name.startsWith('.')),
  );
  const candidates = matches.map((entry) => entry.name);
  if (matches.length === 0) return { candidates };

  const withSlash = (name: string): { name: string; isDir: boolean } | undefined =>
    matches.find((m) => m.name === name);
  if (matches.length === 1) {
    const only = matches[0];
    return { completed: `${dirPart}${only.name}${only.isDir ? '/' : ''}`, candidates };
  }

  // Several: extend to the longest common prefix, appending '/' when the
  // extension lands exactly on a unique directory name.
  const prefix = commonPrefix(candidates);
  if (prefix.length <= base.length) return { candidates };
  const hit = withSlash(prefix);
  return { completed: `${dirPart}${prefix}${hit?.isDir ? '/' : ''}`, candidates };
}
