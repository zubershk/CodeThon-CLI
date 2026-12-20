/**
 * Canonical status markers (README "Terminal UI" table is the user-facing
 * copy of this). One marker per line: the logger prefix IS the status, so
 * messages must never embed a second one.
 */
export const GLYPHS = {
  success: '◆',
  warning: '▲',
  error: '■',
  active: '●',
  info: '▶',
  muted: '│',
} as const;

export type GlyphName = keyof typeof GLYPHS;

/**
 * Compact elapsed time for live spinners: empty under a second (nothing to
 * say yet), then "3s", "59s", "1m 1s", "62m 5s".
 */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return '';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
}
