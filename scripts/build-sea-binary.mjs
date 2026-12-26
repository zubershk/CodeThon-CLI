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
 * Requires: root `npm ci` (tsup), Node >= 20 (22 LTS in CI).
 * macOS note: the injection segment must be named NODE_SEA — that is
 * the literal macho_segment_name Node's SEA loader looks up
 * (src/node_sea.cc); NODE_SEA_SECTION (older docs) yields a null blob
 * and a startup SIGSEGV in SeaDeserializer.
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

/** macOS signing identity: Developer ID from env, else ad-hoc (`-`). */
export function resolveMacIdentity(env) {
  const identity = (env.MACOS_SIGN_IDENTITY || '').trim();
  return identity || '-';
}

/** codesign argv: hardened runtime + entitlements; timestamp only for real identities. */
export function macCodesignArgs({ identity, entitlementsPath, exe }) {
  const args = ['--force', '--options', 'runtime'];
  if (identity !== '-') args.push('--timestamp');
  args.push('--entitlements', entitlementsPath, '--sign', identity, exe);
  return args;
}

/** Notarize only when the full App Store Connect API key set is present. */
export function shouldNotarize(env) {
  return Boolean(env.MACOS_ASC_KEY_ID && env.MACOS_ASC_ISSUER_ID && env.MACOS_ASC_KEY_PATH);
}

/** Windows Authenticode PFX path from env, or null when signing is disabled. */
export function windowsPfxPath(env) {
  return env.WINDOWS_PFX_PATH ? env.WINDOWS_PFX_PATH : null;
}

/** signtool argv: SHA256 + RFC 3161 timestamp; /p only when a password exists. */
export function windowsSigntoolArgs({ pfxPath, password, exe }) {
  const args = ['sign', '/fd', 'SHA256', '/tr', 'http://timestamp.digicert.com', '/td', 'SHA256', '/f', pfxPath];
  if (password) args.push('/p', password);
  args.push(exe);
  return args;
}

/** Newest signtool.exe under Windows Kits (either Program Files root).
 * Prefers the host arch dir (arm64 runners ship arm64 Kits), then x64. */
function findSigntool() {
  const roots = [];
  if (process.env['ProgramFiles(x86)']) roots.push(path.join(process.env['ProgramFiles(x86)'], 'Windows Kits', '10', 'bin'));
  if (process.env.ProgramFiles) roots.push(path.join(process.env.ProgramFiles, 'Windows Kits', '10', 'bin'));
  const archDirs = process.arch === 'arm64' ? ['arm64', 'x64'] : ['x64', 'arm64'];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const version of fs.readdirSync(root).sort().reverse()) {
      for (const arch of archDirs) {
        const candidate = path.join(root, version, arch, 'signtool.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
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
      JSON.stringify(
        {
          main: seaMain,
          output: blob,
          disableExperimentalSEAWarning: true,
          // V8 code cache: skips recompiling the bundled JS on every start.
          useCodeCache: true,
        },
        null,
        2,
      ),
    );
    execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit', cwd: cliRoot });

    fs.mkdirSync(outDir, { recursive: true });
    const exe = path.join(outDir, name);
    fs.copyFileSync(process.execPath, exe);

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
    // Node's loader uses macho_segment_name "NODE_SEA" (src/node_sea.cc).
    if (process.platform === 'darwin') postjectArgs.push('--macho-segment-name', 'NODE_SEA');
    execFileSync(npx, postjectArgs, { stdio: 'inherit', shell: process.platform === 'win32', cwd: cliRoot });

    if (process.platform === 'win32') {
      // Authenticode signing (ADR 0005) when a PFX is provided via env;
      // the workflow decodes WINDOWS_PFX_BASE64 to a temp file. Runs
      // before smoke + hashing so SHA256SUMS matches the shipped bytes.
      const pfxPath = windowsPfxPath(process.env);
      if (pfxPath) {
        const signtool = findSigntool();
        if (!signtool) throw new Error('WINDOWS_PFX_PATH set but signtool.exe not found under Windows Kits');
        execFileSync(
          signtool,
          windowsSigntoolArgs({ pfxPath, password: process.env.WINDOWS_PFX_PASSWORD || '', exe }),
          { stdio: 'inherit' },
        );
        execFileSync(signtool, ['verify', '/pa', '/v', exe], { stdio: 'inherit' });
        console.log('authenticode signed (Windows)');
      }
    }

    if (process.platform === 'darwin') {
      // postject invalidates the Mach-O signature, so the binary must be
      // re-signed to launch under Gatekeeper: ad-hoc by default, Developer
      // ID when MACOS_SIGN_IDENTITY is set, plus notarization + stapling
      // when the ASC API key env set is complete (ADR 0005, #192). The
      // hardened-runtime entitlements (scripts/sea-entitlements.plist)
      // are applied in every mode so the set Node SEA needs is exercised
      // in CI before certificates exist.
      const entitlements = path.join(repoRoot, 'scripts', 'sea-entitlements.plist');
      const identity = resolveMacIdentity(process.env);
      execFileSync('codesign', macCodesignArgs({ identity, entitlementsPath: entitlements, exe }), {
        stdio: 'inherit',
      });
      execFileSync('codesign', ['--verify', '--verbose=2', exe], { stdio: 'inherit' });
      console.log(identity === '-' ? 'ad-hoc codesigned (macOS)' : `Developer ID signed (macOS): ${identity}`);
      if (shouldNotarize(process.env)) {
        const zip = path.join(work, `${name}.zip`);
        execFileSync('ditto', ['-c', '-k', '--keepParent', exe, zip], { stdio: 'inherit' });
        execFileSync(
          'xcrun',
          [
            'notarytool',
            'submit',
            zip,
            '--api-key-id',
            process.env.MACOS_ASC_KEY_ID,
            '--api-issuer',
            process.env.MACOS_ASC_ISSUER_ID,
            '--api-key',
            process.env.MACOS_ASC_KEY_PATH,
            '--wait',
          ],
          { stdio: 'inherit' },
        );
        execFileSync('xcrun', ['stapler', 'staple', exe], { stdio: 'inherit' });
        execFileSync('xcrun', ['stapler', 'validate', exe], { stdio: 'inherit' });
        // Gatekeeper acceptance is part of the #192 acceptance criteria
        // (spctl/signtool verification passes); stapler only proves the
        // ticket exists, spctl proves the OS would run the binary.
        execFileSync('spctl', ['--assess', '--type', 'execute', '--verbose=2', exe], { stdio: 'inherit' });
        console.log('notarized + stapled (macOS)');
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
