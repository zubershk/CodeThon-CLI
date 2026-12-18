#!/usr/bin/env node
/**
 * Standalone-binary release builder (#183, epic #159): Node SEA.
 * Production version of scripts/binary-spike-sea.mjs (ADR 0003).
 *
 *   node scripts/build-sea-binary.mjs [--out <dir>]
 *
 * Builds the fully-bundled CJS entry (tsup noExternal: all — the npm
 * ESM bundle externalizes deps and cannot be a SEA entry on Node 22),
 * injects it as a NODE_SEA_BLOB into a copy of the current platform's
 * Node binary via postject, smokes the result (--version), and writes
 * SHA256SUMS next to the artifact in the output dir.
 *
 * Platform notes (per ADR 0003): injection is per-platform — run this
 * on each target OS (CI matrix: windows/ubuntu/macos runners, Node 22).
 * Requires: root `npm ci` (tsup), Node >= 20 (current LTS recommended;
 * Node 22 macOS-arm64 SEA binaries segfault on current runners).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLATFORM_LABELS = { win32: 'windows', linux: 'linux', darwin: 'darwin' };

/** Node platform -> release label. Throws on unsupported platforms. */
export function platformLabel(platform) {
  const label = PLATFORM_LABELS[platform];
  if (!label) throw new Error(`unsupported platform: ${platform}`);
  return label;
}

/** Release artifact file name: ct-<os>-<arch>[.exe]. */
export function artifactName(platform, arch) {
  return `ct-${platformLabel(platform)}-${arch}${platform === 'win32' ? '.exe' : ''}`;
}

/** One SHA256SUMS line (standard sha256sum format: hash, two spaces, name). */
export function checksumLine(hashHex, fileName) {
  return `${hashHex}  ${fileName}\n`;
}

/** Parse CLI args. Returns exactly { outDir, help }; unknown flags throw. */
export function parseArgs(argv) {
  let outDir = null;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--out requires a directory value');
      outDir = value;
      i++;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
      if (!outDir) throw new Error('--out requires a directory value');
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { outDir, help };
}

const USAGE = `Usage: node scripts/build-sea-binary.mjs [--out <dir>]

Builds a standalone ct binary (Node SEA) for the current platform and
writes SHA256SUMS next to it. Default output dir: <repo>/dist-sea.`;

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Non-throwing probe run; logs one result line for stage isolation. */
function probeRun(label, file, args) {
  const r = spawnSync(file, args, { encoding: 'utf-8', timeout: 30_000 });
  console.log(
    `probe ${label}: status=${r.status} signal=${r.signal ?? '-'} out=${String(r.stdout ?? '').trim().slice(0, 80)} err=${String(r.stderr ?? '').trim().slice(0, 120)}`,
  );
  return r;
}

/** Dump the newest macOS crash report (.ips), if one exists. */
function dumpCrashReport() {
  // ReportCrash writes asynchronously; give it a moment to flush.
  spawnSync('sleep', ['3']);
  for (const dir of [
    path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports'),
    '/Library/Logs/DiagnosticReports',
  ]) {
    try {
      const reports = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.ips'))
        .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      if (reports.length === 0) continue;
      const latest = reports[0].f;
      console.log(
        `probe crash-report: ${path.join(dir, latest)}\n${fs.readFileSync(path.join(dir, latest), 'utf-8').slice(0, 6000)}`,
      );
      return;
    } catch {
      /* try next location */
    }
  }
  console.log('probe crash-report: none');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor < 20) throw new Error(`Node >= 20 required (got ${process.versions.node})`);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cliRoot = path.join(repoRoot, 'apps', 'cli');
  const outDir = args.outDir ? path.resolve(process.cwd(), args.outDir) : path.join(repoRoot, 'dist-sea');
  const version = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf-8')).version;
  const name = artifactName(process.platform, process.arch);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-sea-'));
  try {
    console.log(`work dir: ${work}`);
    // Fully-bundled CJS via the tsup API. Import AFTER chdir: tsup/
    // esbuild resolve entries against the cwd captured at import time.
    process.chdir(cliRoot);
    const { build } = await import('tsup');
    const cjsDir = path.join(work, 'cjs');
    const seaMain = path.join(cjsDir, 'index.cjs');
    await build({
      entry: ['src/index.ts'],
      format: ['cjs'],
      outDir: cjsDir,
      clean: true,
      dts: false,
      sourcemap: false,
      minify: true,
      splitting: false,
      loader: { '.txt': 'text' },
      noExternal: [/.*/],
      target: 'node20',
      platform: 'node',
      bundle: true,
      treeshake: true,
      silent: true,
    });
    console.log(`cjs bundle bytes: ${fs.statSync(seaMain).size}`);

    // Standalone gate: the bundle must run from a bare temp dir with no
    // node_modules before it is worth injecting.
    const standalone = spawnSync(process.execPath, [seaMain, '--version'], { encoding: 'utf-8', cwd: work });
    if (standalone.status !== 0 || String(standalone.stdout).trim() !== version) {
      throw new Error(
        `standalone CJS check failed (exit ${standalone.status}): ${String(standalone.stdout).trim()} != ${version}`,
      );
    }
    console.log(`standalone cjs --version: ${version}`);

    const blob = path.join(work, 'sea-prep.blob');
    const seaConfig = path.join(work, 'sea-config.json');
    fs.writeFileSync(
      seaConfig,
      JSON.stringify({ main: seaMain, output: blob, disableExperimentalSEAWarning: true }, null, 2),
    );
    execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit', cwd: cliRoot });

    fs.mkdirSync(outDir, { recursive: true });
    const exe = path.join(outDir, name);
    fs.copyFileSync(process.execPath, exe);
    if (process.platform === 'darwin') probeRun('plain-copy (uninjected)', exe, ['--version']);

    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const postjectArgs = [
      '-y',
      // Latest postject, unpinned (matches the spike and Node's SEA docs).
      'postject',
      exe,
      'NODE_SEA_BLOB',
      blob,
      '--sentinel-fuse',
      'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ];
    if (process.platform === 'darwin') {
      postjectArgs.push('--macho-segment-name', 'NODE_SEA_SECTION');
      // Strip the signature up front: injected binaries segfault on this
      // runner's macOS/Node (stage probes: uninjected copy runs, injected
      // crashes) — postject's own signature-removal path is the suspect.
      execFileSync('codesign', ['--remove-signature', exe], { stdio: 'inherit' });
    }
    execFileSync(npx, postjectArgs, { stdio: 'inherit', shell: process.platform === 'win32', cwd: cliRoot });

    if (process.platform === 'darwin') {
      const injectedProbe = probeRun('injected-unsigned', exe, ['--version']);
      if (injectedProbe.status !== 0) {
        // Crash forensics: backtrace under lldb (CI writes no .ips reports).
        const lldb = spawnSync('lldb', ['--batch', '-o', 'run', '-o', 'bt all', '--', exe, '--version'], {
          encoding: 'utf-8',
          timeout: 120_000,
        });
        const text = `${lldb.stdout ?? ''}${lldb.stderr ?? ''}`;
        console.log(`probe lldb backtrace:\n${text.slice(-6000)}`);
      }
      // postject invalidates the Mach-O signature, so the binary must be
      // (ad-hoc) re-signed to launch under Gatekeeper. Real Developer ID
      // signing + notarization is #184.
      execFileSync('codesign', ['--force', '--sign', '-', exe], { stdio: 'inherit' });
      execFileSync('codesign', ['--verify', '--verbose=2', exe], { stdio: 'inherit' });
      console.log('ad-hoc codesigned (macOS)');
      // Mach-O diagnostics (informational; smoke below is the gate).
      for (const [bin, args] of [
        ['file', [exe]],
        ['codesign', ['-dvv', exe]],
        ['otool', ['-l', exe]],
      ]) {
        const diag = spawnSync(bin, args, { encoding: 'utf-8' });
        const text = `${diag.stdout ?? ''}${diag.stderr ?? ''}`;
        const shown =
          bin === 'otool'
            ? text
                .split(/(?=Load command \d+)/)
                .filter((block) => block.includes('NODE_SEA'))
                .join('\n')
            : text.trim();
        console.log(`--- ${bin} ${args.join(' ')} ---\n${shown}`);
      }
    }

    // Smoke the injected binary (bare home, like CI).
    const smokeEnv = { ...process.env, CODETHON_HOME: path.join(work, 'home') };
    const smoke = spawnSync(exe, ['--version'], { encoding: 'utf-8', env: smokeEnv, cwd: work, timeout: 60_000 });
    if (smoke.status !== 0 || String(smoke.stdout).trim() !== version) {
      const detail = [
        smoke.signal ? `signal=${smoke.signal}` : '',
        smoke.error ? `error=${smoke.error.message}` : '',
        smoke.stderr ? `stderr=${String(smoke.stderr).trim().slice(0, 200)}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      if (process.platform === 'darwin') dumpCrashReport();
      throw new Error(
        `SEA smoke failed (exit ${smoke.status})${detail ? ` (${detail})` : ''}: ${String(smoke.stdout).trim()} != ${version}`,
      );
    }
    console.log(`sea --version: ${version}`);

    const hash = sha256File(exe);
    const sumsPath = path.join(outDir, 'SHA256SUMS');
    fs.writeFileSync(sumsPath, checksumLine(hash, name));
    console.log(`artifact: ${exe} (${fs.statSync(exe).size} bytes)`);
    console.log(`sha256:   ${hash}`);
    console.log(`wrote ${sumsPath}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsScript) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
