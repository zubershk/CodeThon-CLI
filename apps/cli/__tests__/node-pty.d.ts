/**
 * Ambient declaration for the OPTIONAL, dev-only `node-pty` spike
 * (#108). The package is intentionally not in package.json (no native
 * build steps in `npm ci`); `pty-smoke.test.ts` loads it dynamically
 * only when CODETHON_PTY_TESTS=1. This declaration lets the
 * test-inclusive typecheck (P5-01) pass on clean installs where the
 * package is absent. Runtime behavior is unchanged: absent package →
 * the gated suite skips.
 */
declare module 'node-pty' {
  export function spawn(file: string, args: string[], options?: Record<string, unknown>): unknown;
}
