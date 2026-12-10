# Root cause: stale working directory after an agent is removed (Dec 2026)

Design: `docs/design/gateway-plain-errors-and-stale-cwd.md` §2.

## Symptom

After an agent was removed from `agents.list` by config hot reload and its workspace was deleted, every later run of
any agent failed with `ENOENT: no such file or directory, chdir '<dir>' -> '<workspace>'` until a gateway restart.

## Cause

Embedded runs changed the whole process's working directory. `runEmbeddedPiAgent` saved `process.cwd()` as
`prevCwd` when it started, and `runEmbeddedAttempt` and `compactEmbeddedPiSessionDirect` each called
`process.chdir(<agent workspace>)` and restored their own saved cwd in a `finally` block. The process has one cwd, but
runs of different agents run at the same time on different lanes, so these save/restore pairs interleave:

1. Run B starts and chdirs into workspace B.
2. Run A starts while B is active. It saves "workspace B" as its previous cwd and chdirs into workspace A.
3. Run B ends and restores its own saved cwd. Run A ends and restores "workspace B".

The process is now left in workspace B, even though no run is active. When B is removed and its directory deleted,
the cwd is a deleted directory: `process.cwd()` throws `ENOENT (uv_cwd)`, and the next run's
`process.chdir(<own workspace>)` (or its `prevCwd` restore) fails with ENOENT before any reply. Every agent is
affected because they all share the process cwd. A restart clears it because the process starts in a directory that
exists.

Code that depended on the chdir also read `process.cwd()` as "the agent's workspace": the system prompt cwd, the
compaction safeguard's AGENTS.md read, post-compaction context, and relative paths in tools (image, pdf, message
media, canvas, nodes, lobster, llm-task).

## Fix

- No run chdirs the process any more (`run.ts`, `run/attempt.ts`, `compact.ts`). Each run passes its own resolved
  workspace explicitly. The SDK session and tools already took `cwd` explicitly. The few readers of `process.cwd()`
  now get the workspace from the run (`ctx.cwd` for the compaction extension, `followupRun.run.workspaceDir`, the
  tool factories' `workspaceDir`).
- A run still creates its own workspace when it is missing (`fs.mkdir(..., { recursive: true })`), so a deleted
  workspace only affects that agent.
- On hot reload, agents that left `agents.list` have their cached state released (bootstrap snapshots, the skills
  watcher and version for their workspace), so no cache points at the removed workspace.

## Tests

- `src/agents/pi-embedded-runner.agent-removal.e2e.test.ts`: add B by hot reload, run B, remove B and delete its
  workspace, then run A; and B removed while A is mid-run. On the old code the mid-run case fails with the exact
  `ENOENT ... chdir` error. Both assert that `process.chdir` is never called.
- `src/agents/agent-removal.test.ts`: removing an agent releases its cached state and keeps the others.
