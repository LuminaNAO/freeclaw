# Gateway: real errors in the chat, and no stale working directory after an agent is removed (operator, 6 Dec 2026)

Found in the operator's live test with FreeClaw Desktop on a test gateway.

## 1. Failures shown to the human carry the real error (operator, 16 Dec 2026)

A failed run posts the real error to the channel, as it did before 7 Dec 2026: the error from the layer that failed
(provider, tool, runtime), so the operator, the principal and clients see the actual cause and problems get fixed
faster. There is no generic apology line and no mapping of causes to fixed sentences. The gateway log keeps the full
error and stack with the run id. A session set to `errorReplies: false` (agent-peers-and-quiet-sessions §3) still
posts nothing.

Removed, and archived at tag `archive/plain-errors-20261216` for a possible return once the platform is stable: the
generic failure line, the fixed rate-limit, timeout and unavailable lines, and `plainErrors` under
`agents.defaults` and `agents.list[]` (config files that still carry it load without error; the key is ignored).

Tests: an injected ENOENT/chdir failure, a generic thrown error, a rate limit and a timeout each post their real error
to the channel and the full error to the log.

## 2. Removing an agent by hot reload never leaves the process in its workspace

Today, after an agent is removed from `agents.list` by config hot reload and its workspace directory is deleted, every
later run of ANY agent fails with ENOENT on chdir (the process or a run helper resolved its cwd to the removed agent's
workspace), until a gateway restart.

- Find where the working directory is set or cached (process.chdir, spawn cwd, a cached per-agent cwd) and fix the
  root: a run always resolves its own agent's workspace at run time; removing an agent drops any cached state for it;
  nothing ever chdirs the whole process into an agent workspace.
- If a run's resolved workspace does not exist, the run creates it (as for a new agent) or fails that run only with the
  plain line from section 1, never affecting other agents.
- Tests: add agent B by hot reload, run B, remove B by hot reload and delete its workspace, then run agent A: it
  succeeds. Same with B removed while A is mid-run.
