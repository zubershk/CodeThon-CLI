/**
 * Terminal title updates (OSC 0): lets the tab/title bar show what ct is
 * doing, so a long run stays visible while the terminal is in the
 * background. Supported by Windows Terminal, iTerm, GNOME Terminal, etc.;
 * unknown terminals ignore the sequence, and non-TTY output never gets it.
 */

const MAX_TITLE = 120;

/**
 * OSC 0 sequence terminated by BEL. Control characters are stripped and
 * whitespace collapsed first: a goal or path must never inject terminal
 * escapes through the title. Empty titles fall back to the app name.
 */
export function titleSequence(title: string): string {
  const safe = title
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE);
  return `\x1b]0;${safe || 'ct'}\x07`;
}

/** Update the terminal title (no-op when the stream is not a TTY). */
export function setTerminalTitle(title: string, stream: NodeJS.WriteStream = process.stdout): void {
  if (!stream.isTTY) return;
  stream.write(titleSequence(title));
}
