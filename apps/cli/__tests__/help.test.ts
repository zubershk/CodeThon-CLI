import { describe, expect, it, vi } from 'vitest';

const mockPrintHero = vi.hoisted(() => vi.fn());
const mockPrintActionHints = vi.hoisted(() => vi.fn());

vi.mock('../src/utils/experience', () => ({
  printHero: mockPrintHero,
  printActionHints: mockPrintActionHints,
}));

const mockCommandCategories = vi.hoisted(() => [
  {
    title: 'Start',
    description: 'Getting started',
    entries: [
      {
        command: 'init',
        description: 'Initialize a project',
        replOnly: false,
        cliOnly: false,
      },
    ],
  },
  {
    title: 'Configure',
    description: 'Configure the CLI',
    entries: [],
  },
]);

const mockFormatCliUsage = vi.hoisted(() => vi.fn((entry: any) => entry.command));
const mockFormatSlashUsage = vi.hoisted(() => vi.fn((entry: any) => '/' + entry.command));

vi.mock('../src/utils/command-registry', () => ({
  COMMAND_CATEGORIES: mockCommandCategories,
  formatCliUsage: mockFormatCliUsage,
  formatSlashUsage: mockFormatSlashUsage,
}));

vi.mock('../src/utils/version', () => ({
  CODETHON_VERSION: '1.0.0-test',
}));

import { showCategorizedHelp, showCategorizedReplHelp } from '../src/utils/help';

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

beforeEach(() => {
  vi.resetAllMocks();
  logSpy.mockClear();
});

afterEach(() => {
  logSpy.mockClear();
});

describe('showCategorizedHelp', () => {
  it('prints hero and action hints for CLI help', () => {
    showCategorizedHelp();
    expect(mockPrintHero).toHaveBeenCalledWith(
      'CodeThon CLI',
      expect.any(String),
      'ready',
      'Command guide',
    );
    expect(mockPrintActionHints).toHaveBeenCalledWith('Most common flows', expect.any(Array));
  });

  it('skips categories with no visible entries', () => {
    showCategorizedHelp();
    const calls = logSpy.mock.calls.map((c) => c.join(' '));
    // 'Configure' has empty entries so should be skipped
    expect(calls.some((c) => c.includes('Configure'))).toBe(false);
  });

  it('prints version at the end', () => {
    showCategorizedHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('1.0.0-test'));
  });

  it('prints flags section', () => {
    showCategorizedHelp();
    const calls = logSpy.mock.calls.map((c) => c.join(' '));
    expect(calls.some((c) => c.includes('Flags:'))).toBe(true);
  });
});

describe('showCategorizedReplHelp', () => {
  it('prints hero and action hints for REPL help', () => {
    showCategorizedReplHelp();
    expect(mockPrintHero).toHaveBeenCalledWith(
      'CodeThon REPL',
      expect.any(String),
      'ready',
      'Interactive mode',
    );
    expect(mockPrintActionHints).toHaveBeenCalledWith('Best places to start', expect.any(Array), '/');
  });

  it('skips cliOnly entries in REPL help', () => {
    const cliOnlyEntry = {
      command: 'deploy',
      description: 'Deploy only via CLI',
      replOnly: false,
      cliOnly: true,
    };
    mockCommandCategories[0].entries.push(cliOnlyEntry as never);
    showCategorizedReplHelp();
    const calls = logSpy.mock.calls.map((c) => c.join(' '));
    expect(calls.some((c) => c.includes('deploy'))).toBe(false);
  });

  it('tells the user to type any question', () => {
    showCategorizedReplHelp();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('type any question'));
  });
});
