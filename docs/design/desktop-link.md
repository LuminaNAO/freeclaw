# Desktop link: the gateway side of FreeClaw Desktop (operator-owned)

Operator, 28 Nov 2026. Engineers never edit this file; a gap is BLOCKED with the exact question.

A freeclaw gateway can serve a FreeClaw Desktop app that a paired human runs on their own machine. The app shows
that human the agent's live work in the chats they share with the agent. This file is the gateway side only. The app
is a separate repository; its contract with the gateway is section 4.

## 1. Switch and listener (on by default, operator 17 Dec 2026)

- Config `gateway.desktopLink`: `{ enabled, bind, port, tls: { certFile, keyFile } }`. Every key is optional.
  - **On by default on every install.** `enabled: false` is the only way to turn it off; nothing else is needed to turn
    it on. An existing explicit config is used as it is.
  - `bind` unset: the gateway picks a private address at start: a WireGuard or Tailscale interface address first,
    else the first RFC 1918 / ULA address. With more than one tunnel interface, the lowest interface name wins (`wg0`
    before `wg1`, the host's primary tunnel is the first one set up), never the first one the OS lists. The log line
    names the interface picked, and `desktopLink.bind` overrides it. Never 0.0.0.0, never loopback-only, never a public address. No private
    address: no listener, and one log line and one doctor line say so (`gateway.desktopLink.bind` to set it).
  - `port` unset: the first free port in the house range **40850-40899** (operator, 18 Dec 2026: every node already
    lets 40700-40900 in from the WireGuard and LAN networks, so the link is reachable without a firewall change),
    chosen once and kept in `<state>/desktop/link.json` so it stays the same across restarts. A port kept from an
    earlier start outside the range is moved into it once. An explicit `port` is used as written; a `port` outside
    40700-40900 gets one doctor WARN that a firewall may block it.
  - `tls` unset: a self-signed key pair is created at first start in `<state>/desktop/` (key 0600) and reused. Its
    SHA-256 fingerprint is what the pairing message pins.
  - The listener is separate from the main gateway port, which stays where it is (loopback). TLS only.
  - The private-address rule is for the **picked** address only. An explicit `bind` is used as written; only 0.0.0.0
    (and `::`) is refused, as before. Tests may keep binding 127.0.0.1 explicitly.
- Its own WebSocket endpoint `/desktop`. Plain JSON messages. There is no other route on that listener.

### 1.1 Reachability is checked and named (operator, 18 Dec 2026)

Found live: a desktop could not reach an agent's link (the host firewall dropped the port) and reported "the pairing
block had expired" ten minutes later. A connection problem is never reported as a token problem.

- **Gateway:** at start, the listener logs the address and port it is on and whether the port is inside 40700-40900;
  `openclaw doctor` says the same and, outside the range, names the firewall rule to add.
- **Desktop app (FreeClaw Desktop, its own design):** pairing first tries the TCP connection; a refused or timed-out
  connection is reported at once as "Can't reach <agent> at <host>:<port> — a firewall or network is blocking it" with
  the kind (refused, timed out, no route), never as "expired". "Expired" is only used when the block's `exp` had passed
  before the first attempt. Retries go on in the background with the same honest line.

## 2. Pairing: one simple path, no model judgement (operator 17 Dec 2026, replaces the old 2 and 2.1)

The human only asks; nothing to paste, read or configure. The same function does the work for both ways of asking:

- **`/pair`** in a Signal DM: a gateway command, answered without the model. The bundled `device-pair` plugin also
  registers `/pair` (phone node setup codes): in a **Signal DM**, a bare `/pair` (no argument) is desktop pairing; every
  `/pair <argument>` and `/pair` on any other channel stay with `device-pair`, unchanged. No new command name.
- **"pair my desktop"** (plain words) in a Signal DM: the agent calls `desktop_pair` (no arguments). The tool runs the
  same function and returns one short line for the agent to pass on. The tool is offered in every Signal DM session
  while the link is on.

Who may pair: the DM sender whose profile in the agent's trust graph (`<workspace>/trustgraph.yaml`,
`profiles["uuid:<sender uuid>"].trust`, number or numeric string) is **3 or higher**. There is no separate allow
list: `allowFrom`, `ownerAllowFrom` and wildcards play no part. A sender without a uuid or a missing profile counts as
trust 0. The trust graph and the config are read **at the moment of the request**, never from a snapshot taken at
turn start, so an edit applies to the very next ask.

**Trust graph from install; the first contact is trusted (operator 17 Dec 2026).**

- Every install (and the first start of an upgraded gateway) creates `<workspace>/trustgraph.yaml` when it is missing:
  the schema header and `profiles: {}`. Nobody is put in it at install: no primary human, no operator entry.
- **First contact:** while the graph has no profile with trust 5 and no `anchor`, the first Signal DM sender whose
  message the channel accepts (its normal DM policy) is written in as `trust: 5`, `first_seen`, and the graph gets
  `anchor: { uuid, at }`. This happens once. After that nobody is added or raised automatically; trust changes are the
  agent's or a human's edits, as today.
- An existing graph is never rewritten. A graph that already has a trust-5 profile counts as anchored.
- A sender without a uuid never becomes the anchor (it waits for the first one with a uuid).

The function, in order, each refusal one plain line with its fix:

1. Not a Signal DM: "Pairing works in a direct chat with me."
2. Link off or no listener: "The desktop link is off on this gateway (<reason>)."
3. Trust below 3: "Pairing needs trust 3 or higher in my trust graph; you are at <n>."
4. The asking Signal device already has a paired, unrevoked desktop: "This desktop is already paired."
5. Otherwise: create a one-time token bound to the sender's Signal id (32 random bytes, valid 10 minutes, single use,
   only its hash stored) and send it straight to that DM through the Signal channel's outbound send (same account,
   same recipient), never through model text: an attachment `freeclaw-pair.json`, content type
   `application/vnd.freeclaw-pair+json`, holding exactly `{ v, agent, url, fp, token, exp[, forDevice] }`, with the
   body "FreeClaw Desktop pairing". `forDevice` is the asking Signal device when it is a linked device (id > 1).
   A send failure burns the token and answers "The pairing message could not be sent; try again in a minute."
   Success: `/pair` posts nothing else; the tool result is only "Pairing sent." (no token, no block) and the agent
   says in one short sentence that the desktop is pairing.

- `agent` is the agent's clean display name (any parenthesised note stripped).
- **Claim:** the app connects and sends `{ type: "pair", token, deviceKey: <ed25519 public key>, deviceName[,
signalDeviceId] }`. The gateway checks the token (hash, unused, not expired), binds `deviceKey` to the token's Signal
  id in `<state>/desktop/devices.json` (0600), marks the token used and replies `{ type: "paired", agent, signalId }`.
  After a claim the gateway posts nothing to the chat (the app shows its own line).
- **Later connections:** a signed challenge with the device key (`hello` -> `challenge` -> `prove`). Revoke with
  `openclaw desktop devices list|revoke` (CLI and gateway method). Devices paired before this change stay paired.

## 3. Scope (enforced here, never in the app)

- A device belongs to exactly one Signal id, the human's. It may see only sessions that human takes part in:
  - their DM session with the agent (`...:signal:direct:<their id>`);
  - Signal group sessions whose group roster (signal-cli `listGroups`, cached 5 minutes) includes their id.
- It never sees anyone else's DM, cron or isolated runs, sub-agents or swarms. Those are only shown if a session it
  may see is their parent, and that is not in v1: v1 excludes them.
- One agent per chat (multi-agent groups are not in scope).

## 4. Protocol (server to app)

After `hello`/`prove`, the app sends `{ type: "subscribe", sessions: [<session key>...] }` (or `"all-mine"`). The
gateway streams, per allowed session:

- `run`: `{ runId, sessionKey, phase: start|end|error, model, thinking }`;
- `assistant`: `{ runId, seq, text, delta }`, the streamed answer;
- `tool`: `{ runId, seq, phase, name, args, result, partialResult, durationMs, error }`. This is the COMPLETE raw
  tool stream (operator, 28 Nov). Results are not stripped. The gateway's existing log redaction of secrets applies
  before sending.
- `status`: `{ sessionKey, model, thinking, contextUsed, contextLimit, compactions, queueDepth }`, sent on every run
  start and end, and on change;
- `delivered`: `{ runId, sessionKey, channel: "signal", messageTimestamp }`. This is the Signal timestamp of the
  final reply the gateway delivered, so the app can link the streamed run to its Signal message;
- `canvas`: reserved for M4 (not built now).
  Source: the same agent events the WebSocket broadcaster already gets (`server-chat.ts`), plus the Signal outbound
  result for `delivered`. It is a subscriber; it never changes how runs work.

## 5. Tests

- On by default: with no `desktopLink` config the listener starts on a picked private address, a free port in
  40850-40899 kept across restarts (an old kept port outside the range moves in once), and a created key pair; `enabled: false` = no listener; no private address = no listener + log/doctor line.
- Picked bind is never 0.0.0.0, loopback or public; an explicit bind is used as written except 0.0.0.0/::. TLS is
  required. Bare `/pair` in a Signal DM pairs the desktop; `/pair approve` etc. still reach device-pair.
- Pairing, through `/pair` and through `desktop_pair` alike: DM only; trust 3 allowed, trust 2, no profile, no trust
  graph and no uuid refused with their one line; `allowFrom` content changes nothing; an edit to the trust graph or the
  config between two asks in the same session applies to the second ask; the token is single use, expires and only its
  hash is stored; the model-facing result never holds the token; `/pair` never runs the model.
- Trust graph: created empty on install and on first start when missing; an existing one untouched; the first accepted
  DM sender with a uuid becomes trust 5 + anchor, exactly once; a second sender gets nothing; a graph with a trust-5
  profile is not re-anchored; that first sender can then `/pair` straight away.
- Claim binds the device key. A wrong or used token is refused. The challenge works with the device key and a wrong
  key is refused.
- Scope:
  - a device of person A gets A's DM and A's groups only;
  - it never gets B's DM, crons or sub-agents;
  - a roster change (A removed from a group) stops that group within the cache window.
- Every stream type arrives, tool results are complete, and secrets are redacted.
- `delivered` matches the Signal send result.
- Revoke drops a live connection.

## 6. Agent canvas (operator, 29 Nov; FreeClaw Desktop M4)

- **New agent tool `desktop_canvas`:** `{ action: "show" | "clear", title?, path? | markdown? | table? }`.
  - `path`: a file in the agent's workspace or its media directory (resolved and confined there; a path outside is
    refused). The kind is taken from the mime type: image, pdf, text or markdown, csv as a table, anything else a
    file.
  - `markdown`: text up to 200 kB.
  - `table`: `{ columns: [..], rows: [[..]] }`, up to 5,000 rows.
  - Only sessions with at least one paired desktop subscribed get it. Otherwise the tool returns "no FreeClaw
    Desktop is connected for this chat" and does nothing.
  - Max file size 50 MB.
- **Event:** `canvas`: `{ sessionKey, op: show|clear, item: { id, kind, title, name, mime, size, sha256, text?,
table? } }`, sent to the subscribed devices of that session's human (the section 3 scope).
- **Blobs:** `GET /desktop/blob/<sha256>` on the same TLS listener, authorised by the device (signed challenge or the
  connection's session token). It serves only blobs announced to that device. Blobs are kept 24 h, then removed.
- **Back from the human:** `{ type: "upload", sessionKey, name, mime, size, data: <base64> }` (max 50 MB), only for
  a session in that device's scope. It is saved to the session's media inbox and attached to the next turn of that
  session as a normal inbound attachment, noted "from FreeClaw Desktop". Each upload is recorded in the session
  transcript.
- **Tests:**
  - the tool is refused without a connected desktop;
  - path confinement;
  - each kind maps right;
  - a blob is served only to its device and expires;
  - an upload outside scope is refused, an oversize one is refused;
  - an upload arrives on the next turn;
  - another person's device never gets the event.

## 7. Agent desk on the desktop (operator, 29 Nov; FreeClaw Desktop M4b)

- **New agent tool `desktop_desk`:** `{ action: "show" | "close", url?, reason? }`. The agent calls it after
  `agentdesk open` with the printed web viewer link, and after `agentdesk close`.
  - The URL must be http(s) on this gateway host's desktop-link bind address (or an address in
    `gateway.desktopLink.deskHosts`), with a port in the agentdesk web range. Anything else is refused.
  - Only for sessions with a subscribed paired desktop, as `desktop_canvas`.
- **Event:** `desk`: `{ sessionKey, op: open|close, url, reason, at }`, sent to the subscribed devices in scope
  (section 3).
- **Tests:** refused without a desktop; URL host and port rules; open and close events reach only in-scope devices.

## 7.1 HTTPS desks: the certificate fingerprint travels with the desk link (operator, 8 Dec 2026)

agentdesk now serves its web viewer over https only, with a self-signed certificate per user; `agentdesk open --json`
and `status --json` print its SHA-256 as `certSha256`. FreeClaw Desktop accepts an https desk link only when the
`desk` message carries that fingerprint (it pins it, no CA). Today the gateway's `desk` message has no such field, so
every https desk would be refused by the app.

- `desktop_desk` `show` takes an optional `certSha256` (hex, colons allowed). When absent and the URL is https, the
  tool reads it itself from `agentdesk status --json` (the desk whose `web` equals the URL), so the model does not have
  to copy it. An https URL with no fingerprint found is refused with a plain reason.
- The `desk` message gains `certSha256: string | null` (lowercase hex, no colons). http links keep sending null.
- The tool description and the agentdesk skill text say the link is now https.
- Tests: https show with explicit fingerprint; https show where the tool finds it via a fake `agentdesk status`;
  https with none refused; http unchanged; the message field is normalised.

## 8. Commands from the desktop: compact and status (operator, 8 Dec 2026)

FreeClaw Desktop shows Compact and Status buttons in the header of any chat with a paired agent.

- New client message `{ type: "command", id, sessionKey, command: "compact" | "status" }`, accepted only for a session
  in the device's scope (section 3). Answer `{ type: "command-result", id, sessionKey, ok, text, status? }`.
- `compact`: runs the same code path as the `/compact` chat command for that session (the model summarises; the
  session continues), as if the paired human sent it, without posting anything to the Signal chat. Refused while a
  run of that session is in progress ("busy, try again when it finishes"). The result text is the same short line
  `/compact` replies with.
- `status`: returns the same data as `/status` for that session (model and alias, context used / limit, session key,
  last run, run in progress, collaboration state) as `status` (structured) and `text` (one plain block).
- Audit: one log line per command (device, session, command, ok).
- Tests: in-scope compact and status; out-of-scope refused; compact during a run refused; nothing posted to Signal.

## 9. Link previews on agent replies (operator, 8 Dec 2026)

Signal link previews are built by the sender; agent replies with links arrive with no card today.

- When a Signal reply contains an http(s) URL, the Signal channel fetches the page head itself (title, description,
  og:image; 5 s, 2 MB, no cookies, no private/loopback/WireGuard targets, http(s) only), and sends the message with
  signal-cli's `--preview-url`, `--preview-title`, `--preview-description`, `--preview-image` (image downloaded to a
  temp file, removed after send). First URL only. Any failure sends the message without a preview, never blocks it.
- Config `channels.signal.linkPreviews` (default true).
- Tests: preview fields passed for a public URL (fake fetch); private address refused; fetch timeout sends without a
  preview; off switch.

## 10. Every chat in scope is announced at subscribe (operator, 8 Dec 2026)

FreeClaw Desktop should light up all of a human's chats with an agent as soon as they pair, not only chats where the
agent has run since. Today `subscribed.sessions` lists only sessions that already exist on the gateway.

- `subscribed` gains `scope: [{ sessionKey, kind: "dm" | "group", groupId?: string, status?: <status message body> }]`:
  the human's DM session key with this agent, and one entry per Signal group whose roster (the section 3 roster check,
  `listGroups`, 5 min cache) contains both the human and the agent's own Signal account. The session key for a group
  is the key the gateway would use for that group (`agent:<agentId>:signal:group:<group id, normalised>`), whether or
  not the session exists yet. `status` is included when the session exists (same body as the `status` event).
- `sessions` (existing field) stays as it is for compatibility.
- A device's live scope follows roster changes: when a group enters or leaves scope, the gateway sends a fresh
  `subscribed` with the new `scope` (at most once a minute).
- Tests: DM + two shared groups (one with no session) listed with correct keys and kinds; a group without the agent
  excluded; a group without the human excluded; status present only for existing sessions; roster change resends.

## 11. Round 7: second desktop, live updates, models from the desktop (operator, 9 Dec 2026)

Found in the 9 Dec live test with two desktops on one Signal account.

1. **Pairing per Signal device.** Every FreeClaw Desktop on an account is a linked Signal device, so every pair block
   reaches all of them; the one-time token goes to whichever claims first and the other fails. And the agent answered
   "already paired" because the account had a device, not the asking desktop.
   - The `pair` client message may carry `signalDeviceId` (the app's own Signal linked-device id); it is stored on the
     device record.
   - `desktop_pair` looks at the Signal device that sent the request (the inbound message's source device). If a
     desktop paired from that Signal device is stored and not revoked: result "already paired" (that device only).
     Otherwise it issues a block with `forDevice: <that Signal device id>`. When the request came from the primary
     phone (device 1) or the device is unknown: a block without `forDevice`, as today. "Already paired" never rests on
     the account alone. The tool result says which case applied, so the reply is right.
2. **Agent name.** The pair block, `ready` and `subscribed` carry the identity name only. An IDENTITY file with
   several fields on one line (`Name: Flux ⚡ · **Creature:** ...`) must yield `Flux ⚡`: the identity parser stops a
   value at the next `**Field:**` marker or `·` separator. Test with that line.
3. **Per-device log lines** (never tokens): connect (device id prefix, remote address), auth ok / refused + reason,
   subscribe (sessions, scope count), each scope resend (count, why), disconnect (reason). Two desktops behind one NAT
   address must be told apart in the log.
4. **Status after compaction.** Any compaction (chat `/compact`, desktop command, automatic) pushes a fresh `status`
   for that session to subscribed devices within seconds, with the new context figures. Today the bar kept the old
   value. Check the status change detection includes context used.
5. **Models from the desktop.** New `command` values, same scope and authorisation as `compact`:
   `models` -> `{ current, choices: [{ key, alias?, name? }] }` (the models that session may use);
   `set-model` with `model` -> same path as `/model <model>` for that session, answer carries the new `status`.
   `/model` with no argument (chat or desktop) starts its reply with the session's current model.
6. **Model catalog follows hot reload.** The model catalog is cached for the process lifetime, so a model added by a
   config hot reload is "not allowed" and a session override on it is reset at its next turn until a gateway restart.
   A reload that changes `models.providers` or `agents.defaults.models` drops that cache. Test: add a provider by
   reload; a session override on it survives a turn; `session_status` accepts it.
7. **Canvas "not connected".** A group lit up from the section 10 scope showed the link as connected, but
   `desktop_canvas` said FreeClaw Desktop is not connected to this chat. Find the cause (scope vs existing sessions,
   group key case, or other) and make canvas work for every chat in a connected device's scope. Test it.
8. Tests for each item; existing desktop-link, signal and command suites stay green.

## 12. Event-driven delivery: granular, diff-based, rate-capped (operator, 10 Dec 2026)

Measured load: status poll `STATUS_POLL_MS = 2000` re-reads every session a device has seen. Each read is
`readDesktopSessionStatus` -> `loadSessionEntry` -> `loadSessionStore`, whose 45 s cache is invalidated on every
session write (mtime/size change), so a miss re-reads and `structuredClone`s the whole store (39.5 MB, 817 sessions).
Gateway RSS went from ~0.6 GB after restart to ~10 GB in a day; it was killed after a shutdown timeout. Fix by making
delivery event-driven and bounded, not by tuning the interval.

1. **No polling for state the gateway owns.** Delete the status poll. Push `status` when the thing it reports actually
   changes: turn start/end, compaction, model or thinking switch, queue depth change, collaboration change, context
   usage change. Keep `status` shape unchanged so the app needs no migration.
2. **Watch the store for foreign writes.** Cron, subagents and other processes write sessions without firing events.
   Add one in-gateway watcher on the session store path (`fs.watch` plus mtime/size check, debounced ~1 s) that pushes
   only the changed sessions' status. One watcher per gateway, not per device, and never a full-store read when the
   per-session file (`sessions/<id>.jsonl`) changed only.
3. **Per-session reads only.** `readDesktopSessionStatus` must not load the whole store. Read the one entry it needs
   (per-session file plus the index entry when present), and never `structuredClone` the store on a status path.
   Acceptance: 44 subscribed sessions, 100 status sends, zero full-store reads (instrument with a counter).
4. **Diff, don't resend.** `status` and `subscribed` carry only changed fields (a sparse delta against the last sent
   value per device), with a monotonically increasing `rev`. A full value is sent on a device's first subscribe, on
   reconnect, and on any detected gap. Streaming tokens stay a direct stream with no diffing and no cap.
5. **Rate caps.** Model switches, bars and usage are coalesced per session: at most one status per session per
   `STATUS_MIN_MS` (default 1000 ms, config `gateway.desktopLink.statusMinMs`), newest value wins, never queued as a
   backlog. Streaming/text frames are exempt. A device that keeps reconnecting must not produce a burst: on connect
   the gateway sends one full snapshot, never a replay.
6. **Backpressure and leaks.** If a device's socket send buffer is above the high-water mark, drop coalesced status
   updates (they are recoverable) and never drop text, streaming or command results. Fix the cleanup race found in the
   audit: 271 connections logged auth after disconnect and left orphan subscriber/token state. A connection's state
   must be released on close in every path (close, error, auth failure, replace).
7. **Bounds on the store itself.** Cap the session index growth (archive sessions older than N days by the existing
   archive path) and delete the 37 stale `sessions.json.<uuid>.tmp` files (212 MB) as a cleanup action in the
   build, not manually.
8. Tests: no-poll invariant (no timer-driven status send remains); a foreign store write pushes exactly one status;
   a model switch storm (8 sessions x 20 switches in 2 s) produces at most one status per session per second; a
   reconnect produces one full snapshot; buffer high-water drops only coalesced status; close/error/auth-failure all
   release state; existing desktop-link suites stay green.

## 13. Client-side log, pulled by the agent (operator, 10 Dec 2026)

The desktop is a native app on a machine we do not watch. When it misbehaves — a launch that takes almost a minute,
a chat stuck on "reconnecting", a send that never arrives — the gateway sees only its own side. The app must keep a
full local log and hand it to the agent on request, over the link it already has.

1. **Telemetry, not a privacy boundary (dev).** While we are in development, everything the app does and sees is
   data the agent already has. Log at full fidelity: message bodies, ids, every frame in and out with its payload,
   timings, errors with stacks, UI actions, reconnects with reasons, startup phases. The single exception is
   credential material — pairing tokens, device keys, any secret — which is never written.
2. **Pull, not push, and no human step.** New link command, agent to app: `logs.fetch` with optional `since`,
   `until`, `tail` (last N lines), `session` and `level`. The app replies with the content, or a chunked stream for a
   large window, plus path, size, line count and the app version. The agent pulls it whenever it wants; the operator
   does not press anything.
3. **The user keeps a manual path too.** A settings switch plus "export log to folder", so a log can be handed over
   when the link itself is the thing that is broken (and so the very first diagnosis after a failed pair works).
4. **The file.** One log per app install, rotated by size with a small number of kept files (bounded total, newest
   kept), written incrementally and flushed per line group so a hang, crash or kill still leaves the last lines.
   Structured lines (JSON per line) with a monotonic timestamp and a level, so a window can be filtered without
   parsing prose.
5. **Startup is the first question it must answer.** Record each phase with its duration — process start, window
   created, WebView initialised, link connect, TLS/auth, first subscribe, first paint, first transcript load — and
   emit one `STARTUP SUMMARY` line with the totals. A slow launch is then explained by the file rather than guessed.
6. **Link traffic.** Log every frame with direction, type, size and `rev`; never log a streaming token individually —
   count them per second per chat. A reconnect records its reason (close code, transport error, TLS failure,
   rev gap) and what triggered it.
7. **Production posture, one flag.** Before release the same command runs against an opt-in per-device setting and a
   redacting mode: message bodies, contact names and attachment contents omitted, ids hashed. Dev and production
   differ only by that flag; no fork, so the thing we debug is the thing we ship.
8. **Tests.** `logs.fetch` by window, by tail and by level; a rotated file set is read whole and in order; a chunked
   reply reassembles byte-identical; redacting mode omits bodies and names but keeps structure and timings; startup
   summary arithmetic; a simulated crash mid-write leaves a parsable prefix; the manual export writes the same bytes
   the pull returns.

## 14. Silent tokens never reach the desktop (operator, 11 Dec 2026)

Found on the live desktop: control tokens appear as chat text (`NO_REPLY`, `ANNOUNCE_SKIP`, `REPLY_SKIP`,
`HEARTBEAT_OK`). Signal never delivers them, but the desktop link streams the raw assistant text (hub `assistant`
frames, §3) and any transcript or history it serves, so the desktop shows them.

1. A run whose final text is a silent token (exact match, the same rule as `isSilentReplyText`, for every token above)
   shows nothing on the desktop: no bubble, no streamed text left behind. Streamed deltas that turn out to be a silent
   token are retracted when the run ends (the app gets an explicit "drop this streamed text" for that run).
2. A substantive reply that carries a silent token at either edge has the token stripped, the same as the Signal path
   (leading/trailing strip rules already used for outbound text).
3. Every place the link sends assistant text obeys this: live stream, run end, transcript/history replies, reconnect
   snapshot.
4. Tests: each token as the whole reply (nothing shown), token at the start and at the end of a real reply (stripped),
   a streamed reply that ends as NO_REPLY (retracted), history containing earlier silent replies (filtered).
