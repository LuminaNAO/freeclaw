# Signal call notes: an agent answers a 1:1 voice call, records it, and posts the transcript

Operator-owned design (30 Nov / 1 Dec 2026). Builders never edit this file; a gap is reported as BLOCKED with the
exact question. This is milestone 1 of agent calling. Later milestones (not now): group calls as a note-taker, and
interactive calls where the agent listens and speaks.

## 1. Milestone 1 (operator, 1 Dec 11:26)

A person calls the agent's Signal account directly (a 1:1 voice call). The agent picks up. It never speaks and never
sends audio. When the person hangs up, the agent transcribes what was said and posts the transcript back into the
same 1:1 chat, then hands it to that chat's agent session as a normal inbound turn.

## 2. Building blocks (verified 30 Nov)

- signal-cli 0.14.9 and 0.14.10 ship the call engine: JSON-RPC `subscribeCallEvents`, `acceptCall`, `rejectCall`,
  `hangupCall`, `listCalls`, and `callEvent` notifications (RINGING_INCOMING, CONNECTING, CONNECTED, ENDED). Without
  `subscribeCallEvents` on the connection, incoming calls are ignored. Protocol: signal-cli `docs/CALL_TUNNEL.md`.
- signal-cli spawns one `signal-call-tunnel` per call and finds it by `SIGNAL_CALL_TUNNEL_BIN`, then
  `<install>/bin/signal-call-tunnel`, then `PATH`. A tunnel built on RingRTC v2.76.0 (has the CVE-2026-113380
  hang-up fix) already exists from the desktop work: `<desktop build>/target/tunnel/signal-call-tunnel`
  (source `<desktop inputs>/signal-call-tunnel`, branch fd/ringrtc-2.76). Never build or use
  a tunnel on RingRTC older than 2.72.0.
- On Linux the tunnel makes a virtual audio pair per call through PulseAudio (PipeWire's Pulse server). It returns the
  device names in its events (`inputDeviceName`, `outputDeviceName`). The remote person's voice comes out of the
  tunnel's output device; recording its `.monitor` source gives the call audio. Format: 48 kHz, mono, s16le.
- Speech to text: freeclaw's own `transcribeAudioFile` (src/media-understanding/transcribe-audio.ts) with the
  agent's `tools.media.audio` config. On this host that is local whisper.cpp large-v3-turbo (`fe-stt`).

## 3. Design

```
signal-cli daemon (gateway-owned or standalone socket)
  -> the Signal channel's socket connection calls subscribeCallEvents once at start (only when callNotes is on)
  -> callEvent RINGING_INCOMING from a 1:1 peer
       peer allowed?  (may the caller message the agent: dmPolicy/allowFrom and the numeric graph; §6.9)
       busy?          one call at a time; a second call is rejected as busy
       -> acceptCall
  -> callEvent CONNECTED: start recording the tunnel's output device monitor to a WAV file in the agent's state dir
     (`<stateDir>/call-notes/<callId>/call.wav`, dir 0700, file 0600). The agent's input device stays silent: nothing
     is ever written to it.
  -> callEvent ENDED (remote hang-up, timeout, or the agent hits maxMinutes and calls hangupCall):
       stop the recorder, transcribe the WAV, then
       post to the same 1:1 chat:   "Call transcript (<date> <time>, <m:ss>):\n<text>"   (long text split by the
                                     channel's normal chunking; an empty transcript posts "Call transcript: no speech
                                     detected (<m:ss>)")
       hand the same text to that chat's agent session as an inbound turn
       ("[Signal voice call, <m:ss>] <transcript>"), through the same path an inbound text message takes, so the
       agent replies as usual
       delete the WAV after a successful transcript (keepAudio false)
```

- **Where:** freeclaw's Signal channel (src/signal), behind config. No change to other channels.
- **Config:** `channels.signal.callNotes`: `{ enabled: false (default), maxMinutes: 60, keepAudio: false,
tunnelBin: <absolute path> (required when enabled) }`. There is no call allow list (§6.9). With a
  gateway-owned daemon the gateway starts signal-cli with `SIGNAL_CALL_TUNNEL_BIN=<tunnelBin>`. With an external
  daemon (`socketPath` set and not owned), the operator sets that variable on the daemon; the gateway logs which
  case applies.
- **Recording:** `parec` (or `pw-record`) from the PulseAudio/PipeWire tools already on the host, started as a child
  process with fixed argv; no new audio library. The recorder runs as the gateway's user.
- **Never speaks:** the agent never writes to the tunnel's input device and never starts a call (`startCall` is not
  used in this milestone).
- **Failures:** if accept, record or transcribe fails, the agent posts one short line to the same chat
  ("Call notes failed: <reason>") and logs the reason. There is no retry or fallback path. The WAV is kept on a
  transcription failure so the operator can debug, and deleted on success.
- **Hang-up is absolute:** after ENDED, or after maxMinutes, the recorder is stopped and any tunnel left is ended with
  `hangupCall`. If the call is still listed 5 s later, the gateway logs it as stuck.
- **Privacy:** audio and transcript never leave the box except as the post into the same chat. No cloud speech-to-text
  unless `tools.media.audio` is configured that way (on this host it is local).

## 4. Tests (no real account, no network)

- A fake signal-cli JSON-RPC server (socket) that emits the call event sequence and records the RPCs it receives,
  plus a fake recorder command and a fake transcriber, covering:
  - allowed peer: subscribe at start, accept on RINGING_INCOMING, record on CONNECTED, transcribe and post on ENDED,
    session turn injected with the transcript, WAV deleted;
  - a caller the dmPolicy refuses: never accepted (rejectCall), nothing recorded;
  - callNotes disabled: no subscribeCallEvents at all;
  - a second call while busy: rejected as busy;
  - maxMinutes reached: hangupCall sent, transcript still posted;
  - empty transcript: the "no speech detected" line;
  - transcription failure: the failure line, WAV kept;
  - the agent never calls startCall and never writes to the input device;
  - config validation: enabled without tunnelBin is refused at load.
- One real-audio test: synthesize a short spoken sentence (local TTS on the host, or a fixed WAV fixture), play it into
  a PulseAudio null sink, record it with the real recorder command, transcribe it with the host's local STT, and check
  the key words come back.

## 5. Live test (operator only, after DONE; never run by the swarm)

testclaw is the agent (gateway-owned daemon, tunnelBin set, callNotes on, the operator allowed by dmPolicy). The
operator calls testclaw from a phone, speaks, hangs up, and expects the transcript in the 1:1 chat within about a
minute, then the agent's reply.

## 6. Milestone 2: group calls, with a call core that does not depend on Signal (operator, 1 Dec 14:53)

Milestone 1 passed live on 1 Dec (two 1:1 calls answered, recorded, transcribed and posted). Milestone 2: the agent joins
a Signal **group** call in an enabled group as a silent note-taker, then cleans up the raw transcript in the group session
and posts the cleaned file. Later milestones (not now): the agent speaks (interactive calls), and other calling systems.

### 6.1 Shape: one core, many call sources

Split the milestone 1 code into:

- **Call notes core** (no Signal imports): the allow decision (it asks the channel's policy, §6.9),
  one-call-at-a-time, max length, recording from an audio device, transcription through `transcribeAudioFile`, the
  post text, the session turn, audio retention, failure lines.
  It talks to a `CallSource` interface: events `offered {callId, peer|group}`, `connected {callId, outputDevice}`,
  `participants {callId, list}`, `ended {callId, reason}`; actions `accept`, `decline`, `hangup`. A source never touches
  recording or transcription; the core never touches Signal.
- **Sources:** `signal-direct` (milestone 1's behaviour, unchanged), and `signal-group` (new). A future calling system
  is a new source only.
  Milestone 1's tests must still pass unchanged in behaviour (move them, do not weaken them).

### 6.2 How a Signal group call is joined (facts to build on)

- signal-cli already delivers a group-call start as a data message with `groupCallUpdate {eraId}` in a group (the
  envelope's `groupInfo.groupId` tells which group). That is the trigger. Group calls do not ring a linked device the way
  1:1 calls do; the agent joins on the update.
- Group calls go through Signal's SFU, not 1:1 WebRTC. RingRTC (the v2.76.0 already pinned at
  `<desktop inputs>/signal-call-tunnel`, branch fd/ringrtc-2.76) has the client:
  `CallManager::create_group_call_client(CreateGroupCallParams { group_id, sfu_url, hkdf_extra_info, ... })`, then
  `connect` / `join`; its Observer asks for `request_membership_proof` and `request_group_members`; the SFU auth header
  comes from the membership proof (`sfu::auth_header_from_membership_proof`). `src/bin/group_call.rs` in RingRTC is a
  working reference of a headless group-call client.
- The membership proof is the group's **external credential** token. signal-service-java (inside signal-cli) has
  `GroupsV2Api.getExternalGroupCredential(...)`; signal-cli does not expose it yet. Group members for RingRTC are
  `{ user_id (ACI), member_id (the member's UuidCiphertext under the group's secret params) }`, which signal-cli can
  compute from its stored group.
- `sfu_url` and `hkdf_extra_info` for group calls: use the values Signal's own clients use. The builder may read Signal
  Desktop's or Signal Android's public source (read-only clone at a release tag) to confirm them; record the tag and the
  values in the docs.

### 6.3 What to build

1. **signal-cli** (local fork, `<desktop inputs>/signal-cli-src`, tag v0.14.10, new branch
   `fc/group-call-auth`, commit locally): one JSON-RPC method `getGroupCallAuth {groupId}` returning
   `{ membershipProof (base64), members: [{ aci, memberId (base64) }], groupId (base64 of the group identifier RingRTC
expects) }`. Nothing else changes in signal-cli. Build with its own gradle wrapper (network allowed for the build's
   dependencies only).
2. **Group-call tunnel** (in the signal-call-tunnel repo, branch fd/ringrtc-2.76 -> new branch `fc/group-call`, a second
   binary `signal-group-call-tunnel`): JSON lines on stdin/stdout like the 1:1 tunnel. Input: `{groupId, sfuUrl,
hkdfExtraInfo, membershipProof, members}`. It joins receive-only (outgoing audio muted and silent, no video ever),
   creates the same kind of virtual output device as the 1:1 tunnel (mixed remote audio, 48 kHz mono s16le) and reports
   `ready {outputDeviceName}`, `joined`, `participants [{aci, demuxId}]` on every change, `speaking {aci, start|stop}`
   from RingRTC audio levels, and `ended {reason}`. It leaves when no other participant has been in the call for 3 s,
   on `leave` from stdin, or on stdin close. RingRTC stays at v2.76.0 (>= 2.72.0 required).
3. **freeclaw** (this branch): the core split (6.1); the `signal-group` source: on `groupCallUpdate` in any group the
   agent is in whose starter the group policy allows (§6.9), call `getGroupCallAuth`, spawn the group-call tunnel
   (`callNotes.groupTunnelBin`, absolute path), feed events to the core. On end, the core hands the raw transcript
   to the group session as one internal turn (§6.11). Only the agent posts the cleaned transcript.
   Speaker labels: if `speaking` events exist, the transcript is split into turns by the speaking timeline and each
   turn starts with the member's profile name; otherwise one block plus the list of who was in the call.
   One call at a time across both sources; `maxMinutes` applies to group calls too.

### 6.4 Tests (no network, no real account)

- Core: every milestone 1 behaviour, now through a fake `CallSource`.
- signal-group source: a fake signal-cli socket emitting `groupCallUpdate` for an enabled and a not-enabled group,
  answering `getGroupCallAuth`; a fake group-call tunnel emitting ready/joined/participants/speaking/ended; checks: joins
  where the group policy allows (§6.9), never joins when callNotes is off, no gateway transcript post, one raw turn goes
  to the group's session, speaker turns built from the speaking timeline, leaves on `ended`, maxMinutes sends `leave`.
- signal-cli: a unit test for `getGroupCallAuth`'s member list encoding (fixture group, no server).
- group-call tunnel: Rust unit tests for the stdin/stdout protocol and the leave timer (no SFU).

### 6.5 Live (operator only, after DONE)

testclaw runs the forked signal-cli and both tunnels and is a member of the test group "Call notes test". The
operator starts a group call there with another member; testclaw joins silently; after the call the transcript appears
in the group.

### 6.6 Media keys and confirmed parameters (operator, 1 Dec 15:50, answers the build lane's BLOCKED)

- **Media keys: option A.** signal-cli adds one read-only field to the JSON envelope's `callMessage`:
  `opaqueMessage { opaque: base64, urgency }` (the envelope already has the sender's ACI and device id). This is the
  second read-only signal-cli change besides `getGroupCallAuth`. freeclaw's
  signal-group source forwards each opaque call message, from a sender who is a member of the group whose call is
  running, to the tunnel's stdin as `{type:"callMessage", senderAci, senderDeviceId, opaque, ageMs}`. The tunnel
  checks the sender against `members` and calls `CallManager::received_call_message`. Except for departure notices (§6.11), the tunnel drops its own
  outgoing signaling, its own media key included (it never sends audio, so nobody needs it). Opaque messages that
  arrive while no group call is running are ignored and never logged in full.
- **Confirmed parameters** (from langis, an AGPL Rust Signal client that joins group calls through RingRTC and
  follows Signal Desktop; read as reference only, no code copied): `sfuUrl = "https://sfu.voip.signal.org"`,
  `hkdfExtraInfo` empty, audio levels every 200 ms. The membership proof is the group external credential from
  `GET /v1/groups/token` on the storage service (Desktop's `getGroupExternalCredential`; signal-service-java's
  `GroupsV2Api.getExternalGroupCredential`); its token string's bytes are the proof. The RingRTC group id is the group
  identifier derived from the master key. Members are `{ user_id: the ACI's 16 bytes, member_id: the serialized
`encrypt_service_id(aci)` under the group's secret params }`.
- Tests add: an opaque call message from a group member reaches the fake tunnel's stdin with sender and device; one
  from a non-member or while no call is running does not; the JSON envelope field is present for opaque call messages
  and absent otherwise (signal-cli unit test).
- **No outgoing media key needed (checked after the 14 Dec live call).** A receive-only participant still gets every
  member's key: RingRTC sends its media key to each newly added device as soon as the SFU lists it, with no reply or
  key from the new device needed (`group_call.rs`: `advance_media_send_key_and_send_to_users_with_added_devices` on
  every device update, `add_media_receive_key_or_store_for_later` on receipt). The only effect of the tunnel dropping
  its own key is that others cannot decrypt the tunnel's media, and the tunnel sends none. RingRTC's first encrypted
  RTP data (heartbeats) from a member can arrive before that member's key does, so a few "decryption failed" lines
  in the first seconds are expected and stop once the key lands. The tunnel keeps dropping all of its own signaling;
  signal-cli stays receive-only.
- **Decision log (every group call explains itself; counts and tags only, never payloads, keys, ids or names):**
  - Event handler: an opaque call message that does not reach the hook logs `opaque call message dropped: <reason>`
    (not a receive event, malformed event, no envelope, no sender, sync message, numeric graph with its reason, sender
    has no uuid, no payload). Our own linked devices' messages, and any while call notes are off, log nothing.
  - Group source, per call: received, forwarded, and rejected by reason (not a member, bad device, bad payload,
    tunnel input closed); one line at each member's first forwarded message; the totals at the end; messages that
    came with no call running are counted and logged once.
  - Tunnel (stdout `mediaKey`, `audio`, `stats`, also on stderr): per remote device, when RingRTC first holds its
    key and when its audio is first decrypted (a level above zero), with the time since joining; a `stats`
    checkpoint 15 s after joining and at the end with the call message counts, devices seen, with key, with audio,
    and the demux ids in the call still without a key or without audio. The gateway logs the checkpoint as an error
    when a device in the call has no key.

### 6.7 Interactive Signal calls and continuous notes

One core serves direct and group calls. The opt-in listener starts silent. Keep the private recorder alive from connection until hangup, independently of model, speech worker, interruptions or mode. Tee the live timestamped transcript to the notes timeline and the conversational path. Keep the full recording as the reconciliation source under existing retention policy; fill missing spans, including the final utterance, without duplicates. Preserve notes-only calls and long direct pause-aligned transcription. If a span cannot be recovered, label the gap rather than silently reporting completeness.

Use one policy and voice operations core for thin direct and group adapters. Resolve the authenticated sender against the current trust graph before Signal dispatch, including commands, pairing and calls. Absent equals zero: ignore silently before any request processing and notify only the configured primary operator privately of the contact attempt, without message content. Never pick up calls initiated by levels zero or one. Keep existing higher requirements, including pairing level three; use the same authoritative identity and refresh on change. Do not grant trust automatically.

“Interactive mode on” starts one disposable session. Acknowledge preparation immediately. During preparation only, seed that session once with two concise summaries in order: the originating session’s visible context, then the conversation from call start through catch-up. Summarize as data without tools or actions. Preserve exact account, peer or case-sensitive group and session reset isolation. Do not read private logs, hidden prompts, unsent replies or tool traces. Handle missing context honestly. Use a sequence boundary so new speech during loading is neither lost nor duplicated. Say “I’m listening” once after preparation. From then on the only new conversational input is the current speaker’s new speech. No appended history, summaries, empty history fields or repeated context retrieval. Reuse normal session state; model transport context is distinct from new turn input. Never repeat startup on an answer.

Wait for completed thoughts; fragments and brief pauses are not invitations to interrupt. Respect requests for quiet. Speak concise natural language, not formatting, arrows or written reports. Recognize “interactive mode on” and “interactive mode off” as whole words anywhere in authorized live speech before model dispatch, excluding quotations, help and historical discussion. Stop intake on off or hangup and allow only a bounded current step to settle. Off keeps notes running; reactivation starts fresh. Use ordinary authenticated speaker and chat tool permissions for explicitly requested sends to the originating chat only (a DM on a direct call, the exact group on a group call), without automatic chat echoes. Confirm only verified sends. On hangup deliver the transcript and process outstanding attributable authorised requests once in the originating chat. Reconcile completed, failed and uncertain actions without replay, and never treat invented or uncertain speech as authority.

Use the routed agent default or explicit interactive model for both summaries and disposable conversations. Leave ordinary chat, routing and swarm roles unchanged. Reuse its conversation across turns, not a new session per utterance. No address classifier for either call type. Active authorised speech goes directly to the agent. Keep existing identity, echo, overlap and mixed-track safeguards. In a stable single-remote group require matching decrypted audio, a matching speaking span and unchanged device membership through settlement for onset tolerance. Never guess unknown speakers. Recompute ordinary Signal tool permissions for the actual speaker and originating chat on every turn; no inherited owner authority, broader group exposure, bypass of approval, duplicate chat response or automatic tool retry. A failed turn does not shut down the listener.

Combine streamed text into natural sentences or complete clauses, not arbitrary token fragments. Prepare the next clause while the current one plays and preserve order. Bound lookahead, stop on interruption or permission loss, and discard unplayed output. Record the timing of any playback gaps without logging text.

Keep local Pipecat/Silero and warm call-local offline Kokoro, private stdio, bounded queues, private direct input and interactive group kit §3.4 only. No physical microphone. Only a verified live “stop speaking” cuts ordinary playback without cancelling work. “Just listen” silences replies until “stop listening”. Tee outbound playback to the timeline with agent label and timestamps, including both announcements. Count played audio only, not queued text; mark interruptions and transcribe the emitted prefix when cut short. Do not feed playback back as human input. On hangup drain pending notes and send one chronological transcript to the original chat whether activated or not. Keep timestamped diagnostics separate from content.

Verify direct and group scope isolation, context order, tool access and denial, interruption, late results, off/reactivation, notes-only and full transcript including agent speech. Exercise real local audio and operator Signal loop before release.

### 6.8 The Signal call kit: one private repo, one signed bundle, pinned by FreeClaw (operator, 17 Dec 2026)

Calls need two things stock signal-cli does not ship: the fork's group-call additions (`getGroupCallAuth` and the
opaque call message pass-through of §6.6) and the call audio engines (`signal-call-tunnel` for 1:1,
`signal-group-call-tunnel` for groups, both on RingRTC). Today they live in two private repos and every machine builds
them from source. This section turns them into one product that FreeClaw installs like any other pinned dependency.

1. **One repo, `signal-call-kit`** (private on our git server first; may become public later, unchanged):
   `signal-cli/` (upstream signal-cli plus our commits, kept as a small, rebased patch series on an upstream tag),
   `call-tunnel/` (the 1:1 and group tunnels; RingRTC as an upstream submodule pinned to v2.76.0 or newer), and one
   `build.sh` that builds both reproducibly. Both existing histories are imported, nothing is rewritten.
2. **One bundle per release**, `signal-call-kit-<version>-linux-<arch>.tar.gz`, version `<upstream signal-cli>-fc<N>`
   (e.g. `0.14.10-fc1`): `bin/signal-cli`, `lib/*.jar`, `bin/signal-call-tunnel`, `bin/signal-group-call-tunnel`,
   `BUILD-INFO` (upstream tag, kit commit, RingRTC tag, WebRTC artifact sha256) and `SHA256SUMS`. Lumina signs the
   release tag and the bundle the same way as FreeClaw releases. Java 25+ comes from the system, not the bundle.
3. **FreeClaw pins one kit version** (version, URL, sha256) and installs it: download, verify the sha256 (and the
   signature once public), unpack read-only into `${XDG_DATA_HOME:-~/.local/share}/freeclaw/signal-call-kit/<version>`,
   or on a multi-user host once into `/opt/freeclaw/signal-call-kit/<version>` (root-owned, read-only, shared by every
   agent user). The config points `channels.signal.cliPath`, `callNotes.tunnelBin` and `callNotes.groupTunnelBin` at
   that tree. Nothing is built on the agent's machine. Building from source stays possible for contributors
   (`build.sh`), never the default. While the repo is private, the bundle URL is our artifact store (fccc registry for
   provisioned agents); when public, the repo's release assets.
4. **Default on.** When Signal is set up and the kit is installed, call notes are on; an explicit
   `callNotes.enabled: false` is never touched. A stock signal-cli keeps working for messages with calls off, and the
   doctor says why and how to install the kit. Updating the kit is a new pin and a new tree; the old tree is removed
   after the gateway runs on the new one.
5. **Isolation is per Linux user.** Each agent runs as its own user with its own signal-cli daemon (socket in that
   user's runtime dir, mode 0700) and its own audio server (PipeWire, user service, lingering). signal-cli starts one
   tunnel per call as its child and talks to it over the child's stdin/stdout: no socket, no port. The tunnel's audio
   devices exist only in that user's audio server, and the recording is a 0600 file of that user. The tunnel binary
   itself is shared and read-only. Two agents never share a Linux user. The doctor checks: kit version and sha256,
   `cliPath` is the kit, the daemon answers `getGroupCallAuth`, the runtime dir is 0700, the audio server and
   recorder answer, and a transcriber is configured.
6. **Upstream.** `getGroupCallAuth` and the opaque message pass-through are offered to upstream signal-cli; whatever
   upstream takes leaves the patch series. The tunnels stay in the kit.
7. **Tests:** kit `build.sh --verify` builds twice and compares every sha256; FreeClaw installer: a pinned bundle
   verifies and installs, a wrong sha256 refuses, a second run is a no-op, root-owned shared install read by two users;
   config default applied only when Signal is set up and never over `enabled: false`; doctor cases for stock
   signal-cli (-32601), missing tunnel, runtime dir not 0700, no audio server.

### 6.10 Leave, labels and turn boundaries (operator, 14 Dec 2026, after the first live group call)

- **Leave within 10 s of the last remote participant.** The tunnel leaves after 3 s with nobody else in the call. On
  every group call update for the running call the source fetches a fresh membership proof (`getGroupCallAuth`) and
  sends the tunnel `{type:"peek", membershipProof}`; the tunnel asks the SFU who is in the call and uses the same three-second tail when
  only its own device is left. The call is never recorded on to `maxMinutes` in an empty call.
- **Labels.** A member is labelled with the name signal-cli already gives (profile, else contact). With none (a
  member the agent never chatted with), the label is `Member <4 hex>`, the first four hex digits of the SHA-256 of
  the ACI: stable for the whole transcript and every call, never the ACI. No new lookups.
- **Turn boundaries at pauses.** Each boundary between two speakers moves to the quietest 20 ms window within 1.5 s
  (never past the middle of a neighbouring turn), and only when that window is at most half as loud as the boundary,
  so a sentence is not split across two speakers.
- Silence inside a spoken turn is not trimmed.

### 6.11 Departure and transcript checks

- The tunnel keeps the sink live for the tail, waits for RingRTC disconnect, then emits `leaving` before `ended`.
  The parent sends `sendGroupCallUpdate` for the call era even when no peers remain, and `sendCallMessage` only
  for the canonical group `Leaving` packet to member recipients. It acknowledges with `leaveFlushed` after both
  settle. The fork with both RPCs is needed on the note-taker as well as the test accounts.
- `callNotes.language` defaults to `en`. Keep stderr separate. Transcribe each speaker turn as-is, without
  extra windows, silence gates or repeat filters. Preserve timestamps, labels, the full transcriber text and
  any attribution warning in **one internal turn** to the group session. The starter's normal group access and
  trust checks still apply. The gateway never publishes a raw group transcript, even if the hand-off fails.
- The agent was a participant (operator, 14 Dec 2026 17:19): the turn asks it first to clean up the transcript
  (fix misheard words and names, drop transcriber noise and hallucinated repeats, merge broken sentences, keep the
  speaker labels and timestamps, never invent content) and post it as a text file with a one-line caption, and then
  to treat what was said as if the speakers had typed it in the group: act on requests addressed to it, answer
  questions and give its commentary and insights, under the same rules and permissions as typed messages.
  Direct calls keep their existing gateway file delivery.
- The loop scores only the agent's captioned text attachment received by another account in the test group,
  not the raw internal turn or the caption. It requires a successful participant-account peek before and within five seconds of the note-taker's
  departure update, plus at least 80% final-sentence coverage and no transcriber noise. In empty mode the
  observer leaves media but keeps its peek client. Set `LOOP_MAX_MINUTES=1` with a one-minute call cap to
  require the observer still be joined during the verification peek.

### 6.12 A busy agent still takes the call; nothing fails, nothing interrupts (operator, 18 Dec 2026)

A call must never depend on the agent being idle. Verified live 18 Dec on TestClaw (busy on a long tool task when the
call came): the note-taker joined in about 3 s, the running turn finished untouched, the transcript ran right after.

- **Joining never waits on the agent.** Answering or joining is done by the channel and the call core only; no step
  waits for, cancels, steers or interrupts a running turn in any session.
- **The transcript waits its turn.** When the call ends, the transcript turn is queued on that chat's session like an
  inbound message: it runs right after a running turn finishes, never cancels or steers it, and is never dropped by the
  queue's cap or drop policy. A busy session at hand-off time is logged once ("queued behind a running turn").
- **Join RPCs use the normal call RPC timeout.** A slow `getGroupCallAuth` is fixed where it is slow, in the call kit
  (kit §3.3: one credential request from the stored group, no forced group refresh or avatar download), never by a
  longer wait here. A failure line names the RPC, the elapsed time and the kit's reported cause.
- **Tests:** a fake session busy when the call ends -> transcript turn queued, runs after the running turn, the running
  turn is not aborted or steered; never dropped by the cap; an RPC error -> one failure line naming the RPC and elapsed.

### 6.9 No call allow lists: the channel's message policy decides (operator, 13 Dec 2026, 20:27)

The call notes allow lists are removed. Who may be in a call with the agent is decided by the same check that already
decides whether the transcript is handed to the session, and by nothing else:

- **1:1 calls:** a call is answered when the caller may message the agent: the channel's `dmPolicy` / `allowFrom`
  (including pairing-store approvals) and the numeric graph. A caller who would only get a pairing reply is declined (a
  call never sends a pairing reply). `callNotes.allowFrom` is gone.
- **Group calls:** on whenever `callNotes.groupTunnelBin` is set. A call is joined in **any** group the agent is a
  member of when the member who started it may message the agent there: `groupPolicy` / `groupAllowFrom` and the
  numeric graph. `callNotes.groups` is gone.
- **One place:** the core asks the channel through one function (`checkConversation`) for every offer; the Signal
  channel answers it with its existing access rules. A refusal is declined with the policy's reason in the log.
- **Unchanged:** busy and stopping declines, one call at a time across sources, `maxMinutes`, never speaks.
- **Old configs:** `callNotes.allowFrom` and `callNotes.groups` are still accepted (any value) and ignored, so an
  existing config keeps loading; the channel logs one deprecation line at start naming the keys it found.
- **Tests:** a group listed nowhere whose starter is allowed is joined; a starter the group policy refuses is not; a
  1:1 caller allowed by `dmPolicy` is answered; one it refuses is declined; an old config with `allowFrom` / `groups`
  loads, logs the deprecation once and behaves the same.

### Interactive voice: speech portal transport

For both direct and group calls, when a speech portal is configured, use one authenticated provider reference for recognition and synthesis. POST /v1/audio/transcriptions as OpenAI multipart file, language=en, response_format=json, model=cohere-transcribe-2. POST /v1/audio/speech as JSON {model:"kokoro",input,voice,lang,speed,response_format:"wav"}; expect complete audio/wav mono PCM16 at 24 kHz; convert to the existing 48 kHz transport. Use existing trusted provider configuration, secret resolution and network policy. No redirects or secret logging. The portal owns GPU-to-local failover, not the client. No model placement changes. Preserve existing behaviour without configuration. Preserve cancellation and generation checks, silence until activation, continuous notes including final transcription, call isolation, bounded errors and timing-only diagnostics. Validate config and exercise both paths against synthetic local servers, including aborts, malformed responses, and pre-existing local settings.

#### TestClaw migration and operator check

Back up TestClaw's config. Keep its existing socket account, account UUID, call kit, private devices, call policy and local Pipecat/Silero `interactive.python` and `interactive.worker` paths. Keep `callNotes.enabled` true. The obsolete listener boolean is discarded at load, even if false. Run `openclaw signal call-notes setup` as the gateway user. Spoken off leaves portal transcription running. Obtain consent for sending call audio (including before activation) and synthesis text to the trusted service.

1. Reuse a trusted `models.providers` entry with both endpoints or merge this example, substituting the approved HTTPS URL. Supply the secret through the gateway's existing secret provider, never in the URL, logs or command line. Do not add speech models to chat routing.

   ```json
   {
     "models": {
       "providers": {
         "cloudburst-speech": {
           "baseUrl": "https://speech.example.invalid/v1",
           "apiKey": { "source": "env", "provider": "default", "id": "CLOUDBURST_SPEECH_KEY" },
           "models": []
         }
       }
     }
   }
   ```

2. Set only `channels.signal.callNotes.speechPortal` to `"cloudburst-speech"` on a dedicated TestClaw instance (for a shared gateway, use `channels.signal.accounts.<accountId>.callNotes.speechPortal` in that account's existing complete call settings). Run `openclaw config validate` and check `openclaw doctor` before operator rollout. Both POSTs use `Authorization: Bearer <resolved apiKey>`; base URL may omit `/v1`. Expect HTTP 200, `application/json` with string `text` for ASR, `audio/wav` for TTS. Live requests time out after 30 s, final transcription after 120 s; responses capped at 1 MiB JSON or 60 s PCM plus 16 KiB WAV overhead. Existing `messages.tts.kokoro` voice/lang/speed (defaults `af_heart`, `a`, `1`) apply without local enablement or scripts. Local ASR, language overrides and local synthesis are bypassed for these calls only. No retry or local fallback: Cloudburst owns failover.
3. After independent checks and approved rollout, make a consenting direct and group test call. Speak before activation (silent playback), say “Hey TestClaw interactive mode”, hear both announcements, ask a question, say “stop speaking” during playback, then say “Hey TestClaw stop interactive”. Speak again and hang up. Verify no stale output, one chronological transcript including pre/post speech and only played audio, correct chat and speakers, timing-only portal logs and unchanged ordinary voice messages. Confirm another call starts silent.
4. Roll back between calls by removing `speechPortal`, restoring previous local settings and removing only an unused dedicated provider. Validate and apply the saved configuration through the normal operator process; repeat the local call check. Remove the new key before reverting to an older strict schema.

### Activation failure recovery (§6.7)

Exercise the real embedded summary path before readiness, including empty context, no visible output and provider errors. Preserve valid context, distinguish missing input from failure, return an audible truthful outcome and allow immediate retry. Verify both call adapters and reject invented gap speech. Log only stages, timings and fault categories.

### First activation and recall acceptance

Use the common direct/group core. Summarization is a data operation, not a chat reply. Empty or suppressed model output must not lose valid context: preserve an extractive summary of the authorized input when needed, never reasoning or private logs. Missing DM data cannot invalidate the call summary. Verify recall through the actual first agent input and response, not a ready flag. Seed once, never replay historical actions. Test fresh activation and reactivation with and without visible chat.
