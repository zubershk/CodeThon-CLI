import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { readmeCommand } from '../src/commands/readme';
import type { ProjectState } from '@codethon/shared-types';

const mockGetProject = vi.hoisted(() => vi.fn());
const mockUpdateProject = vi.hoisted(() => vi.fn());

vi.mock('../src/cil/state-manager', () => ({
  StateManager: class {
    getProject = mockGetProject;
    updateProject = mockUpdateProject;
  },
}));

const mockRunStream = vi.hoisted(() => vi.fn());

vi.mock('../src/agents/launch-agent', () => ({
  LaunchAgent: class {
    runStream = mockRunStream;
  },
}));

const mockLogger = vi.hoisted(() => ({
  section: vi.fn(),
  info: vi.fn(),
  labelValue: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../src/utils', () => ({
  logger: mockLogger,
}));

const mockWriteFile = vi.hoisted(() => vi.fn());
vi.mock('../src/utils/file-utils', () => ({
  writeFile: mockWriteFile,
}));

const mockRenderer = vi.hoisted(() => ({
  write: vi.fn(),
  end: vi.fn(),
}));

vi.mock('../src/utils/render', () => ({
  createMarkdownStreamRenderer: vi.fn(() => mockRenderer),
}));

const mockShowDiffAndApprove = vi.hoisted(() => vi.fn());
vi.mock('../src/utils/approval', () => ({
  showDiffAndApprove: mockShowDiffAndApprove,
}));

const project = {
  id: 'p1',
  name: 'Test',
  idea: 'A test app',
  stack: 'Node.js',
  timeline: 'short',
  experienceLevel: 'beginner',
  sprintPhase: 'building',
  roadmap: null,
  architecture: null,
  debugSessions: [],
  blockers: [],
  outputs: [],
  events: [],
  feedback: [],
  deploymentStatus: {
    platform: null,
    url: null,
    envVarsSet: false,
    buildPassing: null,
    lastChecked: null,
  },
  healthScore: {
    overall: 50,
    mvpCompletion: 0,
    deploymentReadiness: 0,
    documentationCompleteness: 0,
    blockerSeverity: 0,
    launchReadiness: 0,
    velocity: 0,
    timePressure: 0,
  },
  healthHistory: [],
  memoryGraph: [],
  executionLog: [],
  launchReadiness: { overall: 0, checklist: [] },
  timePressure: 0,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
} as ProjectState;

const readmePath = path.join(process.cwd(), 'README.md');

describe('readmeCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetProject.mockReturnValue(project);
    mockRunStream.mockResolvedValue('# README\n\ngenerated content');
    mockShowDiffAndApprove.mockResolvedValue(true);
  });

  it('fails when there is no active project', async () => {
    mockGetProject.mockReturnValue(null);

    const result = await readmeCommand();

    expect(result).toEqual({ success: false, message: 'No active project' });
    expect(mockLogger.error).toHaveBeenCalled();
    expect(mockRunStream).not.toHaveBeenCalled();
  });

  it('dry run reports what would be written without touching the disk', async () => {
    const result = await readmeCommand(false, true);

    expect(result).toEqual({
      success: true,
      message: '[DRY RUN] Would generate README',
      data: { readme: '# README\n\ngenerated content', dryRun: true },
    });
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(mockUpdateProject).not.toHaveBeenCalled();
    expect(mockShowDiffAndApprove).not.toHaveBeenCalled();
  });

  it('rejects the write when the user disapproves in ask mode', async () => {
    mockShowDiffAndApprove.mockResolvedValue(false);

    const result = await readmeCommand(true, false);

    expect(result).toEqual({
      success: false,
      message: 'README write rejected by user',
    });
    expect(mockShowDiffAndApprove).toHaveBeenCalledWith(readmePath, '# README\n\ngenerated content');
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('generates and saves the README on the happy path', async () => {
    const result = await readmeCommand(false, false);

    expect(mockRunStream).toHaveBeenCalledWith('readme', expect.any(Function), 'Project: A test app\nStack: Node.js');
    expect(mockRenderer.end).toHaveBeenCalledTimes(1);
    expect(mockWriteFile).toHaveBeenCalledWith(readmePath, '# README\n\ngenerated content');
    expect(mockUpdateProject).toHaveBeenCalledWith({ outputs: ['README generated'] });
    expect(result).toEqual({
      success: true,
      message: 'README generated',
      data: { readme: '# README\n\ngenerated content' },
    });
  });

  it('returns a failure result when the agent stream throws', async () => {
    mockRunStream.mockRejectedValue(new Error('agent down'));

    const result = await readmeCommand();

    expect(result).toEqual({ success: false, message: 'Failed to generate README' });
    expect(mockLogger.error).toHaveBeenCalledWith('Error: agent down');
    expect(mockRenderer.end).toHaveBeenCalled();
    expect(mockWriteFile).not.toHaveBeenCalled();
  });
});
