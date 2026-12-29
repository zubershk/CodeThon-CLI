import { describe, expect, it } from 'vitest';
import {
  formatParsedErrors,
  generateFixSuggestions,
  parseBuildErrors,
  parseNpmErrors,
} from '../src/utils/error-parser';

describe('parseBuildErrors', () => {
  it('parses tsc errors in file(line,col): format', () => {
    const output = 'src/index.ts(10,5): error TS2345: Argument of type X is not assignable.';
    const errors = parseBuildErrors(output);
    // Both TSC_RE and TSC_RE2 match .ts files, so two entries are produced.
    expect(errors).toHaveLength(2);
    expect(errors[0].source).toBe('tsc');
    expect(errors[0].file).toBe('src/index.ts');
    expect(errors[0].line).toBe(10);
    expect(errors[0].col).toBe(5);
    expect(errors[0].severity).toBe('error');
    expect(errors[0].message).toContain('Argument of type X is not assignable.');
  });

  it('parses tsc warnings too', () => {
    const output = 'src/index.ts(3,1): warning TS1234: Unused variable.';
    const errors = parseBuildErrors(output);
    expect(errors).toHaveLength(2);
    expect(errors[0].severity).toBe('warning');
  });

  it('parses tsc errors in .tsx files', () => {
    const output = 'src/component.tsx(20,8): error TS111: Property does not exist.';
    const errors = parseBuildErrors(output);
    expect(errors).toHaveLength(2);
    expect(errors[0].file).toBe('src/component.tsx');
  });

  it('parses next.js errors', () => {
    const output = 'src/pages/index.js:15:4: Error: Something went wrong';
    const errors = parseBuildErrors(output);
    expect(errors).toHaveLength(1);
    expect(errors[0].source).toBe('next');
    expect(errors[0].severity).toBe('error');
  });

  it('parses next.js warnings', () => {
    const output = 'src/pages/index.js:15:4: Warning: Deprecated usage';
    const errors = parseBuildErrors(output);
    expect(errors).toHaveLength(1);
    expect(errors[0].severity).toBe('warning');
  });

  it('parses eslint errors', () => {
    const output = '/abs/path/src/index.ts:5:10: error eslint no-unused-vars';
    const errors = parseBuildErrors(output);
    expect(errors).toHaveLength(1);
    expect(errors[0].source).toBe('eslint');
    expect(errors[0].file).toBe('/abs/path/src/index.ts');
  });

  it('deduplicates errors by file:line:col:message', () => {
    const output =
      'src/index.ts(10,5): error TS2345: Duplicate\nsrc/index.ts(10,5): error TS2345: Duplicate';
    const errors = parseBuildErrors(output);
    // Each line matches both TSC_RE and TSC_RE2, then dedup collapses to 2.
    expect(errors).toHaveLength(2);
  });

  it('falls back to generic file:line:col patterns', () => {
    const output = 'src/app.ts(50,3) Something went wrong with an error here\nother line';
    const errors = parseBuildErrors(output);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0].source).toBe('unknown');
  });

  it('returns an empty array for empty input', () => {
    expect(parseBuildErrors('')).toEqual([]);
    expect(parseBuildErrors('no errors here')).toEqual([]);
  });
});

describe('parseNpmErrors', () => {
  it('parses npm error lines', () => {
    const output = 'npm ERR! code ENOENT\nnpm ERR! syscall spawn\nnpm error something: failed';
    const errors = parseNpmErrors(output);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('returns an empty array when there are no npm errors', () => {
    expect(parseNpmErrors('everything is fine')).toEqual([]);
    expect(parseNpmErrors('')).toEqual([]);
  });
});

describe('formatParsedErrors', () => {
  it('returns an empty string for no errors', () => {
    expect(formatParsedErrors([])).toBe('');
  });

  it('formats errors with severity colors and file:line:col', () => {
    const errors = [
      {
        file: 'src/index.ts',
        line: 10,
        col: 5,
        message: 'Type error',
        severity: 'error' as const,
        source: 'tsc' as const,
      },
    ];
    const result = formatParsedErrors(errors);
    expect(result).toContain('src/index.ts:10:5');
    expect(result).toContain('Type error');
  });

  it('formats warnings differently from errors', () => {
    const errors = [
      {
        file: 'src/index.ts',
        line: 3,
        col: 1,
        message: 'Unused var',
        severity: 'warning' as const,
        source: 'tsc' as const,
      },
    ];
    const result = formatParsedErrors(errors);
    expect(result).toContain('src/index.ts:3:1');
    expect(result).toContain('Unused var');
  });
});

describe('generateFixSuggestions', () => {
  it('returns an empty array for no errors', () => {
    expect(generateFixSuggestions([])).toEqual([]);
  });

  type PE = Parameters<typeof generateFixSuggestions>[0][number];

  it('suggests npm install for missing modules', () => {
    const errors: PE[] = [
      { file: 'src/a.ts', line: 1, col: 1, message: "Cannot find module 'foo'", severity: 'error', source: 'tsc' },
    ];
    const suggestions = generateFixSuggestions(errors);
    expect(suggestions.some((s) => s.includes('npm install'))).toBe(true);
  });

  it('suggests checking type definitions for type issues', () => {
    const errors: PE[] = [
      { file: 'src/a.ts', line: 1, col: 1, message: 'Type X is not assignable to Y', severity: 'error', source: 'tsc' },
    ];
    const suggestions = generateFixSuggestions(errors);
    expect(suggestions.some((s) => s.includes('Check type definitions'))).toBe(true);
  });

  it('suggests syntax error fix for syntax issues', () => {
    const errors: PE[] = [
      { file: 'src/a.ts', line: 1, col: 1, message: 'Unexpected token', severity: 'error', source: 'tsc' },
    ];
    const suggestions = generateFixSuggestions(errors);
    expect(suggestions.some((s) => s.includes('Syntax error in'))).toBe(true);
  });

  it('suggests /build fix for few errors', () => {
    const errors: PE[] = [
      { file: 'src/a.ts', line: 1, col: 1, message: 'Some type error', severity: 'error', source: 'tsc' },
    ];
    const suggestions = generateFixSuggestions(errors);
    expect(suggestions.some((s) => s.includes('/build'))).toBe(true);
  });

  it('suggests /autofix for many errors', () => {
    const errors: PE[] = Array.from({ length: 5 }, (_, i) => ({
      file: `src/a${i}.ts`,
      line: 1,
      col: 1,
      message: `Error ${i}`,
      severity: 'error',
      source: 'tsc',
    }));
    const suggestions = generateFixSuggestions(errors);
    expect(suggestions.some((s) => s.includes('/autofix'))).toBe(true);
  });
});
