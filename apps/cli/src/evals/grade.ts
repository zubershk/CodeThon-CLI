/** Back-compat barrel: grading lives in checks.ts (deterministic) and transcript.ts (tool-use hygiene). */
export { gradeCheck, gradeTask } from './checks';
export { gradeTranscript, summarizeTrace } from './transcript';
