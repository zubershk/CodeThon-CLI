/**
 * Interactive picker seam for commands that can act on a chosen item
 * (mcp remove, worktree remove, ...). Commands accept an injected
 * `select` for tests; the default asks the user via the existing
 * promptSelect abstraction, and only in a real terminal.
 */

export interface PickerChoice {
  name: string;
  value: string;
}

export type Picker = (message: string, choices: PickerChoice[]) => Promise<string | undefined>;

/** Default picker: the user's existing select prompt; cancel resolves undefined. */
export const promptPicker: Picker = async (message, choices) => {
  // Lazy: inquirer loads only when a picker is actually used.
  const { promptSelect } = await import('./prompt');
  try {
    return await promptSelect({ message, choices });
  } catch {
    return undefined; // PromptCancelledError / closed stdin
  }
};

/** Picker to use: injected first, then the real prompt only in a TTY. */
export function resolvePicker(injected?: Picker): Picker | undefined {
  return injected ?? (process.stdin.isTTY ? promptPicker : undefined);
}
