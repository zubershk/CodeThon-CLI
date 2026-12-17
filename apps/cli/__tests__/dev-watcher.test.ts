import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const devPath = path.join(__dirname, '..', 'src', 'dev.cjs');

describe('dev watcher (#dev-setup)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('dev.cjs exists', () => {
    expect(fs.existsSync(devPath)).toBe(true);
  });

  it('exports a build function', async () => {
    const mod = await import(devPath);
    expect(typeof mod.build).toBe('function');
  });

  it('exports a restart function', async () => {
    const mod = await import(devPath);
    expect(typeof mod.restart).toBe('function');
  });

  it('exports a watch function', async () => {
    const mod = await import(devPath);
    expect(typeof mod.watch).toBe('function');
  });
});
