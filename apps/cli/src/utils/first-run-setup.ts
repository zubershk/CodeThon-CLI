import type { CommandResult } from '@codethon/shared-types';

/**
 * Outcome of the startup first-run setup prompt (#292):
 * - `configured`: the setup completed successfully
 * - `incomplete`: it finished but the provider is still not usable
 * - `cancelled`: the user cancelled a prompt (Ctrl+C / closed stdin)
 */
export type FirstRunSetupOutcome = 'configured' | 'incomplete' | 'cancelled';

/**
 * Run the startup onboarding prompt with cancellation handled:
 * `PromptCancelledError` maps to `cancelled` (a clean exit) instead of
 * bubbling up as an unhandled rejection with a stack trace. Anything
 * else is re-thrown unchanged.
 */
export async function runFirstRunSetup(onboard: () => Promise<CommandResult>): Promise<FirstRunSetupOutcome> {
  try {
    const result = await onboard();
    return result.success ? 'configured' : 'incomplete';
  } catch (error) {
    if ((error as Error | undefined)?.name !== 'PromptCancelledError') throw error;
    return 'cancelled';
  }
}
