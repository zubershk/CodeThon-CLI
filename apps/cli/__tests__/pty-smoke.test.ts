import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

/**
 * Gated real-PTY smoke tests (P3-15, #108) — advisory, never part of
 * the required PR gate. Run manually (see .github/workflows/pty-smoke.yml):
 *
 *   cd apps/cli && npm i -D node-pty   # dev-only spike dependency
 *   npm run build
 *   CODETHON_PTY_TESTS=1 npx vitest run __tests__/pty-smoke.test.ts
 *
 * (PowerShell: `$env:CODETHON_PTY_TESTS=1; npx vitest run ...`)
 *
 * Scenarios: version banner under a real PTY; printed sentinel
 * survives resize (no ESC c / alt-screen repaints); bracketed paste
 * does not submit until Enter. Approval/steering PTY flows are
 * covered in-process by fake-terminal.test.ts (PR-gated).
 */

const enabled = process.env.CODETHON_PTY_TESTS === '1';

// Dynamic, optional: node-pty is a dev-only spike and is not installed
// by default (`npm ci` stays free of native build steps).
const ptyMod: any = enabled ? await import('node-pty').catch(() => null) : null;

const DIST_INDEX = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const NODE = process.execPath;

interface PtyProcess {
  onData: (cb: (data: string) => void) => void;
  onExit: (cb: (e: { exitCode: number }) => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
}

function collect(proc: PtyProcess): { text: () => string } {
  let buf = '';
  proc.onData((d) => {
    buf += d;
  });
  return { text: () => buf };
}

function waitFor(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (pred()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timed out waiting for PTY output'));
      }
    }, 25);
  });
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!enabled || !ptyMod)('PTY smoke (gated, advisory #108)', () => {
  it('runs ct --version under a real PTY', async () => {
    const proc: PtyProcess = ptyMod.spawn(NODE, [DIST_INDEX, '--version'], {
      name: 'xterm',
      cols: 80,
      rows: 24,
      env: { ...process.env, TERM: 'xterm-256color' },
    });
    const { text } = collect(proc);
    try {
      await waitFor(() => /\d+\.\d+\.\d+/.test(text()));
      expect(text()).not.toContain('\x1b[?1049h');
    } finally {
      proc.kill();
    }
  }, 20_000);

  it('printed sentinel survives resize with no clear/alternate-screen sequences', async () => {
    const script = 'console.log("SENTINEL-LINE"); setInterval(() => {}, 1000)';
    const proc: PtyProcess = ptyMod.spawn(NODE, ['-e', script], {
      name: 'xterm',
      cols: 80,
      rows: 24,
      env: { ...process.env, TERM: 'xterm-256color' },
    });
    const { text } = collect(proc);
    try {
      await waitFor(() => text().includes('SENTINEL-LINE'));
      proc.resize(140, 45);
      await delay(300);
      expect(text()).toContain('SENTINEL-LINE');
      expect(text()).not.toContain('\x1bc');
      expect(text()).not.toContain('\x1b[?1049h');
    } finally {
      proc.kill();
    }
  }, 20_000);

  it('bracketed paste does not submit until Enter', async () => {
    const script = [
      'const readline = require("readline");',
      'const rl = readline.createInterface({ input: process.stdin, terminal: true });',
      'rl.on("line", l => console.log("LINE:" + l));',
    ].join('\n');
    const proc: PtyProcess = ptyMod.spawn(NODE, ['-e', script], {
      name: 'xterm',
      cols: 80,
      rows: 24,
      env: { ...process.env, TERM: 'xterm-256color' },
    });
    const { text } = collect(proc);
    try {
      await delay(500);
      proc.write('\x1b[200~hello paste\x1b[201~');
      await delay(400);
      expect(text()).not.toContain('LINE:hello paste');
      proc.write('\r');
      await waitFor(() => text().includes('LINE:hello paste'));
    } finally {
      proc.kill();
    }
  }, 20_000);
});
