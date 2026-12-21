import { describe, expect, it } from 'vitest';
import { runFirstRunSetup } from '../src/utils/first-run-setup';

function cancelError(): Error {
  const err = new Error('Prompt cancelled');
  err.name = 'PromptCancelledError';
  return err;
}

describe('runFirstRunSetup (#292)', () => {
  it('reports configured on success', async () => {
    expect(await runFirstRunSetup(async () => ({ success: true, message: 'ok' }))).toBe('configured');
  });

  it('reports incomplete when setup finishes without a usable provider', async () => {
    expect(await runFirstRunSetup(async () => ({ success: false, message: 'skipped' }))).toBe('incomplete');
  });

  it('maps a prompt cancellation to a clean cancelled outcome', async () => {
    expect(
      await runFirstRunSetup(async () => {
        throw cancelError();
      }),
    ).toBe('cancelled');
  });

  it('re-throws non-cancellation errors unchanged', async () => {
    const boom = new Error('network exploded');
    await expect(
      runFirstRunSetup(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });
});
