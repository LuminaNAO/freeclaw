# Signal admission and gateway changes

## Revision 3: mandatory numeric admission

Before ordinary account policy, require authenticated
ACI trust in the routed workspace graph (message 1, call 2, pairing 3). Missing is
zero even on first contact. No inbound bootstrap. Denials notify only the private
operator, never echo content. Recheck delayed work, speakers and tool calls.

Phone-only envelopes cannot establish a graph identity; the
legacy phone route is for migration/outbound use, not inbound admission. Missing
ACI call diagnostics retain their non-identifying drop reason.

## heartbeat-model-forces-compaction

Prevent heartbeat and main-session scheduled wakes overriding explicit session models or compacting against a smaller incorrect window. Preserve ordinary heartbeat preferences. Use one shared operations core with thin adapters. Reproduce before editing; test regressions.

## swarm-model-pin-equals-default

Persist explicit worker pins even when equal to the current default. Prove later default changes cannot move pinned sessions; preserve reset and inherit semantics. Use one shared operations core with thin adapters. Reproduce before editing; test regressions.

## tui-lost-prompt-and-abort

Preserve pending TUI prompts during active runs and make abort actually interrupt targeted runs without dropping queued input or claiming false success. Use one shared operations core and thin adapters. Reproduce before changing code, test regressions and preserve unrelated behavior.

## buildswitch-killmode-control-group

Make buildswitch generated service units use KillMode=control-group like the working override, and test clean child shutdown semantics. Shared ops core, thin adapters and regression coverage.

## ollama-local-key-marker

Scope Ollama auth markers to the correct provider. Preserve explicit non-Ollama credentials and file SecretRefs. No credential changes or logging, no synthetic auth for unrelated providers. Use one shared operations core with thin adapters. Reproduce before editing; test regressions.

## reply-media-reject-drops-text

Signal should attach accessible authorized workspace files directly without a manual temp copy. Use scoped safe file handling, preserve access controls, block secrets, symlink escapes and other users. On definite pre-send rejection retain reply text, no duplicates on uncertain sends. Shared ops core, thin adapters and regression coverage.

### Signal generated media compatibility

Preserve authorized screenshot and generated image delivery in the shared reply path. Verify origin and scope, never grant broad access to arbitrary state files. Preserve caption-on-definite-rejection, no retry on uncertain send, and isolate fresh transcript documents by originating call. Verify against the previous transport with a local fixture.

## Hosted Kokoro for ordinary voice replies

Extend messages.tts.kokoro with an optional speechPortal provider reference, not a physical backend or credential. Share one authenticated speech client between ordinary replies and Signal calls. Use the existing trusted cloudburst model-provider transport and agent-scoped secret resolution. Retain the local script when no portal is configured. For a selected portal use no local or alternative provider fallback; cloudburst owns routing. Preserve voice, language, speed, cancellation, timeout, output formats and existing consent controls. Test audio through the ordinary reply path, isolated local mode and call regressions. Never log secrets or text.

## Retire redundant Signal trust-store gate

Remove the separate binary Signal admission list. Keep verified identity, numeric trust graph, ordinary DM and group policies, early rejection, private operator alerts, agent mention controls, call and pairing thresholds. One shared admission core with thin adapters. Migrate independent metadata before retiring obsolete configuration and active files on upgrade. Preserve audit history and rollback, never infer numeric trust from legacy membership. Test clean install, repeat upgrade and denial paths.

## Session status after model remaps

Gateway Desktop status must report the effective session model and window, not a removed last-run model with a fabricated 200k fallback. Reuse the shared session resolution core with thin human and agent callers. Align desktop status and command status with runtime selection including agent-specific defaults, valid pins and deliberate context caps. No changes to routing, history, usage, compaction behaviour, stored pins or client protocol. No extra stores. Regression tests for removed provider and changed ID under same provider, valid overrides, stale metadata, real 200k models, and usage exceeding 200k against a configured 1M model. Verify existing sessions without reset; synthetic fixtures only.

## Interactive voice: consolidation (23 Dec 2026)

**This section is the whole design for interactive voice. It replaces every earlier voice rule in this file and
in `docs/design/signal-call-notes.md` §6.7.** Delete the replaced text as part of the work. Joining calls, the call
kit, continuous notes, the speech portal and its local fallback stay as they are.
If a behaviour is not listed here, do not build it. If existing voice code does something not listed here, remove it,
unless calls, notes or a listed behaviour break without it. This is a removal job: source and tests both end smaller.

### Required behaviour

Listening

1. Every audible remote utterance is transcribed live, in direct and group calls. Never drop speech because the
   speaker is uncertain, voices overlap, or the utterance is quiet or long. No 20 second limit.
2. In a group call every speaker is heard on their own audio stream. The call kit hands over each device's audio
   separately, before anything is mixed, together with the member it belongs to. The name of an utterance is the member
   whose stream it came from; it is never worked out from loudness, timing or speaking edges. Each speaker has their own
   segments and turns, so two people talking at once give two correctly named utterances. Tools run with the permissions
   of that speaker. The transcript is built from the same streams. Mixed-track matching is removed.
3. Turn end uses Smart Turn v3.2, already shipped in the pinned Pipecat, on top of Silero. A thinking pause does not
   end a turn. Fragments of one turn reach the agent as one message. Always have a finite silence fallback.
4. Quiet trailing words must survive. Pipecat's default volume cutoff (min_volume 0.6) is a suspect for the lost "on".

Controls: one definition list drives both recognition and the briefing the agent gets at activation

5. "Interactive mode on" and "interactive mode off" work anywhere in a sentence, whatever other words are in it. Off
   wins if both occur. The phrase may span consecutive segments of one speaker. While passive, an utterance that is
   only "interactive mode", or "hey <name> interactive mode", also turns it on.
6. "Stop speaking" and "stop talking" mean the same: cut everything being said or about to be said, while the person is
   still speaking, without waiting for a pause. "Just listen" silences replies; "start talking" or "continue talking"
   ends that and replaces "stop listening". "Just listen" and "interactive mode off" also cut mid-sentence. "Hang up the
   call" hangs up. Commands work anywhere in a sentence, also when only mentioned: operators know the keywords, so add
   no filter for that. Only guard: ignore a command that is the echo of what the agent is saying at that moment.
7. On and off work repeatedly in one call.

Conversation

8. On: say "Interactive mode enabled, building context". Seed one disposable session, once, with the last 32 messages
   of the originating chat session and the call transcript so far. Pass them directly, with no summary model runs. Then
   say "I'm listening". Later turns carry only the new speech. Speech during loading is kept.
9. The model is the agent's default unless the interactive model is configured. Nothing hard-coded.
10. Same tools, permissions and approvals as an ordinary session of that chat for that speaker, including messaging
    other chats and reading sessions. No voice-only tool guard. The trust graph is the only gate (call level 2); no
    enable switch.
11. Speech is continuous, in whole sentences, and never reads out markdown. The agent has the current date and time the
    way ordinary sessions do; no calendar or question regexes and no retry model.
12. Off says "Goodbye". Off or hangup lets the current step finish quickly, starts nothing new, and hands over.

After the call

13. One chronological transcript of the whole call, agent speech included, is posted whether or not interactive mode
    was used. It ends with short agent notes: what was done, what is unfinished.
14. That same transcript prompts the originating session exactly once. The agent treats what was said as if the
    speakers had typed it in the chat: it acts on requests and answers questions, under their ordinary permissions. It
    skips what the notes list as done. No ledger that hides requests, no read-only mode, no "do not act" wrapper.

Timing 15. Live audio stays live for the whole call. Its timestamps match when the words were spoken, so labels are right and no
line appears twice in the transcript. Fix the cause; do not hide it by removing duplicates or shifting times.

Ordinary voice replies 16. Audio made by the agent's own speech tool is delivered on Signal as a voice note, exactly like automatic voice
replies.

### Acceptance

Synthetic clean speech alone never passes. First show the rig reproduces today's failures on base d532ac6498, then run
the same input on the final build. Count words that arrive live, not words recovered after the call.

## KDE Plasma widget, v1 (24 Dec 2026)

A Plasma 6 widget for the FreeClaw running on the same machine, under the same user. Three buttons, nothing else:

1. **Start** and **Stop** for the gateway. They act on the gateway's own systemd user service through the existing
   `openclaw gateway start|stop`. The widget shows whether the gateway is running, also when it was started or stopped
   elsewhere.
2. **Talk.** A click starts interactive mode with the agent's main session, through this machine's default microphone and
   speakers. The button changes colour while it is live. A second click ends it and the colour goes back. The colour
   follows the real state: it also goes back when the session ends by voice, by an error or because the gateway stopped.
   While starting, the button shows that it is not live yet. If it cannot start, the widget shows the reason in a few
   plain words.

### Talk

- It is the interactive mode of the section "Interactive voice: consolidation", with the same engine: the click takes the
  place of "interactive mode on". Same start and end announcements, spoken commands, speech portal and local fallback,
  seeding with the last 32 messages, tools, and hand-over of the transcript to the originating session at the end.
  Do not write a second voice engine. Take the Signal-only parts out of `voiceOps` behind a small seam, and add a local
  conversation next to direct and group. Signal calls behave exactly as before.
- The originating session is the default agent's main session, whatever its key is in the config. The speaker is the
  operator at the machine, with the permissions a local TUI message to that session has. "Hang up the call" ends Talk.
- The gateway owns the audio and the session. It captures the default input and plays to the default output, and it must
  not hear its own voice through open speakers: use PipeWire echo cancellation, created for the session and removed with
  it. Never change the user's default devices. The microphone is open only while Talk is live.
- One Talk at a time. Ending it, a gateway stop or a crash leaves no capture, playback, echo-cancel node, recogniser or
  temporary session behind.
- Control: gateway methods to start, stop and read the state, with an event on change, and matching
  `openclaw` CLI commands. The widget uses the CLI or the local gateway, holds no token of its own and has no logic beyond
  showing state and sending clicks.

### Shape

- The widget lives in `apps/plasma/`, plain QML with standard Plasma components and theme colours, installable with
  `kpackagetool6`, and is shipped by the existing Arch package. No settings page, no other features.
- With an idle widget there is no polling faster than every few seconds, and no process left running per poll.
- An idle widget costs almost nothing: under 1% of one core averaged over 60 s, with the gateway on or off, counting every
  process it starts. So it never starts the full `openclaw` CLI to read state; the CLI is only for clicks. Read the
  service state from systemd and the Talk state from something the running gateway already keeps cheaply readable for the
  same user, for example a small state file in the runtime directory. A state left by a killed gateway must not show as live.
- Stopping Talk before anything was said hands nothing to the main session.

### Acceptance

On a real Plasma 6 panel in a virtual display, with real mouse clicks and a screenshot of each state: gateway off, on, Talk
starting, live, ended, and failed to start. Start and Stop drive a real, isolated gateway service. Talk is tested with real
speech played into a virtual microphone and the agent's speech recorded from a virtual speaker, once with the speaker
looped back into the microphone to prove echo cancellation; the agent must answer from the main session's context and must
not answer itself. End by click, by voice, by gateway stop and by killing the gateway, then check nothing is left behind.
The existing Signal voice suites still pass.
