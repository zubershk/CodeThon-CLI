import type { EvalTask, TranscriptGrade } from './types';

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
