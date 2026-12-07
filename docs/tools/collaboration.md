---
summary: "Collaboration mode: the agent keeps seeing the person's changes to a shared desk page or file"
read_when:
  - You work with the agent on a shared page, spreadsheet, document or file
  - You want to know what the collaborate and no_action tools do
title: "Collaboration mode"
---

# Collaboration mode

While you and the agent work on the same thing (a page on the agent desk, a spreadsheet, a document,
a file in its workspace), collaboration mode lets the agent keep seeing your changes and react when it
makes sense.

## Tools

- `collaborate` (any channel): `{ action: "on"|"off"|"status", source?, intervalSec?, idleOffMin? }`.
  - `source`: `{ kind: "desk", desk? }` watches the agent desk (the default desk when `desk` is
    omitted); `{ kind: "file", path }` watches a file in the agent workspace. Files outside the
    workspace (and symlinks that lead out of it) are refused.
  - `intervalSec`: seconds between checks, 2 to 60 (default 5). `idleOffMin`: minutes without a change
    from you before it turns off by itself (default 15).
  - One watch per chat; `on` again replaces it. The agent turns it on by itself when you are clearly
    working on something together and off when the work is done. You can also say
    "collaboration mode on" or "off".
- `no_action` (always available): "Nothing needs doing right now." Ends the turn with no message.

## How it works

- The gateway checks the source every `intervalSec` without calling the model:
  - desk: `agentdesk snapshot --name <desk> --json` (url, title, visible text, screen hash);
  - file: stat, then sha256 when the stat changed.
- When the source changed, the gateway waits until it has been stable for 1.5 s (you are still
  typing), then wakes the agent once with `[collaboration] <source> changed:` and a compact diff of the
  visible text (at most 4,000 characters). When the page text is unchanged but the screen changed, the
  agent is told "the screen changed" with the path of a fresh screenshot.
- It never wakes the agent while one of its runs in that chat is in progress; changes made meanwhile
  become one wake after the run.
- The agent's own edits do not wake it: changes observed while one of its tools runs, and the state at
  the end of each of its runs, become the new baseline.
- The agent calls `no_action` when your change needs no response.

## Turning off

- After `idleOffMin` minutes without a change from you it turns off silently.
- Cost guard: more than 120 wakes in one hour turns it off, and the chat gets one line saying that
  collaboration paused.

## FreeClaw Desktop

The desktop link status carries `collaboration: { on, source, since }` for each session; the app
shows a chip while it is on.
