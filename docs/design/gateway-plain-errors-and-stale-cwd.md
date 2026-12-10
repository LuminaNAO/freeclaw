# Gateway: plain user-facing failures, and no stale working directory after an agent is removed (operator, 6 Dec 2026)

Found in the operator's live test with FreeClaw Desktop on a test gateway.

## 1. Failures shown to the human are one plain line

Today, when an embedded run fails before replying, the channel receives the raw error, for example
"Agent failed before reply: ENOENT: no such file or directory, chdir '<home>/...' -> '<path>'. Logs: openclaw logs
--follow". It is ugly and leaks host paths and internals to the person in the chat.

- Every channel reply for a failed run (any channel: Signal, Teams, webchat, CLI delivery) is one plain sentence in the
  user's language register, with no paths, stack, error codes, file names, commands or log hints:
  "Sorry, something went wrong on my side and I couldn't answer. Please try again in a moment."
  Rate-limit and timeout failures keep their own short plain wording (e.g. "I'm being rate-limited, please try again
  shortly."), still with no internals.
- The full error stays in the gateway log, unchanged, with the run id; the user-facing line carries no id.
- Per-agent cause line: `plainErrors` (boolean) under `agents.defaults` and on each `agents.list[]` entry, read
  for the agent that owns the failed run (from its session key; never another agent's entry). Default `true`:
  the behaviour above, unchanged. With `false` the channel gets the cause as one fixed sentence when a structured
  cause is known, and the generic line otherwise:
  - model not allowed (structured `model_not_allowed` reason from model selection): "That model is not allowed in
    this configuration." The model id is added in brackets only when it matches a strict shape (letters, digits,
    `. _ : -`, at most 64 characters, starting with a letter or digit, containing a letter);
  - credentials (failover reason `auth`/`auth_permanent` with status 401/403): "<Provider> rejected the
    credentials.", where the provider id must match a strict shape;
  - rate limit and timeout: their lines above;
  - provider refusals: the generic line until a structured refusal record exists;
  - anything else: the generic line.
- No-prose rule: every cause sentence is a fixed literal; only a provider id and a model id that pass their strict
  shape are inserted, so no upstream error text, path, stack, command or log hint can reach a channel. The log
  entry (full error and stack, with the run id) is the same for both settings.
- Tests: an injected ENOENT/chdir failure, a generic thrown error and a rate-limit failure each produce the plain line
  on the channel and the full error in the log; no host path or "openclaw logs" ever reaches a channel.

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
