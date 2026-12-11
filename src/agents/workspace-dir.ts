import path from "node:path";
import { resolveUserPath } from "../utils.js";

export function normalizeWorkspaceDir(workspaceDir?: string): string | null {
  const trimmed = workspaceDir?.trim();
  if (!trimmed) {
    return null;
  }
  const expanded = trimmed.startsWith("~") ? resolveUserPath(trimmed) : trimmed;
  const resolved = path.resolve(expanded);
  // Refuse filesystem roots as "workspace" (too broad; almost always a bug).
  if (resolved === path.parse(resolved).root) {
    return null;
  }
  return resolved;
}

export function resolveWorkspaceRoot(workspaceDir?: string): string {
  return normalizeWorkspaceDir(workspaceDir) ?? process.cwd();
}

/**
 * Resolves a relative local path a tool received against the run's own workspace, never against
 * the process working directory (stale-cwd design §2: runs never chdir the process). URLs, data:,
 * file://, `~` and absolute paths are returned unchanged.
 */
export function resolveRelativeToWorkspace(raw: string, workspaceDir: string | undefined): string {
  const trimmed = raw.trim();
  const base = normalizeWorkspaceDir(workspaceDir);
  if (!trimmed || !base) {
    return raw;
  }
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("~") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return raw;
  }
  return path.resolve(base, trimmed);
}
