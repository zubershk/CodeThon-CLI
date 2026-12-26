import { describe, expect, it } from 'vitest';
import {
  COMMAND_CATEGORIES,
  COMMAND_ENTRIES,
  UNIQUE_COMMANDS,
  commandLabelFromArgv,
  findScopedCommandSuggestions,
  findSubmitSuggestions,
  firstPositionalArg,
  getCommandByName,
  hasCliFlag,
  positionalArgs,
} from '../src/utils/command-registry';

describe('command registry completeness', () => {
  it('includes auth remove and logout (previously collapsed by name dedupe)', () => {
    const usages = COMMAND_ENTRIES.map((e) => e.usage);
    expect(usages).toContain('auth remove [provider]');
    expect(usages).toContain('auth logout');
    expect(UNIQUE_COMMANDS.map((e) => e.usage)).toContain('auth remove [provider]');
    expect(UNIQUE_COMMANDS.map((e) => e.usage)).toContain('auth logout');
  });

  it('has no duplicate name+usage entries and every entry is complete', () => {
    const keys = COMMAND_ENTRIES.map((e) => `${e.name}:${e.usage}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const entry of COMMAND_ENTRIES) {
      expect(entry.usage.length).toBeGreaterThan(0);
      expect(entry.slash.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(COMMAND_CATEGORIES.some((c) => c.name === entry.category)).toBe(true);
    }
  });

  it('surfaces auth subcommands in suggestions', () => {
    const suggestions = findScopedCommandSuggestions('auth', 'cli');
    const usages = suggestions.map((e) => e.usage);
    expect(usages).toContain('auth remove [provider]');
    expect(usages).toContain('auth logout');
  });

  it('suggests close typos, best match first', () => {
    const names = (query: string) => findScopedCommandSuggestions(query, 'cli').map((e) => e.name);
    expect(names('excecute')).toContain('execute');
    expect(names('docktor')).toContain('doctor');
    expect(names('excecute')[0]).toBe('execute');
  });

  it('exposes client-server commands only in the CLI scope', () => {
    const cliUsages = findScopedCommandSuggestions('', 'cli').map((e) => e.usage);
    expect(cliUsages).toContain('service [start|stop|status|set disabled <true|false>]');
    expect(cliUsages).toContain('run <goal> [--stream]');
    expect(cliUsages).toContain('shell <cmd...>');
    expect(cliUsages).toContain('mini');
    expect(cliUsages).toContain('models [provider] [--all]');

    const replNames = findScopedCommandSuggestions('', 'repl').map((e) => e.name);
    expect(replNames).not.toContain('service');
    expect(replNames).not.toContain('mini');
    expect(replNames).not.toContain('models');
    expect(replNames).not.toContain('shell');
    // REPL /run remains the shell-command entry.
    expect(getCommandByName('run')?.usage).toBe('run <cmd>');
  });

  it('suggests nothing for unrelated input (no subsequence noise)', () => {
    // "bogus" shares scattered letters with onboard/build/debug; that is
    // not a typo and must not produce "Did you mean" noise.
    expect(findScopedCommandSuggestions('bogus', 'cli')).toEqual([]);
    expect(findScopedCommandSuggestions('zzzzzz', 'cli')).toEqual([]);
  });
});

describe('positionalArgs / firstPositionalArg', () => {
  it('skips flags and their values', () => {
    expect(positionalArgs(['--output', 'json', 'git', 'status'])).toEqual(['git', 'status']);
    expect(positionalArgs(['-o', 'json', 'status'])).toEqual(['status']);
    expect(positionalArgs(['status', '-o', 'json'])).toEqual(['status']);
    expect(positionalArgs(['--output=json', 'status'])).toEqual(['status']);
    expect(positionalArgs(['-ojson', 'status'])).toEqual(['status']);
  });

  it('returns undefined first positional for flags-only invocations', () => {
    expect(firstPositionalArg([])).toBeUndefined();
    expect(firstPositionalArg(['--ask'])).toBeUndefined();
    expect(firstPositionalArg(['--dry-run', '-a'])).toBeUndefined();
    expect(firstPositionalArg(['--ask', 'run', 'ls'])).toBe('run');
  });

  it('stops at --', () => {
    expect(positionalArgs(['status', '--', '-o', 'json'])).toEqual(['status']);
  });
});

describe('hasCliFlag', () => {
  it('detects long, equals and clustered short forms', () => {
    expect(hasCliFlag(['--ask'], '--ask', '-a')).toBe(true);
    expect(hasCliFlag(['-a'], '--ask', '-a')).toBe(true);
    expect(hasCliFlag(['-an'], '--ask', '-a')).toBe(true);
    expect(hasCliFlag(['--dry-run=true'], '--dry-run', '-n')).toBe(true);
    expect(hasCliFlag(['status'], '--ask', '-a')).toBe(false);
  });
});

describe('commandLabelFromArgv', () => {
  it('skips option values before the command', () => {
    expect(commandLabelFromArgv(['--output', 'json', 'git', 'status'])).toBe('ct git status');
    expect(commandLabelFromArgv(['-o', 'bogus', 'plan', 'my', 'goal'])).toBe('ct plan');
    expect(commandLabelFromArgv(['status', '-o', 'json'])).toBe('ct status');
    expect(commandLabelFromArgv([])).toBe('ct');
    expect(commandLabelFromArgv(['auth', 'remove'])).toBe('ct auth remove');
  });
});

describe('findSubmitSuggestions (#318)', () => {
  const names = (q: string) => findSubmitSuggestions(q).map((e) => e.name);

  it('does not hijack plain English that fuzzily matches a command', () => {
    // "hi" is a substring of "architect" - previously it swallowed the turn.
    expect(names('hi')).not.toContain('architect');
    expect(names('hi')).toHaveLength(0);
  });

  it('still suggests real command prefixes', () => {
    expect(names('arch')).toContain('architect');
    expect(names('mod')).toContain('model');
  });

  it('keeps fuzzy matching for explicit slash input', () => {
    expect(names('/hi')).toContain('architect');
    expect(names('/arc')).toContain('architect');
  });

  it('returns nothing for empty input', () => {
    expect(findSubmitSuggestions('   ')).toHaveLength(0);
  });
});
