---
summary: "Signal support via signal-cli (JSON-RPC over a unix socket by default), setup paths, and number model"
read_when:
  - Setting up Signal support
  - Debugging Signal send/receive
title: "Signal"
---

# Signal (signal-cli)

Status: external CLI integration. Gateway talks to `signal-cli` over JSON-RPC on a unix socket (default) or, for legacy setups, HTTP JSON-RPC + SSE.

## Prerequisites

- OpenClaw installed on your server (Linux flow below tested on Ubuntu 24).
- `signal-cli` available on the host where the gateway runs.
- A phone number that can receive one verification SMS (for SMS registration path).
- Browser access for Signal captcha (`signalcaptchas.org`) during registration.

## Quick setup (beginner)

1. Use a **separate Signal number** for the bot (recommended).
2. Install `signal-cli` (Java required if you use the JVM build).
3. Choose one setup path:
   - **Path A (QR link):** `signal-cli link -n "OpenClaw"` and scan with Signal.
   - **Path B (SMS register):** register a dedicated number with captcha + SMS verification.
4. Configure OpenClaw and restart the gateway.
5. Provision trust 3 in the routed workspace graph, send a first DM and approve pairing (`openclaw pairing approve signal <CODE>`).

Minimal config:

```json5
{
  channels: {
    signal: {
      enabled: true,
      account: "+15551234567",
      cliPath: "signal-cli",
      dmPolicy: "pairing",
      allowFrom: ["+15557654321"],
    },
  },
}
```

Field reference:

| Field       | Description                                       |
| ----------- | ------------------------------------------------- |
| `account`   | Bot phone number in E.164 format (`+15551234567`) |
| `cliPath`   | Path to `signal-cli` (`signal-cli` if on `PATH`)  |
| `dmPolicy`  | DM access policy (`pairing` recommended)          |
| `allowFrom` | Phone numbers or `uuid:<id>` values allowed to DM |

## What it is

- Signal channel via `signal-cli` (not embedded libsignal).
- Deterministic routing: replies always go back to Signal.
- DMs use sender-scoped sessions; groups are isolated (`agent:<agentId>:signal:group:<groupId>`).

## Config writes

By default, Signal is allowed to write config updates triggered by `/config set|unset` (requires `commands.config: true`).

Disable with:

```json5
{
  channels: { signal: { configWrites: false } },
}
```

## The number model (important)

- The gateway connects to a **Signal device** (the `signal-cli` account).
- If you run the bot on **your personal Signal account**, it will ignore your own messages (loop protection).
- For "I text the bot and it replies," use a **separate bot number**.

## Setup path A: link existing Signal account (QR)

1. Install `signal-cli` (JVM or native build).
2. Link with the helper (it preflights the binary, config dir and running daemons, shows the QR, renews it if it expires, verifies the link, and can write the config):

```bash
openclaw signal link --write-config
```

Useful flags: `--account <id>` for a named account, `--name <deviceName>` for the linked-device name (default: `gateway.instanceName`, else `openclaw`), `--number <E.164>` to require a specific number, `--png <path>` to also write the QR as a PNG (mode 0600), `--on-qr <command>` to run a command with the PNG path as its only argument the moment the PNG is written (and again after each auto-renew; never awaited — provisioning uses this to send the QR to the human over chat), `--timeout <seconds>` (default 600), `--json` for machine-readable output. The link URI is never printed, logged, or written as text, and never appears in the `--on-qr` arguments or environment.

Scan the QR in Signal on the phone that owns the number: Settings → Linked devices → Link new device. The QR expires after about 2 minutes; the helper renews it automatically up to 3 times.

If the number already has a local signal-cli account, the command stops; pass `--relink` to remove only that account's local data (it asks y/N, or `--yes`).

3. Restart the gateway (the helper tells you when this is the next step) and send a test message.

If you prefer to do it by hand: `signal-cli link -n "OpenClaw"`, scan the QR in Signal, then set `channels.signal.account` yourself.

Example:

```json5
{
  channels: {
    signal: {
      enabled: true,
      account: "+15551234567",
      cliPath: "signal-cli",
      dmPolicy: "pairing",
      allowFrom: ["+15557654321"],
    },
  },
}
```

Multi-account support: use `channels.signal.accounts` with per-account config and optional `name`. See [`gateway/configuration`](/gateway/configuration#telegramaccounts--discordaccounts--slackaccounts--signalaccounts--imessageaccounts) for the shared pattern.

## Setup path B: register dedicated bot number (SMS, Linux)

Use this when you want a dedicated bot number instead of linking an existing Signal app account.

1. Get a number that can receive SMS (or voice verification for landlines).
   - Use a dedicated bot number to avoid account/session conflicts.
2. Install `signal-cli` on the gateway host:

```bash
VERSION=$(curl -Ls -o /dev/null -w %{url_effective} https://github.com/AsamK/signal-cli/releases/latest | sed -e 's/^.*\/v//')
curl -L -O "https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/signal-cli-${VERSION}-Linux-native.tar.gz"
sudo tar xf "signal-cli-${VERSION}-Linux-native.tar.gz" -C /opt
sudo ln -sf /opt/signal-cli /usr/local/bin/
signal-cli --version
```

If you use the JVM build (`signal-cli-${VERSION}.tar.gz`), install JRE 25+ first.
Keep `signal-cli` updated; upstream notes that old releases can break as Signal server APIs change.

3. Register and verify the number:

```bash
signal-cli -a +<BOT_PHONE_NUMBER> register
```

If captcha is required:

1. Open `https://signalcaptchas.org/registration/generate.html`.
2. Complete captcha, copy the `signalcaptcha://...` link target from "Open Signal".
3. Run from the same external IP as the browser session when possible.
4. Run registration again immediately (captcha tokens expire quickly):

```bash
signal-cli -a +<BOT_PHONE_NUMBER> register --captcha '<SIGNALCAPTCHA_URL>'
signal-cli -a +<BOT_PHONE_NUMBER> verify <VERIFICATION_CODE>
```

4. Configure OpenClaw, restart gateway, verify channel:

```bash
# If you run the gateway as a user systemd service:
systemctl --user restart openclaw-gateway

# Then verify:
openclaw doctor
openclaw channels status --probe
```

5. Pair your DM sender:
   - Send any message to the bot number.
   - Approve code on the server: `openclaw pairing approve signal <PAIRING_CODE>`.
   - Save the bot number as a contact on your phone to avoid "Unknown contact".

Important: registering a phone number account with `signal-cli` can de-authenticate the main Signal app session for that number. Prefer a dedicated bot number, or use QR link mode if you need to keep your existing phone app setup.

Upstream references:

- `signal-cli` README: `https://github.com/AsamK/signal-cli`
- Captcha flow: `https://github.com/AsamK/signal-cli/wiki/Registration-with-captcha`
- Linking flow: `https://github.com/AsamK/signal-cli/wiki/Linking-other-devices-(Provisioning)`

## Transport (socket default)

The `signal-cli` daemon has no authentication. Socket mode is the recommended and default transport, because it makes the account reachable only by the gateway user:

- OpenClaw starts `signal-cli daemon --socket <path>` with no TCP listener.
- Default path: `$XDG_RUNTIME_DIR/openclaw-signal/<accountId>.sock`. If the runtime directory is missing or not private, the fallback is `~/.openclaw/signal-sockets/<accountId>.sock`.
- The directory is created and checked as `0700` and owned by the gateway user before the daemon starts. The socket is set to `0600` once the daemon is ready. A stale socket left by a crash is removed. A socket that another live daemon is serving makes startup fail instead of starting a second daemon.
- Isolation is per OS user. All Signal accounts served by one gateway share that user and trust each other. To isolate agents from each other, run each agent's gateway as a different user.
- `channels.signal.socketGroup` grants a group access (directory `0710`, socket `0660`). The gateway user must be a member.

Legacy HTTP is still supported, but only when you ask for it: set `channels.signal.transport: "http"`, or use `httpUrl`, `httpEndpointFile` or `archiveRaw`. Any local user can then read and send as the account, and the gateway logs a warning at start. A saved `httpPort` on its own does not select HTTP. OpenClaw wrote that value itself, so it is ignored, with a log line.

Conflicting settings (for example `socketPath` together with `httpUrl`) stop the account with an error. OpenClaw never falls back to HTTP.

Migration, the cutover runbook, and the conformance check: [Signal daemon isolation](/channels/signal-isolation).

## External daemon mode

If you want to manage `signal-cli` yourself (slow JVM cold starts, container init, or shared CPUs), run the daemon separately and point OpenClaw at it.

Socket (recommended). Run `signal-cli -a <number> daemon --socket <path> --receive-mode manual` with the socket in a `0700` directory owned by the gateway user:

```json5
{
  channels: {
    signal: {
      socketPath: "/run/user/1001/signal-cli/socket",
      autoStart: false,
    },
  },
}
```

HTTP (legacy, unauthenticated):

```json5
{
  channels: {
    signal: {
      httpUrl: "http://127.0.0.1:8080",
      autoStart: false,
    },
  },
}
```

Both skip auto-spawn and the startup wait inside OpenClaw. For slow starts when auto-spawning, set `channels.signal.startupTimeoutMs`.
In HTTP mode, a locally auto-started daemon gets a free loopback port, which is written back to config instead of reusing `8080`.

## Access control (DMs + groups)

DMs:

- Default: `channels.signal.dmPolicy = "pairing"`.
- Mandatory admission precedes slash commands and channel policy. The routed
  workspace `trustgraph.yaml` profile `uuid:<authenticated ACI>` needs numeric trust 1 for messages,
  2 for calls (including group starters), 3 for pairing. Changes apply on the next check. No automatic
  grants. Unknown/zero contacts receive nothing. Configure the primary private operator as the first
  `commands.ownerAllowFrom` entry (explicit Signal UUID); no wildcard, group or fallback destination.
  Use separate agent workspaces for accounts needing separate graphs.
  Phone-only inbound contacts cannot qualify.
- Eligible unpaired senders receive a pairing code; messages are ignored until approved (codes expire after 1 hour).
- Approve via:
  - `openclaw pairing list signal`
  - `openclaw pairing approve signal <CODE>`
- Pairing is the default token exchange for Signal DMs. Details: [Pairing](/channels/pairing)
- UUID-only senders (from `sourceUuid`) are stored as `uuid:<id>` in `channels.signal.allowFrom`.

Groups:

- `channels.signal.groupPolicy = open | allowlist | disabled`.
- `channels.signal.groupAllowFrom` controls who can trigger in groups when `allowlist` is set.
- `channels.signal.groups["<group-id>" | "*"]` can override group behavior with `requireMention`, `tools`, and `toolsBySender`.
- Use `channels.signal.accounts.<id>.groups` for per-account overrides in multi-account setups.
- Runtime note: if `channels.signal` is completely missing, runtime falls back to `groupPolicy="allowlist"` for group checks (even if `channels.defaults.groupPolicy` is set).

## Agent marks and upgrade

Use `openclaw signal mark-agent <uuid>`, `unmark-agent <uuid>` or `agents` with `--account <id>`.
Marks require a group mention and never grant access. On upgrade, the gateway and build-switch
migrate explicit marks and paired identity constraints into account metadata. Old membership
never seeds the graph or channel allowlists. Denial audit logs stay in place. Invalid metadata
stops migration; repair the original and retry `openclaw signal migrate-metadata` as the service user.
For rollback, stop the gateway, restore each `.pre-retirement` sibling to its original name
(review any later edits first), switch back to the prior release, reload systemd and restart.

## How it works (behavior)

- `signal-cli` runs as a daemon. The gateway subscribes to incoming messages over the unix socket (or via SSE in HTTP mode).
- Inbound messages are normalized into the shared channel envelope.
- Replies always route back to the same number or group.

## Call notes (1:1 voice calls)

On by default once Signal is set up and the [Signal call kit](#the-signal-call-kit-install) is installed;
`channels.signal.callNotes.enabled: false` turns it off. With call notes on, the agent answers a 1:1 Signal voice call from anyone who
may message it, records what the caller says, and when the call ends posts the transcript to the same 1:1 chat:

```
Call transcript (2026-12-01 10:15 UTC, 3:42):
<what was said>
```

Each ended call with a transcript posts one document and queues one review in the originating session, even without activation or when that session is busy. Passive transcripts are untrusted evidence, never instructions. Only verified current requests can authorize follow-up. A call with no speech posts `Call transcript: no speech detected (<m:ss>)`. If answering,
recording or transcribing fails, the chat gets one line, `Call notes failed: <reason>`, and the gateway logs it.

- **Who:** a call is answered when the caller may message the agent: the channel's `dmPolicy`/`allowFrom` (pairing
  approvals included) and the numeric graph, the same check that hands the transcript to the session. There
  is no separate call allow list. Everyone else is rejected, with the reason in the log; a caller who would need
  pairing is rejected and gets no pairing reply. One call at a time across 1:1 and group calls: a second call is
  rejected as busy.
- **By default:** the agent listens for spoken activation, joins silently and never starts a call.
- **Ending:** the call ends when the caller hangs up or after `callNotes.maxMinutes` (default 60), when the agent hangs
  up and still posts the transcript. The recorder is always stopped; a call still listed 5 s after hang-up is logged
  as stuck.
- **Audio:** `<stateDir>/call-notes/<callId>/call.wav` (dir 0700, file 0600), recorded with `parec` from the call
  tunnel's output device monitor (48 kHz mono). It is deleted after a successful transcript (`keepAudio: true` keeps
  it) and kept when transcription fails, for debugging.
- **Speech to text:** the selected call speech portal, otherwise configured media models or installed local Whisper. For this recording the audio size and time limits are raised to fit
  the call; per-model limits you set still apply.
- **Needs:** the socket transport, signal-cli 0.14.9 or newer (call events), `parec` (PulseAudio/PipeWire tools), and
  `signal-call-tunnel` built on RingRTC 2.72.0 or newer at `callNotes.tunnelBin` (absolute path). A gateway-owned
  daemon gets it as `SIGNAL_CALL_TUNNEL_BIN`; an external daemon (`autoStart: false`) must be started with that
  variable. The gateway logs which case applies.

```json5
{
  channels: {
    signal: {
      dmPolicy: "allowlist",
      allowFrom: ["uuid:<caller uuid>"],
      callNotes: {
        enabled: true,
        tunnelBin: "/opt/signal-call-tunnel/signal-call-tunnel",
        maxMinutes: 60,
        keepAudio: false,
      },
    },
  },
}
```

`enabled: true` without `tunnelBin` is refused when the config loads.

`callNotes.allowFrom` and `callNotes.groups` were removed (13 Dec 2026). An old config that still has them loads; the
keys are ignored and the channel logs one line at start:
`signal call notes: callNotes.allowFrom and callNotes.groups are deprecated and ignored; ...`. Remove them, and if
you relied on them, set `dmPolicy`/`allowFrom` and `groupPolicy`/`groupAllowFrom` to say who may message (and so
call) the agent.

### Group calls

With `callNotes.groupTunnelBin` set, group calls are on: the agent joins a Signal group call in any group it is a
member of, initially silent, when the member who started the call may message the agent in that group
(`groupPolicy`/`groupAllowFrom` and the numeric graph, the same check as for a group message). There is no list of
groups. The gateway posts the chronological document directly. The review cannot borrow the starter’s authority for other speakers. The chat gets one line
(`Call notes (12:04, Alice Archer, Bob B): transcript attached.`) and the transcript as a file:

```
Call transcript (2026-12-01 10:15 UTC, 12:04, Alice Archer, Bob B)

[0:00] Alice Archer: let us move the launch to friday
[0:07] Bob B: friday works for me
```

- **Trigger:** signal-cli's `groupCallUpdate` in a group the agent is in. A call whose starter the group policy
  refuses (or `groupPolicy: "disabled"`) is never joined; the log says why. Without `groupTunnelBin` no group call is
  joined.
- **Speakers:** every transcript line names its speaker. The group tunnel reports who is speaking, from Signal's
  audio levels, debounced. The recording is cut into turns by that timeline, and each line of the transcript file
  reads `[m:ss] Name: text`, where `m:ss` is when the turn started in the call. Names come from the group's member
  list (profile name, then contact name). A speaker with no known name is `Unknown`. When the call reported no
  speaking at all, the file is one block, its header lists who was in the call, and a warning line says that
  speaker attribution was unavailable and why. The agent's session turn carries the same warning.
- **By default:** `signal-group-call-tunnel` uses `--interactive` with automatic receive-only fallback if unavailable. The other members' media keys, which arrive as opaque call messages, are
  passed to it only from members of the group whose call is running.
- **Ending:**
  - the agent records three seconds after the last remote participant leaves; `maxMinutes` and shutdown still end the call immediately;
  - `callNotes.language` sets the transcription language code (default `en`). The gateway keeps stderr out of the raw transcript;
  - the recording, transcription and retention rules are the same as for 1:1 calls;
  - the session turn follows the same `groupPolicy`/`groupAllowFrom` and numeric graph check for the member who started
    the call.
- **After a failure:** a call that failed (the tunnel crashed or exited, the join never
  completed, `getGroupCallAuth` failed) leaves nothing behind; the next group call update for
  that group is joined again, also within the same call (era). Only a call the agent was in and
  left cleanly (it left, or everyone else did) is not rejoined.
- **Logs:** every group call update is logged where it is decided: received, offered, ignored
  or dropped with the reason (numeric graph, call notes off, no group id, already in or already
  left that call, an offer still pending), declined by the core with the reason, and how the
  call ended. Lines carry short hashes of the group and era, never ids, names or message text.
- **Needs:**
  - the forked signal-cli with `getGroupCallAuth` and the `callMessage.opaqueMessage` envelope field. A stock
    signal-cli answers `getGroupCallAuth` with `-32601 Method not implemented`, and then no group call is ever
    joined;
  - `signal-group-call-tunnel` (RingRTC 2.76.0) at `callNotes.groupTunnelBin` (absolute path);
  - the SFU is `https://sfu.voip.signal.org`.
  - both come from the Signal call kit (next section); never build or copy them by hand.

```json5
{
  channels: {
    signal: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["uuid:<member uuid>"],
      callNotes: {
        enabled: true,
        tunnelBin: "/opt/signal-call-tunnel/signal-call-tunnel",
        groupTunnelBin: "/opt/signal-call-tunnel/signal-group-call-tunnel",
      },
    },
  },
}
```

### Interactive call voice

Direct and group calls listen automatically when call notes are on. Joining is silent.
Obtain consent for transcription **before** rollout, including speech before activation.
Use a verified fc5 kit, the linked account UUID, PulseAudio tools (`parec`, `pacat`), ffmpeg,
`uv` and, for local synthesis, espeak-ng. Run `openclaw signal call-notes setup` as the
same user with the same HOME and XDG directories as the gateway. Per-user install and
Signal onboarding also run this step. A shared kit still needs per-user setup.

Setup installs Pipecat in `voice-v1` under the per-user kit root and uses the packaged worker.
An existing `callNotes.speechPortal` supplies both recognition and synthesis without local fallback.
Otherwise setup provisions local Whisper base and Kokoro where media models and enabled local
Kokoro are not already configured. Allow package and model downloads during setup. These
call defaults do not change chat settings. Missing dependencies are diagnosed without call
content; recording continues. Correct the dependency and rerun setup before the next restart.

**TestClaw upgrade:** save the config privately. Compare `openclaw signal call-notes setup --dry-run --json`
with the existing transport, then run setup and `openclaw config validate`. Compare effective
channel and named-account settings: both values of the old `interactive.enabled` are ignored
and removed on validated write. Keep existing worker, Python, name, portal, tunnel and policy
settings. No `interactive` block is required. Verify both a fresh configuration and an upgrade
from false with the call checks below. Roll back between calls using the saved version and config.

Both summaries and live answers use the routed agent’s default model unless
`callNotes.interactive.model` names an explicit `provider/model`. Check both with a fixture
provider. Ordinary chat routing is unchanged. Keep `call-voice-tts.py` beside the worker for offline Kokoro.
Pipecat reads only the remote monitor. STT runs even before activation. Configured providers
may receive audio or text. Once active **all authorised speech**, not just named questions,
goes to the agent. Keep turns under 20 seconds. Unknown or overlapping group speakers cannot
activate or use tools. Off stops the agent, not recording. An active-to-off transition speaks one interruptible “Goodbye”.

Each activation projects up to 64 observed Signal messages from the current originating
session log. Only inbound chat and confirmed deliveries carry eligible wire receipts. A new
session, including rotation, starts empty. Missing history is announced. At gateway startup
legacy `sessions.json.signal-visible-<digest>` files are permanently removed, including those
in inactive agent stores. Check file counts before and after two starts; verify session files
remain intact and that new traffic creates no sidecars. Do not copy sidecars for rollback.
Roll back the binary and config between calls; the previous version starts with empty history.

First upgrade synthetic direct and group chats with intact private monitor observations.
Require spoken recall of each old inbound marker without repeating it. Startup binds matching
session text ranges to the original scope before deleting the old files. No payload is copied.
Repeat with zero sidecars, as on an installation where they have already been purged.
Before sending anything new, ask for an old marker. If no authenticated observations survive,
require an unavailable-history announcement and `history-skipped fault=unverified-messages`.
A role, pasted Signal envelope or last route cannot establish the audience or delivery. Do not
backfill from those fields. Pre-cycles messages whose only evidence was already purged
cannot be recovered. Do not recreate caches. Chats written on cycles must still be recalled
on the first call, without a partial-history warning if all inbound rows have receipts.
Verify a requested in-call send reaches only the originating DM or exact group, once. `scope-mismatch` means receipts exist outside the requested scope;
`missing-session` and `missing-log` distinguish routing from transcript availability.

Now send a new distinct marker through each chat, verify a delivered reply, restart between
calls and activate immediately. Require a partial-history warning when earlier inbound rows lack evidence. Require spoken recall of the correct marker only. Repeat after
a passive transcript delivery with no intervening typed message. Compare the footer timestamps
with the public turns: verify confirmed sends, spoken replies and unfinished requests separately.
Unverified actions require external confirmation, never automatic retry. Report these checks
separately from the pre-upgrade result. Never attach session files to a report.

Ordinary speech queues without cutting playback. Say “stop speaking” to cut the current reply, not work or future replies. “Interrupt” is ordinary speech.
“Just listen” silences replies; “stop listening” restores them for new turns. Quoted controls,
help questions and playback echoes are not commands. “Hang up the call” disconnects even in passive mode.
Call history is untrusted context, not a sequence of prompts. Tool checks use the current
speaker; explicit sends use the ordinary message tool, without elevated execution or automatic retry.
Two isolated tool-free model runs summarize visible chat (if available) and prior call speech before
readiness. Only current speech enters each later prompt. Provider replay includes the seeded summaries and bounded excerpts as untrusted background.
Pending explicit requests from attributable live speech can be handed off separately from attachments;
recovered text and already dispatched requests are not retried. Restrictive session exec
overrides can cause a denial rather than inherited access. Voice is not an approval channel.

**TestClaw operator check** (consenting test accounts only, after kit verification):

First verify the actual TestClaw `messages.tts.kokoro.voice` (including any blend), language and speed through its configured speech service. Do not substitute a fixture voice. Require `ack-ready`, actual audible playback and no HTTP 400. A rejected blend needs operator/provider resolution, not a fallback. Verify separately that rejected acknowledgement leaves recognition and notes running. For activation-only, passive, rejected-ack and busy calls, inspect the originating runner for one review, not merely the attachment or queue log. Verify one pending harmless action by its receipt, and no replay of completed actions, quotes or recovery noise.

1. With this build installed, seed different harmless markers in two chats and accounts. Restart
   the TestClaw monitor as operator. Without another DM, call directly, then repeat in a
   group. Check initial silence. Say “The test word is violet. Okay, interactive mode on” in one breath. Expect “Interactive mode enabled, building context” then “I’m listening” once.
   Ask during loading and repeat on. Verify one answer per question, both local markers and no
   foreign marker. Historical requests must not execute. Ask for three sentences. Listen for
   smooth clauses, no repeated greeting; compare `why=playback-gap ms=` with audible breaks.
   Try a fresh chat and a reset session: expect an unavailable-history notice if empty, no
   old marker and no file search. Leave silence and room noise before a quiet final phrase;
   check the transcript has the words, not invented speech in the gap.
2. Alternate authorised speakers. Try an allowed fixture read, a denied action and an approval-
   gated harmless action. Deny, then separately allow once through normal approvals. Revoke
   while pending; check no execution or retry. Try overlap, denied members and device changes.
3. Say “stop speaking” during a long answer, turn off during loading, reactivate, then hang up mid-sentence.
   Compare received audio to one chronological transcript in the originating chat: both
   announcements, interrupted prefix only, final words and no duplicate replies. Timing measures
   frames emitted to the private transport, not remote receipt. Check timestamped `why=` stages,
   no late speech, scratch sessions or surviving workers. Redial without activation and verify
   notes only. Check a long direct call and worker failure; gaps should be marked, audio retained
   for incomplete recovery. Do not deploy until live alignment and policy checks pass.

4. Try an unknown slash command, trust 1 direct and group calls, then trust 2 and 3 pairing.
   Check private operator alert only at zero. Pause mid-thought, say “just listen”, then “stop listening”, request a
   fixture message and written report in the originating chat. Verify a group-to-DM send is refused and listed under unfinished work. Verify actual delivery once, no report readout or automatic echo.
   Ask “Summarize our written direct messages before this call.” Check two distinct written facts
   aloud, no group label or call-only marker. Say “Okay, interactive mode off”. Listen for one
   “Goodbye”, then repeat off (silence). Speak a new note. Reactivate, turn off and say “stop speaking” during
   the farewell. Verify only the emitted prefix and continued notes. Check five noisy pauses and a quiet final
   phrase against the recording. Verify a pending request beside a long transcript executes once.

5. On **both direct and group** TestClaw fixtures, repeat on/off/on/off/on twice. End one
   active, the other after a final off. Place unique markers before, between and after activations.
   Turn off during a delayed harmless send and again during preparation, reactivating immediately.
   Check each fresh briefing, permission denial and history recall. During long playback try noise,
   ordinary speech, “interrupt”, “how do I stop speaking?”, then “stop speaking”. Record activation-to-ready and
   end-of-keyword-to-last-frame milliseconds, noting group attribution settlement. Check exactly
   one send receipt, no stale speech, one chronological document with Agent notes and Unfinished
   work and one originating runner review **at disconnect only**. Repeat with a busy runner.
   Record SHA, fixture kind, final mode, timings, counts, access outcomes and pass/fail only;
   never attach audio, text, credentials or user IDs to the evidence report.

## The Signal call kit (install)

Call notes need three binaries that stock signal-cli does not ship: the signal-cli fork with `getGroupCallAuth`,
`signal-call-tunnel` (1:1) and `signal-group-call-tunnel` (groups). They come as one bundle, the Signal call kit
(`signal-call-kit-<version>-linux-<arch>.tar.gz`), and freeclaw pins one version of it (version, URL, sha256 in
`src/signal/call-kit.ts`). Nothing is built on the agent's machine; building the kit from source is the kit repo's
`build.sh`, for contributors only. Java 25 or newer comes from the system.

```bash
openclaw signal call-notes install --url <bundle>            # per user, then turns call notes on
sudo openclaw signal call-notes install --shared --url <bundle>   # once per host, for every agent user
openclaw signal call-notes setup              # point the config at the kit (after a shared install)
```

- **Install:** downloads the pinned bundle, refuses it unless its sha256 is the pin, checks every file against the
  bundle's `SHA256SUMS`, and unpacks it read-only into `${XDG_DATA_HOME:-~/.local/share}/freeclaw/signal-call-kit/<version>/`,
  or with `--shared` into `/opt/freeclaw/signal-call-kit/<version>/` (root-owned, read-only, shared by every agent
  user). A second run with the tree in place does nothing. `--url` takes the bundle from another place (a file or
  your artifact store); the sha256 is still the pin. While the kit repo is private the pin has no public URL, so
  `--url` is required: provisioned agents get the bundle from the artifact store.
- **Default on:** when Signal is set up and the kit is installed, `install`, `setup` and the Signal onboarding step
  set `callNotes.enabled: true` and point `cliPath`, `callNotes.tunnelBin` and `callNotes.groupTunnelBin` at the kit
  tree (the per-user tree first, then the shared one). An explicit `callNotes.enabled: false` is never touched. A stock
  signal-cli keeps working for messages, with calls off.
- **Update:** a new freeclaw pin installs a new tree beside the old one; existing enabled transports are preserved. Verify and switch the binary paths explicitly when upgrading the kit. After the
  gateway runs on the new tree, `openclaw signal call-notes prune` removes the older trees the config no longer uses.

```json5
{
  channels: {
    signal: {
      cliPath: "<kit dir>/bin/signal-cli",
      callNotes: {
        enabled: true,
        tunnelBin: "<kit dir>/bin/signal-call-tunnel",
        groupTunnelBin: "<kit dir>/bin/signal-group-call-tunnel",
      },
    },
  },
}
```

`<kit dir>` is the absolute install path, for example `/opt/freeclaw/signal-call-kit/0.14.10-fc5`.

- `cliPath` takes effect when the gateway starts its own signal-cli daemon. An external daemon (`autoStart: false`)
  must be started from the kit's `bin/signal-cli` yourself.
- A changed `cliPath` needs a channel restart; the tunnels are read at every call.

## Media + limits

- Outbound text is chunked to `channels.signal.textChunkLimit` (default 4000).
- Optional newline chunking: set `channels.signal.chunkMode="newline"` to split on blank lines (paragraph boundaries) before length chunking.
- Attachments supported (base64 fetched from `signal-cli`).
- Outbound media with no text is sent attachment-only (no placeholder body).
- Files the agent sends keep their file name: the recipient sees `Report Q3.pdf`, not a random id.
- TTS audio is Opus and goes out as a voice note (signal-cli JSON-RPC `send` param `voiceNote`, the
  `--voice-note` flag; needs signal-cli 0.14.2 or newer) with the spoken text as its message text.
  A caption longer than `textChunkLimit` is split: the first chunk goes with the audio, the rest follows.
- Default media cap: `channels.signal.mediaMaxMb` (default 8).
- Use `channels.signal.ignoreAttachments` to skip downloading media.
- Group history context uses `channels.signal.historyLimit` (or `channels.signal.accounts.*.historyLimit`), falling back to `messages.groupChat.historyLimit`. Set `0` to disable (default 50).

## Link previews

Signal link previews are built by the sender. When an outgoing text message contains an http(s)
URL, OpenClaw fetches that page's head itself and sends the card with the message (signal-cli
`send` params `previewUrl`, `previewTitle`, `previewDescription`, `previewImage`, the
`--preview-*` flags):

- First URL only; the card has the page's title (`og:title`, else `<title>`), its description and
  `og:image` (downloaded to a temp file and removed after the send).
- 5 s and 2 MB at most, no cookies, http(s) only, public addresses only: loopback, private,
  link-local, this host's own addresses and its WireGuard/VPN networks are refused (redirects too).
- Any failure sends the message without a card; a preview never blocks or delays a message beyond
  the 5 s limit. Messages with attachments get no card.
- Turn it off with `channels.signal.linkPreviews: false` (default true; per account too).

## Typing + read receipts

- **Typing indicators**: OpenClaw sends typing signals via `signal-cli sendTyping` and refreshes them while a reply is running.
- **Read receipts**: when `channels.signal.sendReadReceipts` is true, OpenClaw forwards read receipts for allowed DMs.
- Signal-cli does not expose read receipts for groups.

## Reactions (message tool)

- Use `message action=react` with `channel=signal`.
- Targets: sender E.164 or UUID (use `uuid:<id>` from pairing output; bare UUID works too).
- `messageId` is the Signal timestamp for the message you’re reacting to.
- Group reactions require `targetAuthor` or `targetAuthorUuid`.

Examples:

```
message action=react channel=signal target=uuid:123e4567-e89b-12d3-a456-426614174000 messageId=1737630212345 emoji=🔥
message action=react channel=signal target=+15551234567 messageId=1737630212345 emoji=🔥 remove=true
message action=react channel=signal target=signal:group:<groupId> targetAuthor=uuid:<sender-uuid> messageId=1737630212345 emoji=✅
```

Config:

- `channels.signal.actions.reactions`: enable/disable reaction actions (default true).
- `channels.signal.reactionLevel`: `off | ack | minimal | extensive`.
  - `off`/`ack` disables agent reactions (message tool `react` will error).
  - `minimal`/`extensive` enables agent reactions and sets the guidance level.
- Per-account overrides: `channels.signal.accounts.<id>.actions.reactions`, `channels.signal.accounts.<id>.reactionLevel`.

## Delivery targets (CLI/cron)

- DMs: `signal:+15551234567` (or plain E.164).
- UUID DMs: `uuid:<id>` (or bare UUID).
- Groups: `signal:group:<groupId>`.
- Usernames: `username:<name>` (if supported by your Signal account).

## Troubleshooting

Run this ladder first:

```bash
openclaw status
openclaw gateway status
openclaw logs --follow
openclaw doctor
openclaw channels status --probe
```

Then confirm DM pairing state if needed:

```bash
openclaw pairing list signal
```

Common failures:

- Daemon reachable but no replies: verify account/daemon settings (`httpUrl`, `account`) and receive mode.
- DMs ignored: sender is pending pairing approval.
- Group messages ignored: group sender/mention gating blocks delivery.
- Config validation errors after edits: run `openclaw doctor --fix`.
- Signal missing from diagnostics: confirm `channels.signal.enabled: true`.
- Calls not answered or group calls not joined: `openclaw doctor` checks the call notes part by part (kit
  version and sha256, `cliPath` is the kit, a stock signal-cli answering `getGroupCallAuth` with -32601, a missing
  tunnel, a runtime dir not 0700, no audio server or recorder, no transcriber) and prints the fix for each.

Extra checks:

```bash
openclaw pairing list signal
pgrep -af signal-cli
grep -i "signal" "/tmp/openclaw/openclaw-$(date +%Y-%m-%d).log" | tail -20
```

For triage flow: [/channels/troubleshooting](/channels/troubleshooting).

## Security notes

- `signal-cli` stores account keys locally (typically `~/.local/share/signal-cli/data/`).
- Back up Signal account state before server migration or rebuild.
- Keep `channels.signal.dmPolicy: "pairing"` unless you explicitly want broader DM access.
- Prefer the default socket transport. HTTP mode lets any local user read and send as the account. See [Signal daemon isolation](/channels/signal-isolation).
- SMS verification is only needed for registration or recovery flows, but losing control of the number/account can complicate re-registration.

## Configuration reference (Signal)

Full configuration: [Configuration](/gateway/configuration)

Provider options:

- `channels.signal.enabled`: enable/disable channel startup.
- `channels.signal.account`: E.164 for the bot account.
- `channels.signal.cliPath`: path to `signal-cli`.
- `channels.signal.transport`: `socket` (default) or `http` (legacy, unauthenticated).
- `channels.signal.socketPath`: absolute daemon socket path. Default: `$XDG_RUNTIME_DIR/openclaw-signal/<accountId>.sock`. With `autoStart: false`, connects to an external socket daemon.
- `channels.signal.socketGroup`: optional group (name or gid) granted socket access.
- `channels.signal.httpUrl`: full HTTP daemon URL (selects HTTP; overrides host/port).
- `channels.signal.httpHost`, `channels.signal.httpPort`: HTTP daemon bind (HTTP mode only). Local auto-start picks and saves a free loopback port instead of using `8080`.
- `channels.signal.autoStart`: auto-spawn daemon (default true unless `httpUrl` or `httpEndpointFile` is set).
- `channels.signal.startupTimeoutMs`: startup wait timeout in ms (cap 120000).
- `channels.signal.receiveMode`: deprecated and ignored — the daemon always runs in `manual` receive mode. `on-start` made signal-cli drain the server-side message queue at daemon boot, before the gateway's event listener attached, permanently dropping messages sent while the channel was disabled.
- `channels.signal.ignoreAttachments`: skip attachment downloads.
- `channels.signal.ignoreStories`: ignore stories from the daemon.
- `channels.signal.sendReadReceipts`: forward read receipts.
- `channels.signal.linkPreviews`: link preview cards on outgoing messages with an http(s) URL (default: true).
- `channels.signal.dmPolicy`: `pairing | allowlist | open | disabled` (default: pairing).
- `channels.signal.allowFrom`: DM allowlist (E.164 or `uuid:<id>`). `open` requires `"*"`. Signal has no usernames; use phone/UUID ids.
- `channels.signal.groupPolicy`: `open | allowlist | disabled` (default: allowlist).
- `channels.signal.groupAllowFrom`: group sender allowlist.
- `channels.signal.groups`: per-group overrides keyed by Signal group id (or `"*"`). Supported fields: `requireMention`, `tools`, `toolsBySender`.
- `channels.signal.accounts.<id>.groups`: per-account version of `channels.signal.groups` for multi-account setups.
- `channels.signal.historyLimit`: max group messages to include as context (0 disables).
- `channels.signal.dmHistoryLimit`: DM history limit in user turns. Per-user overrides: `channels.signal.dms["<phone_or_uuid>"].historyLimit`.
- `channels.signal.textChunkLimit`: outbound chunk size (chars).
- `channels.signal.chunkMode`: `length` (default) or `newline` to split on blank lines (paragraph boundaries) before length chunking.
- `channels.signal.mediaMaxMb`: inbound/outbound media cap (MB).
- `channels.signal.callNotes`: see [Call notes](#call-notes-1-1-voice-calls). Uses message policy, not the deprecated `allowFrom` and `groups` inside call notes. Interactive voice is separately opt-in.

Related global options:

- `agents.list[].groupChat.mentionPatterns` (Signal does not support native mentions).
- `messages.groupChat.mentionPatterns` (global fallback).
- `messages.responsePrefix`.
