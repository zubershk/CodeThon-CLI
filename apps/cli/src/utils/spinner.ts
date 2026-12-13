import ora from 'ora';
import chalk from 'chalk';
import { stripAnsi } from '../ui/terminal-text';
import { currentDisplayMode } from '../ui/display-mode';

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
        console.log(`  ◆ ${plain(msg)}`);
      },
      fail: (msg?: string) => {
        console.log(`  ■ ${plain(msg)}`);
      },
      info: (msg: string) => {
        console.log(`  ▶ ${plain(msg)}`);
      },
      update: (_msg: string) => {
        /* milestone-only in degraded mode */
      },
      stop: () => {
        /* no-op */
      },
    };
  }

  const spinner = ora({
    text: `${chalk.hex('#74d7ff')('\u25C6')}  ${text}`,
    color: 'cyan',
    spinner: {
      interval: 80,
      frames: ['\u25F0', '\u25F1', '\u25F2', '\u25F3'],
    },
  });

  return {
    start: () => {
      spinner.start();
      return spinner;
    },
    succeed: (msg?: string) => {
      spinner.succeed(chalk.hex('#82f7a6')(`${msg || text}`));
    },
    fail: (msg?: string) => {
      spinner.fail(chalk.hex('#ff5c7a')(`${msg || text}`));
    },
    info: (msg: string) => {
      spinner.info(chalk.hex('#74d7ff')(msg));
    },
    update: (msg: string) => {
      spinner.text = `${chalk.hex('#74d7ff')('\u25C6')}  ${msg}`;
    },
    stop: () => {
      spinner.stop();
    },
  };
}
