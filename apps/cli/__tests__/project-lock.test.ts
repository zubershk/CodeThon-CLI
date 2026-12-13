import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { getCurrentProjectId } from '../src/utils/config';
import { createProject, loadProject } from '../src/memory/project-store';
import { addBlocker, addOutput } from '../src/memory/session-store';

const suiteHome = process.env.CODETHON_HOME;
const tempDirs: string[] = [];

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-projlock-home-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  return home;
}

afterEach(() => {
  if (suiteHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = suiteHome;
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('project-state locking (#79)', () => {
  it('single-process mutators round-trip through the lock', () => {
    makeHome();
    const project = createProject('lock unit idea', 'node', '1 week', 'beginner');
    expect(getCurrentProjectId()).toBe(project.id);

    addBlocker('first blocker', 'low');
    addOutput('first output');
    addBlocker('second blocker', 'high');

    const loaded = loadProject(project.id)!;
    expect(loaded.blockers.map((b) => b.description)).toEqual(['first blocker', 'second blocker']);
    expect(loaded.outputs).toEqual(['first output']);
  });

  it('two concurrent writer processes lose no updates', async (ctx) => {
    const home = makeHome();
    const project = createProject('lock race idea', 'node', '1 week', 'beginner');

    const viteNodeEntry = path.join(process.cwd(), 'node_modules', 'vite-node', 'vite-node.mjs');
    if (!fs.existsSync(viteNodeEntry)) {
      if (typeof ctx?.skip === 'function') ctx.skip();
      return;
    }
    const storeUrl = pathToFileURL(path.join(process.cwd(), 'src', 'memory', 'session-store.ts')).href;
    const scriptPath = path.join(home, 'writer.ts');
    fs.writeFileSync(
      scriptPath,
      [
        `import { addBlocker, addOutput } from '${storeUrl}';`,
        'const mode = process.argv[2];',
        'const count = Number(process.argv[3] || "20");',
        'for (let i = 0; i < count; i++) {',
        "  if (mode === 'blocker') addBlocker('blocker-' + i, 'low');",
        "  else addOutput('output-' + i);",
        '}',
        '',
      ].join('\n'),
      'utf-8',
    );

    const runWriter = (mode: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [viteNodeEntry, scriptPath, mode, '20'], {
          cwd: process.cwd(),
          env: { ...process.env, CODETHON_HOME: home },
        });
        let stderr = '';
        child.stderr?.on('data', (d) => {
          stderr += String(d);
        });
        child.stdout?.on('data', () => {
          /* drain */
        });
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`writer ${mode} exited ${code}: ${stderr.slice(-600)}`)),
        );
      });

    await Promise.all([runWriter('blocker'), runWriter('output')]);

    const loaded = loadProject(project.id)!;
    expect(loaded.blockers).toHaveLength(20);
    expect(new Set(loaded.blockers.map((b) => b.description)).size).toBe(20);
    expect(loaded.outputs).toHaveLength(20);
    expect(new Set(loaded.outputs).size).toBe(20);
  }, 120_000);
});
