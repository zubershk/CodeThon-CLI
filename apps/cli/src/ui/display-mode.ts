/**
 * Display mode resolution (P3-12): one pure function of env + stream
 * capability deciding color, motion, and surface for presenter/REPL/
 * spinner/bell consumers. Precedence (documented, tested):
 * screen-reader and TERM=dumb disable color+motion outright;
 * FORCE_COLOR (non-"0"/"false") re-enables color over NO_COLOR and
 * non-TTY; otherwise color requires a TTY and no NO_COLOR presence
 * (NO_COLOR disables by presence alone, per its spec, even when empty).
 */

export type SurfaceMode = 'scrollback' | 'screen-reader';

export interface DisplayMode {
  color: boolean;
  motion: boolean;
  bell: boolean;
  surface: SurfaceMode;
}

export interface DisplayEnvLike {
  [key: string]: string | undefined;
}

export function resolveDisplayMode(
  env: DisplayEnvLike,
  opts: { isTTY: boolean },
): DisplayMode {
  const screenReader = env.CODETHON_SCREEN_READER === '1';
  const dumb = (env.TERM || '').toLowerCase() === 'dumb';
  const ci = env.CI === 'true' || env.CI === '1';
  const forceColor = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0' && env.FORCE_COLOR.toLowerCase() !== 'false';
  const noColor = env.NO_COLOR !== undefined;

  const color = !screenReader && !dumb && (forceColor ? true : noColor ? false : opts.isTTY);
  const motion = !screenReader && !dumb && !ci && env.CODETHON_REDUCED_MOTION !== '1';

  return {
    color,
    motion,
    bell: motion,
    surface: screenReader ? 'screen-reader' : 'scrollback',
  };
}

/** Resolve the display mode for the current process streams. */
export function currentDisplayMode(): DisplayMode {
  return resolveDisplayMode(process.env, { isTTY: Boolean(process.stdout.isTTY) });
}
