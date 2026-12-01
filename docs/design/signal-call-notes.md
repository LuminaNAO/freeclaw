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
  hang-up fix) already exists from the desktop work: `/home/claude/code/freeclaw-desktop/target/tunnel/signal-call-tunnel`
  (source `/home/claude/code/freeclaw-desktop-inputs/signal-call-tunnel`, branch fd/ringrtc-2.76). Never build or use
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
       peer allowed?  (callNotes.allowFrom, stable uuids; nobody else; groups never in this milestone)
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
- **Config:** `channels.signal.callNotes`: `{ enabled: false (default), allowFrom: [uuid...] (required when enabled;
empty = nobody), maxMinutes: 60, keepAudio: false, tunnelBin: <absolute path> (required when enabled) }`. With a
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
  - peer not in allowFrom: never accepted (rejectCall), nothing recorded;
  - callNotes disabled: no subscribeCallEvents at all;
  - a second call while busy: rejected as busy;
  - maxMinutes reached: hangupCall sent, transcript still posted;
  - empty transcript: the "no speech detected" line;
  - transcription failure: the failure line, WAV kept;
  - the agent never calls startCall and never writes to the input device;
  - config validation: enabled without tunnelBin or allowFrom is refused at load.
- One real-audio test: synthesize a short spoken sentence (local TTS on the host, or a fixed WAV fixture), play it into
  a PulseAudio null sink, record it with the real recorder command, transcribe it with the host's local STT, and check
  the key words come back.

## 5. Live test (operator only, after DONE; never run by the swarm)

testclaw is the agent (gateway-owned daemon, tunnelBin set, callNotes on, allowFrom = the operator's uuid). The
operator calls testclaw from a phone, speaks, hangs up, and expects the transcript in the 1:1 chat within about a
minute, then the agent's reply.
