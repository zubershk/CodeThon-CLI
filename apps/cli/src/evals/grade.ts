import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readFile } from '../utils/file-utils';
import type { CheckOutcome, EvalCheck, EvalTask, TranscriptGrade } from './types';

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

function readWorkFile(workdir: string, rel: string): string | null {
  return readFile(path.join(workdir, rel));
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
      const actual = readWorkFile(workdir, check.path);
      if (actual === null) return { check, passed: false, detail: `missing ${check.path}` };
      const ok = normalizeNewlines(actual) === normalizeNewlines(check.content);
      return {
        check,
        passed: ok,
        detail: ok ? 'equal' : `expected ${JSON.stringify(check.content)}, got ${JSON.stringify(actual.slice(0, 200))}`,
      };
    }
    case 'fileContains': {
      const actual = readWorkFile(workdir, check.path);
      if (actual === null) return { check, passed: false, detail: `missing ${check.path}` };
      const ok = actual.includes(check.text);
      return { check, passed: ok, detail: ok ? 'contains' : `missing ${JSON.stringify(check.text)}` };
    }
    case 'fileNotContains': {
      const actual = readWorkFile(workdir, check.path);
      if (actual === null) return { check, passed: false, detail: `missing ${check.path}` };
      const ok = !actual.includes(check.text);
      return { check, passed: ok, detail: ok ? 'absent text' : `still contains ${JSON.stringify(check.text)}` };
    }
    case 'jsonFieldEquals': {
      const actual = readWorkFile(workdir, check.path);
      if (actual === null) return { check, passed: false, detail: `missing ${check.path}` };
      let parsed: unknown;
      try {
        parsed = JSON.parse(actual.replace(/^\uFEFF/, ''));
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

/** Transcript-level grading: required / forbidden tool use, efficiency, recovery, over-engineering. */
export function gradeTranscript(task: EvalTask, toolCalls: string[], events?: unknown[]): TranscriptGrade {
  const failures: string[] = [];
  const warnings: string[] = [];

  for (const tool of task.requiredTools ?? []) {
    if (!toolCalls.includes(tool)) failures.push(`missing required tool ${tool}`);
  }
  if (task.requiredAnyTools?.length && !task.requiredAnyTools.some((tool) => toolCalls.includes(tool))) {
    failures.push(`missing one of required tools ${task.requiredAnyTools.join('|')}`);
  }
  for (const tool of task.forbiddenTools ?? []) {
    if (toolCalls.includes(tool)) failures.push(`used forbidden tool ${tool}`);
  }

  // Efficiency: warn if tool calls exceed budget.
  const budget = task.toolCallBudget;
  if (budget !== undefined && toolCalls.length > budget) {
    warnings.push(`tool call count ${toolCalls.length} exceeds budget ${budget}`);
  }

  // Over-engineering: warn if write_file/edit_file dominate the transcript.
  const writes = toolCalls.filter((t) => t === 'write_file' || t === 'edit_file').length;
  if (writes > 0 && writes === toolCalls.length && toolCalls.length > 3) {
    warnings.push(`all ${toolCalls.length} calls were file writes/edits — possible over-engineering`);
  }

  // Recovery: detect a failed tool result followed by a successful retry of the same tool.
  // Real server SSE events are { type: 'status', data: JobStatus } where JobStatus
  // carries toolCall / toolResult / error at the top level of data (src/cil/job-loop.ts).
  if (events && events.length > 0) {
    const failedTool = new Set<string>();
    for (const event of events) {
      if (event === null || typeof event !== 'object') continue;
      const record = event as Record<string, unknown>;
      const data = record.data as Record<string, unknown> | undefined;
      if (!data || typeof data !== 'object') continue;
      const toolResult = data.toolResult as Record<string, unknown> | undefined;
      const tool = toolResult?.tool ?? (data.toolCall as Record<string, unknown> | undefined)?.tool;
      if (typeof tool !== 'string') continue;
      const toolError = toolResult?.error ?? data.error;
      if (toolError) {
        failedTool.add(tool);
      } else if (failedTool.has(tool)) {
        warnings.push(`recovered from ${tool} error after retry`);
        failedTool.delete(tool);
      }
    }
  }

  return { failures, warnings };
}
