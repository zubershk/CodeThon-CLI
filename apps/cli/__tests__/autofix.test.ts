import { describe, expect, it, vi } from 'vitest';
import { autofixCommand } from '../src/commands/autofix';
import type { CommandResult } from '@codethon/shared-types';

const mockAnalyzeProject = vi.hoisted(() => vi.fn());
const mockAutoFix = vi.hoisted(() => vi.fn());

vi.mock('../src/cil/build-engine', () => ({
  BuildEngine: class {
    analyzeProject = mockAnalyzeProject;
    autoFix = mockAutoFix;
  },
}));

const mockLogger = vi.hoisted(() => ({
  section: vi.fn(),
  info: vi.fn(),
  resultSummary: vi.fn(),
  error: vi.fn(),
}));

const mockSpinner = vi.hoisted(() => ({
  start: vi.fn(),
  succeed: vi.fn(),
}));

vi.mock('../src/utils', () => ({
  logger: mockLogger,
  createSpinner: vi.fn(() => mockSpinner),
}));

const buildResult = (filesFixed: number, errors: string[]) => ({ filesFixed, errors });

describe('autofixCommand', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockAnalyzeProject.mockResolvedValue({ techStack: ['nodejs'] } as never);
    mockAutoFix.mockResolvedValue(buildResult(0, []));
  });

  it('reports files fixed when the engine fixes files', async () => {
    mockAutoFix.mockResolvedValue(buildResult(2, []));

    const result = await autofixCommand(false, false);

    expect(mockAnalyzeProject).toHaveBeenCalledTimes(1);
    expect(mockAutoFix).toHaveBeenCalledTimes(1);
    expect(mockSpinner.start).toHaveBeenCalledTimes(1);
    expect(mockSpinner.succeed).toHaveBeenCalledTimes(1);
    expect(mockLogger.resultSummary).toHaveBeenCalled();
    expect(result).toEqual({
      success: true,
      message: 'Fixed 2 files',
      data: buildResult(2, []),
    } as CommandResult);
  });

  it('reports no issues when nothing was fixed', async () => {
    mockAutoFix.mockResolvedValue(buildResult(0, []));

    const result = await autofixCommand();

    expect(result).toEqual({
      success: true,
      message: 'No issues found',
      data: buildResult(0, []),
    } as CommandResult);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('reports failure when files were fixed but errors remain', async () => {
    mockAutoFix.mockResolvedValue(buildResult(1, ['some build error']));

    const result = await autofixCommand();

    expect(result.success).toBe(false);
    expect(result.message).toBe('Fixed 1 files');
  });

  it('honours dry-run (fix short-circuits, no issues found)', async () => {
    const result = await autofixCommand(false, true);

    expect(mockAutoFix).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      success: true,
      message: 'No issues found',
      data: buildResult(0, []),
    } as CommandResult);
  });

  it('returns a failure result when the engine throws', async () => {
    mockAnalyzeProject.mockRejectedValue(new Error('scan failed'));

    const result = await autofixCommand();

    expect(result).toEqual({ success: false, message: 'Auto-fix failed' } as CommandResult);
    expect(mockLogger.error).toHaveBeenCalledWith('Auto-fix failed: scan failed');
  });
});
