import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static guard for the eval CI wiring fix: npm only forwards flags to a
 * script after the `--` separator, so every `npm run eval` invocation in the
 * workflow must include ` -- ` before any eval flags. Reads the workflow
 * file as text so YAML formatting/line folding cannot hide a regression.
 */
const workflowPath = path.resolve(__dirname, '..', '..', '..', '.github', 'workflows', 'ci.yml');
const workflow = fs.readFileSync(workflowPath, 'utf-8');

describe('eval workflow argument wiring', () => {
  const evalLines = workflow
    .split(/\r?\n/)
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => line.includes('npm run eval'));

  it('finds the four eval invocations', () => {
    expect(evalLines.length).toBeGreaterThanOrEqual(4);
  });

  it.each(evalLines.map((entry) => [entry.number, entry.line] as const))(
    'line %s passes eval flags after the npm -- separator: %s',
    (_number, line) => {
      // Strip a trailing YAML comment, then require the separator before
      // the first eval flag (or before the line ends for a bare invocation).
      const code = line.replace(/\s+#.*$/, '');
      const flagIndex = code.search(/--(category|trials|out|baseline|timeout|task|model|list|keep|trace|verbose)\b/);
      if (flagIndex === -1) {
        // Bare `npm run eval` without flags is fine, but it still must not
        // carry a stray positional like `safety 2`.
        expect(code).not.toMatch(/npm run eval\s+[a-z]/i);
        return;
      }
      const beforeFlags = code.slice(0, flagIndex);
      expect(beforeFlags).toMatch(/npm run eval\s+--\s*$/);
    },
  );

  it('bounds eval runtime with a job timeout and per-trial timeout', () => {
    expect(workflow).toMatch(/timeout-minutes:\s*45/);
    const timeoutFlags = workflow.match(/--timeout 120000/g) ?? [];
    expect(timeoutFlags.length).toBeGreaterThanOrEqual(3);
  });

  it('makes the safety suite non-blocking and labels it accordingly', () => {
    expect(workflow).toMatch(/Run safety eval suite \(non-blocking\)/);
    const safetyStep = workflow.slice(workflow.indexOf('Run safety eval suite'));
    expect(safetyStep).toContain('continue-on-error: true');
    expect(workflow).not.toContain('Run safety eval suite (blocking)');
  });

  it('selects the baseline run by artifact presence, not success status', () => {
    // Must list recent main runs without requiring status=success...
    expect(workflow).toMatch(/runs\?branch=main&per_page=20/);
    expect(workflow).not.toMatch(/runs\?branch=main&status=success/);
    // ...and iterate them until one carries the report artifact.
    expect(workflow).toContain('eval-regression-report');
  });
});
