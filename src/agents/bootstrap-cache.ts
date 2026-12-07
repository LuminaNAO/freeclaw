import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { loadWorkspaceBootstrapFiles, type WorkspaceBootstrapFile } from "./workspace.js";

const cache = new Map<string, WorkspaceBootstrapFile[]>();

export async function getOrLoadBootstrapFiles(params: {
  workspaceDir: string;
  sessionKey: string;
}): Promise<WorkspaceBootstrapFile[]> {
  const existing = cache.get(params.sessionKey);
  if (existing) {
    return existing;
  }

  const files = await loadWorkspaceBootstrapFiles(params.workspaceDir);
  cache.set(params.sessionKey, files);
  return files;
}

export function clearBootstrapSnapshot(sessionKey: string): void {
  cache.delete(sessionKey);
}

export function clearBootstrapSnapshotOnSessionRollover(params: {
  sessionKey?: string;
  previousSessionId?: string;
}): void {
  if (!params.sessionKey || !params.previousSessionId) {
    return;
  }

  clearBootstrapSnapshot(params.sessionKey);
}

export function clearAllBootstrapSnapshots(): void {
  cache.clear();
}

/** Drops every cached bootstrap snapshot of one agent (agent removed by hot reload, stale-cwd §2). */
export function clearBootstrapSnapshotsForAgent(agentId: string): void {
  for (const sessionKey of cache.keys()) {
    if (resolveAgentIdFromSessionKey(sessionKey) === agentId) {
      cache.delete(sessionKey);
    }
  }
}

export function hasBootstrapSnapshotForTest(sessionKey: string): boolean {
  return cache.has(sessionKey);
}
