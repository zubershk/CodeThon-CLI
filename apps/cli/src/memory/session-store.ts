import path from 'path';
import type { SprintPhase } from '@codethon/shared-types';
import { getProjectDir, loadProject, saveProject } from './project-store';
import { getCurrentProjectId } from '../utils/config';
import { withLockFile } from '../sessions/session-store';

/**
 * Project-state mutators (#79): load-modify-save sequences run under a
 * per-project lockfile so concurrent ct processes cannot lose updates
 * (previously last-writer-wins). Read-only accessors stay unlocked.
 */
function withCurrentProjectLock<T>(fn: () => T): T {
  const projectId = getCurrentProjectId();
  if (!projectId) return fn();
  return withLockFile(path.join(getProjectDir(projectId), '.lock'), fn);
}

export function updateSprintPhase(phase: SprintPhase): void {
  withCurrentProjectLock(() => {
    const project = loadProject();
    if (!project) return;
    project.sprintPhase = phase;
    saveProject(project);
  });
}

export function getSprintPhase(): SprintPhase | null {
  const project = loadProject();
  return project?.sprintPhase || null;
}

export function addBlocker(description: string, severity: 'low' | 'medium' | 'high' | 'critical'): void {
  withCurrentProjectLock(() => {
    const project = loadProject();
    if (!project) return;
    project.blockers.push({
      description,
      severity,
      category: 'unknown',
      timestamp: new Date().toISOString(),
      resolved: false,
    });
    saveProject(project);
  });
}

export function resolveBlocker(index: number): void {
  withCurrentProjectLock(() => {
    const project = loadProject();
    if (!project) return;
    if (project.blockers[index]) {
      project.blockers[index].resolved = true;
      saveProject(project);
    }
  });
}

export function addOutput(output: string): void {
  withCurrentProjectLock(() => {
    const project = loadProject();
    if (!project) return;
    project.outputs.push(output);
    saveProject(project);
  });
}
