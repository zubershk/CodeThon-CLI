const { execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const cliRoot = path.resolve(__dirname);
const distFile = path.join(cliRoot, 'dist', 'index.js');
const watchDir = path.join(cliRoot, 'src');

let child = null;
let isBuilding = false;

function build() {
  if (isBuilding) return;
  isBuilding = true;
  console.log('\n\x1b[36m[dev]\x1b[0m Building...');
  try {
    execSync('npx tsup', { cwd: cliRoot, stdio: 'inherit' });
    isBuilding = false;
    console.log('\x1b[32m[dev]\x1b[0m Build complete. Restarting CLI...\n');
    restart();
  } catch (err) {
    isBuilding = false;
    console.error('\x1b[31m[dev]\x1b[0m Build failed:', err.message);
  }
}

function restart() {
  if (child) {
    try {
      child.kill('SIGTERM');
    } catch {}
    child = null;
  }
  if (!fs.existsSync(distFile)) {
    console.log('\x1b[33m[dev]\u001b[0m Waiting for dist/index.js...');
    return;
  }
  const args = process.argv.slice(2);
  console.log(`\x1b[36m[dev]\x1b[0m Running: node dist/index.js ${args.join(' ') || ''}\n`);
  child = spawn('node', [distFile, ...args], {
    cwd: cliRoot,
    stdio: 'inherit',
    env: { ...process.env },
  });
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      console.error(`\u001b[31m[dev]\u001b[0m CLI exited with code ${code}`);
    }
  });
}

function watch() {
  fs.watch(watchDir, { recursive: true }, (eventType, filename) => {
    if (!filename || !filename.endsWith('.ts')) return;
    console.log(`\x1b[33m[dev]\u001b[0m File changed: ${filename}`);
    build();
  });
}

if (require.main === module) {
  build();
  watch();
}

module.exports = { build, restart, watch };
