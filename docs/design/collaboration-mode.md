# Collaboration mode, model alias and a canvas path bug (operator, 7 Dec 2026)

## 1. Collaboration mode

Found live: the operator and an agent worked in a spreadsheet on the agent desk; the operator wrote in a cell, the
agent answered in the next cell, then went idle and never saw the operator's later edits. Wanted: while working on a
shared thing together, the agent keeps seeing the human's changes and reacts only when it makes sense.

- **Tool `collaborate`** (any channel): `{ action: "on"|"off"|"status", source?: { kind: "desk", desk?: string } |
{ kind: "file", path: string }, intervalSec?: number (default 5, 2..60), idleOffMin?: number (default 15) }`.
  The description tells the model: turn it on by yourself when the person is clearly working with you on a shared
  thing (desk page, spreadsheet, document, file); turn it off when the work is done; the person may also say
  "collaboration mode on/off". One watch per session; "on" again replaces it.
- **The watcher is not the model.** The gateway checks the source every `intervalSec` without any model call:
  - desk: `agentdesk snapshot --name <desk> --json` (agentdesk ARCH 11: url, title, visible text, text hash, screen
    hash); file: stat + sha256 (inside the workspace only, same rules as other file tools).
  - Unchanged -> nothing. Changed -> wait until it is stable for 1.5 s (typing), then wake the session once with a
    system-tagged input: `[collaboration] <source> changed:` plus a compact diff of the visible text (max 4,000
    chars; for a desk whose text is unchanged but screen changed: "the screen changed" and a fresh screenshot path).
  - Never wakes while a run of that session is in progress; changes during a run are coalesced into one wake after.
  - The agent's own edits do not wake it: the baseline is refreshed at the end of each of its runs.
- **Tool `no_action`** (any channel, always available): "Nothing needs doing right now." Ends the turn with no message
  and no delivery. The collaboration wake text tells the model to call it when the change needs no response.
- **Off by itself:** no human change for `idleOffMin` -> off, silently; the model may also call off. A cost guard:
  more than 120 wakes in an hour -> off, and one plain line to the chat saying collaboration paused.
- **Status:** the desktop-link status carries `collaboration: { on, source, since }` (desktop app shows a chip).
- **Tests:** on/off/status; unchanged source never wakes; a change wakes once after the 1.5 s settle with the diff;
  no wake during a run, one coalesced wake after; own edits ignored; idle auto-off; cost guard; `no_action` produces
  no outbound message; file source outside the workspace refused; desk source with a fake `agentdesk snapshot`.

## 2. Model alias in the desktop status

The desktop status sends `provider/model` (e.g. `cloudburst-opus-5-5/claude-opus-5-5`); the app should show the
alias. Add `modelAlias` to the status: the configured alias whose target equals the session's model (first match in
`agents.defaults.models` aliases), else null. Test: alias found / not found.

## 3. desktop_canvas "file not found" for an existing file

Live: `desktop_canvas { path: "demo/email-draft.md" }` returned "file not found" while the file existed in the
agent workspace; `demo/report.pdf` and `demo/claw.png` worked the same day. Find the root cause (path resolution,
the run's workspace vs the process cwd, text-kind handling, a stat before the file was flushed, etc.), fix it, and add
a regression test that reproduces it. Write the root cause in the commit message.

## 4. Collaboration watcher never woke for Signal sessions (operator, 8 Dec 2026)

Found live: a watch on a Signal group session turned on at 23:32 and then, for 10 hours, never woke on the operator's
desk edits and never switched itself off; the app chip stayed. Root cause (read of `src/collaboration/manager.ts`):
the watcher learns that a run ended from lifecycle `end`/`error` agent events, keyed by session. For channel (Signal)
runs those events carry no `sessionKey` (`emitAgentEvent` only fills it when the run is control-UI visible), and the
gateway's chat listener clears the run context on `end` before the collaboration listener can look it up. So the
run that turned collaboration on never counts as ended, `isBusy()` stays true, and both waking and idle-off are
blocked for good. The tests passed because their fake event source always put a session key on every event.

- **Fix:** the manager keeps its own `runId -> sessionKey` map, filled from the `collaborate` tool call (it knows its
  session and run), from lifecycle `start` events and from tool events, and uses it for `end`/`error` (and drops the
  entry). It never depends on the run context or on the event's `sessionKey` being present. A run seen as active for
  longer than 30 minutes with no event is treated as ended (safety net), with a warning in the log.
- **Status push:** every stop (idle, off, replaced, cost guard, shutdown) pushes `collaboration: { on: false }` to the
  desktop link, so the app clears its chip.
- **Logging:** one info line per wake and per stop (exists); add one debug line per check result (changed /
  unchanged / busy) behind the collaboration log level, and one warn when a check is skipped as busy for more than
  5 minutes.
- **Tests:** a real-gateway test that runs a real Signal-channel turn (fake signal-cli, real event bus, real
  server-chat listener registered first, `isControlUiVisible: false`) which calls `collaborate on`, then changes the
  source: the watcher wakes once after the run ended; then no change for `idleOffMin` (shortened) switches it off and
  pushes `on: false`. Unit test: `end` event without `sessionKey` and with the run context already cleared still ends
  the run.

## 5. Streaming to the desktop

The desktop link already forwards `assistant` text deltas. Confirm they are sent for Signal-channel runs (not only
control-UI runs), with `runId` and the session key, in order, and that the final run report carries the delivered
Signal message id (run_links). Fix any gap; test with a Signal-channel turn that the desktop receives the deltas and
the final message id. Signal delivery itself is unchanged (final message only).
