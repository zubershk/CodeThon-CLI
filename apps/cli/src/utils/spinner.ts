import ora from 'ora';
import chalk from 'chalk';
import { stripAnsi } from '../ui/terminal-text';
import { currentDisplayMode } from '../ui/display-mode';
import { GLYPHS, formatElapsed } from '../ui/glyphs';

export function createSpinner(text: string) {
  // Reduced-motion / dumb / CI / screen-reader (#105): no animated
  // frames and no cursor manipulation — the spinner degrades to plain
  // textual status lines emitted at succeed/fail/info milestones.
  const mode = currentDisplayMode();
  if (!mode.motion) {
    const plain = (msg?: string) => stripAnsi(msg || text);
    return {
      start: () => undefined as never,
      succeed: (msg?: string) => {
        console.log(`  ${GLYPHS.success} ${plain(msg)}`);
      },
      fail: (msg?: string) => {
        console.log(`  ${GLYPHS.error} ${plain(msg)}`);
      },
      info: (msg: string) => {
        console.log(`  ${GLYPHS.info} ${plain(msg)}`);
      },
      update: (_msg: string) => {
        /* milestone-only in degraded mode */
      },
      stop: () => {
        /* no-op */
      },
    };
  }

  const startedAt = Date.now();
  let base = text;
  const render = (): string => {
    const elapsed = formatElapsed(Date.now() - startedAt);
    const suffix = elapsed ? ` ${chalk.hex('#899691')(elapsed)}` : '';
    return `${chalk.hex('#74d7ff')(GLYPHS.success)}  ${base}${suffix}`;
  };

  const spinner = ora({
    text: render(),
    color: 'cyan',
    spinner: {
      interval: 80,
      frames: ['\u25F0', '\u25F1', '\u25F2', '\u25F3'],
    },
  });

  // A once-a-second tick keeps the elapsed time honest while a long step
  // runs; unref'd so it never holds the process open.
  let ticker: ReturnType<typeof setInterval> | undefined;
  const stopTicker = (): void => {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
  };

  return {
    start: () => {
      spinner.start();
      stopTicker();
      ticker = setInterval(() => {
        spinner.text = render();
      }, 1000);
      ticker.unref?.();
      return spinner;
    },
    succeed: (msg?: string) => {
      stopTicker();
      spinner.succeed(chalk.hex('#82f7a6')(`${msg || text}`));
    },
    fail: (msg?: string) => {
      stopTicker();
      spinner.fail(chalk.hex('#ff5c7a')(`${msg || text}`));
    },
    info: (msg: string) => {
      spinner.info(chalk.hex('#74d7ff')(msg));
    },
    update: (msg: string) => {
      base = msg;
      spinner.text = render();
    },
    stop: () => {
      stopTicker();
      spinner.stop();
    },
  };
}
