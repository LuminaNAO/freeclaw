import type { OpenClawConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "./agent-scope.js";
import { clearBootstrapSnapshotsForAgent } from "./bootstrap-cache.js";
import { releaseSkillsWorkspace } from "./skills/refresh.js";

const log = createSubsystemLogger("agents/removal");

/** Agent ids present in `prev` but gone from `next` (removed from `agents.list`). */
export function listRemovedAgentIds(prev: OpenClawConfig, next: OpenClawConfig): string[] {
  const nextIds = new Set(listAgentIds(next));
  return listAgentIds(prev).filter((id) => !nextIds.has(id));
}

/**
 * Stale-cwd design §2: removing an agent by config hot reload drops every cached piece of state
 * that points at it (bootstrap snapshots, the skills watcher and version for its workspace), so
 * no later run can reach the removed workspace through a cache. Runs never chdir the process, so
 * there is no process working directory to restore.
 */
export function releaseRemovedAgents(prev: OpenClawConfig, next: OpenClawConfig): string[] {
  const removed = listRemovedAgentIds(prev, next);
  if (removed.length === 0) {
    return removed;
  }
  const keptWorkspaces = new Set(
    listAgentIds(next).map((id) => resolveAgentWorkspaceDir(next, id)),
  );
  for (const agentId of removed) {
    clearBootstrapSnapshotsForAgent(agentId);
    const workspaceDir = resolveAgentWorkspaceDir(prev, agentId);
    if (!keptWorkspaces.has(workspaceDir)) {
      releaseSkillsWorkspace(workspaceDir);
    }
  }
  log.info(`released cached state of removed agents: ${removed.join(", ")}`);
  return removed;
}
