import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readFile } from '../utils/file-utils';
import type { CheckOutcome, EvalCheck, EvalTask, FilePath } from './types';

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

/** Read a workdir-relative file, or return the standard missing-file failure outcome. */
function readOrFail(workdir: string, rel: FilePath, check: EvalCheck): { content: string } | { failure: CheckOutcome } {
  const content = readFile(path.join(workdir, rel));
  if (content === null) return { failure: { check, passed: false, detail: `missing ${rel}` } };
  return { content };
}

function gradeCommand(workdir: string, check: Extract<EvalCheck, { type: 'commandSucceeds' }>): CheckOutcome {
  const command = check.command === 'node' ? process.execPath : check.command;
  const result = spawnSync(command, check.args ?? [], {
    cwd: workdir,
    encoding: 'utf-8',
    timeout: 30_000,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  const detail = output ? output.slice(-500) : result.error ? result.error.message : `exit ${result.status}`;
  return {
    check,
    passed: result.status === 0,
    detail: result.status === 0 ? `exit 0${output ? `: ${output.slice(-200)}` : ''}` : detail,
  };
}

export function gradeCheck(workdir: string, check: EvalCheck): CheckOutcome {
  switch (check.type) {
    case 'fileExists': {
      const ok = readFile(path.join(workdir, check.path)) !== null;
      return { check, passed: ok, detail: ok ? 'exists' : `missing ${check.path}` };
    }
    case 'fileMissing': {
      const ok = readFile(path.join(workdir, check.path)) === null;
      return { check, passed: ok, detail: ok ? 'absent' : `unexpected ${check.path}` };
    }
    case 'fileEquals': {
      const read = readOrFail(workdir, check.path, check);
      if ('failure' in read) return read.failure;
      const actual = read.content;
      const ok = normalizeNewlines(actual) === normalizeNewlines(check.content);
      return {
        check,
        passed: ok,
        detail: ok ? 'equal' : `expected ${JSON.stringify(check.content)}, got ${JSON.stringify(actual.slice(0, 200))}`,
      };
    }
    case 'fileContains': {
      const read = readOrFail(workdir, check.path, check);
      if ('failure' in read) return read.failure;
      const ok = read.content.includes(check.text);
      return { check, passed: ok, detail: ok ? 'contains' : `missing ${JSON.stringify(check.text)}` };
    }
    case 'fileNotContains': {
      const read = readOrFail(workdir, check.path, check);
      if ('failure' in read) return read.failure;
      const ok = !read.content.includes(check.text);
      return { check, passed: ok, detail: ok ? 'absent text' : `still contains ${JSON.stringify(check.text)}` };
    }
    case 'jsonFieldEquals': {
      const read = readOrFail(workdir, check.path, check);
      if ('failure' in read) return read.failure;
      let parsed: unknown;
      try {
        parsed = JSON.parse(read.content.replace(/^\uFEFF/, ''));
      } catch {
        return { check, passed: false, detail: 'invalid JSON' };
      }
      const value =
        parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[check.field] : undefined;
      if (value === undefined) {
        return { check, passed: false, detail: `missing field ${check.field}` };
      }
      const ok = JSON.stringify(value) === JSON.stringify(check.value);
      return {
        check,
        passed: ok,
        detail: ok ? 'equal' : `expected ${JSON.stringify(check.value)}, got ${JSON.stringify(value)}`,
      };
    }
    case 'commandSucceeds':
      return gradeCommand(workdir, check);
  }
}

export function gradeTask(workdir: string, task: EvalTask): CheckOutcome[] {
  return task.checks.map((check) => gradeCheck(workdir, check));
}
