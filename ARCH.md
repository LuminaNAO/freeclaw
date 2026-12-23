# Signal admission and gateway changes

### 6.7 Signal interactive calls

The earlier silent-only milestones describe fallback notes. Call notes listen for spoken activation automatically; joining never speaks. Direct calls use the
remote track only. **Groups use a mixed-track fallback, not per-speaker PCM.** `mixedTrack` waits out
edge debounce and requires one continuous speaking edge from one mapped member for the entire
segment. Discard on overlap (including another device's debounce tail), unknown or unmapped device,
self, timeline gap, roster uncertainty or partial coverage. Log `why=attribution-single-speaker` or
`why=attribution-ambiguous`. Discard before interactive STT, commands, classification and replies.
Check the actual speaker through the existing message policy and trust gate, not the group starter.
Any speech can interrupt playback without granting permission to address the agent.

Interactive recordings remain intact. Publish the final transcript as a document only, never replay
it as addressed requests. Passive notes also get a read-only post-call review. Accepted questions
use the routed agent with normal speaker-scoped tools, approvals and revocation. Only the two
preparation summaries disable tools. Freeze context at activation, before even a pending fragment;
quiet suppresses readiness. Unclaimed live speech is only evidence for the originating agent to
assess, not an instruction by default. Group candidates require explicit address to the agent.
See [installation and checks](docs/channels/signal.md#interactive-call-voice).

## Revision 3: mandatory numeric admission and disposable voice (§6.7)

Before ordinary account policy, require authenticated
ACI trust in the routed workspace graph (message 1, call 2, pairing 3). Missing is
zero even on first contact. No inbound bootstrap. Denials notify only the private
operator, never echo content. Recheck delayed work, speakers and tool calls.

One voice core freezes the timeline before the first queued live sequence. Two
isolated, tool-disabled Flash runs reduce visible deliveries then that prefix.
Only their summaries seed the disposable Pi conversation. Readiness follows the
seed; subsequent runner prompts contain speaker and speech only. Provider replay
is expected. Abort owns scratch cleanup, not the independent notes recorder.
Recovery text is evidence for notes, never proof of an authorised action.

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

## Signal visible context across automatic rotation

Keep a chat continuity identifier bound to the current transcript on automatic direct Signal session rotation. Never carry it across explicit resets, replacement, missing entries or a changed peer/account/store. Both the monitor writer and call reader use this identifier for the private visible-turn index, while late writes still check the actual session ID. No transcript scraping. Verify written marker recall after restart and daily rollover, with explicit reset and unknown callers as negative controls.

## Interactive call control and written conversation recall

One voice core for both transports. Recognize the whole-word phrase “interactive mode on” or “interactive mode off” anywhere in authorized live speech, including during playback, even if quoted, negated or discussed. No punctuation or separate sentence is required. Preserve speaker checks, echo filtering and surrounding facts. Off wins if both occur. On authorized active-to-off first cancel and dispose, then play Goodbye once through the normal interruptible spoken path. Keep recording, mark only actual playback. No goodbye on passive off, hangup or internal cancellation.

At activation, seed the actual originating direct or group chat summary and call summary once. Distinguish the written DM from the call explicitly. Verify that scoped written facts survive first answer, intervening tool turns and later summary requests without replaying history per turn. Use only observed chat traffic, not private session records. Preserve existing trust, permissions, reset and cancellation semantics. Never log content. Test synthetic multi-message chat recall and the combined activation phrase with live-provider operator fixtures.

## Spoken hangup

An authorized live speaker can say “Hang up the call” or “Hangup the call” as a direct command even while taking passive notes. The shared call core disconnects only the agent’s current call and finalizes notes once. Never execute from a quote, echo, denied or ambiguous speaker, stale turn or post-call review. Interactive mode off remains a separate control that keeps recording.

A final spoken hangup imperative may follow a sentence or conversational filler in the same recognition segment. Keep the original turn for notes. Do not act on reported, negated or quoted speech.

## Retire redundant Signal trust-store gate

Remove the separate binary Signal admission list. Keep verified identity, numeric trust graph, ordinary DM and group policies, early rejection, private operator alerts, agent mention controls, call and pairing thresholds. One shared admission core with thin adapters. Migrate independent metadata before retiring obsolete configuration and active files on upgrade. Preserve audit history and rollback, never infer numeric trust from legacy membership. Test clean install, repeat upgrade and denial paths.

## Signal transcript continuity and post-call review

Use one shared call core for direct and group adapters. Include prior delivered call transcripts as untrusted background for the same authorized conversation at activation, even when there is no typed history. Require positive delivery and scope evidence, exclude internal prompts and tool logs, preserve account, reset and audience boundaries. At hangup queue one ordered review of attributable current-call requests with corrections and actual outcomes. Starting a turn is not completion. Do not replay completed or uncertain actions. Preserve ordinary authorization and approval, retain notes and surface unresolved work. Test across two calls.

## Interactive Signal voice available by default

Remove the separate interactive.enabled switch across schema, migration and runtime. When call notes are configured the shared direct/group core automatically listens for spoken activation using installed worker defaults. No new admission gate. Keep numeric trust, channel permissions, overlap protection and existing spoken on/off and hangup semantics. Preserve transport settings on upgrade; do not let legacy booleans disable voice. Keep passive notes operational and diagnose absent dependencies without leaking content. Test fresh and upgraded configurations including actual speech activation.

Acknowledgement synthesis failure before listening must not close capture, lose verified turns or suppress follow-up. Test the actual configured voice or blend in operator smoke, not a substitute. For every ended call with a transcript, publish one document and queue exactly one review prompt in its originating session, including activation-only, no candidates, failed acknowledgement, passive, group and busy cases. An attachment or history entry is not a review. Unconfirmed delivery retains audio and gets a content-free review only. Treat transcript text as untrusted evidence; only current verified, attributed outstanding requests are actionable. Respect cancellations, speaker permissions and actual outcomes; never execute recovered noise or quotes or repeat completed or uncertain actions. Never combine speakers’ authority. Verify runner receipt and one completed pending action through a busy queue.

## Session status after model remaps

Gateway Desktop status must report the effective session model and window, not a removed last-run model with a fabricated 200k fallback. Reuse the shared session resolution core with thin human and agent callers. Align desktop status and command status with runtime selection including agent-specific defaults, valid pins and deliberate context caps. No changes to routing, history, usage, compaction behaviour, stored pins or client protocol. No extra stores. Regression tests for removed provider and changed ID under same provider, valid overrides, stale metadata, real 200k models, and usage exceeding 200k against a configured 1M model. Verify existing sessions without reset; synthetic fixtures only.

## Integrate interactive voice as one release candidate

Integrate the full cycles and history corrections from fix/voice-history22 (includes feature/voice-cycles22) onto current upstream. Preserve source branch; separate worktree. Coordinate latest fix tip with existing history lane; do not duplicate its repairs. Include all its final fixes before final verdict. Shared operations core with thin direct and group adapters. No second history; scope-safe recall from existing session after upgrade and purge, no credentials, no hidden data. Agent default and optional model override, common command definitions and help, only stop speaking cuts ordinary playback, just listen and stop listening, repeated on/off with uninterrupted notes, spoken hangup, one substantive audience-safe handover and one prompt to origin without replay. Confirm all source ARCH gates and address integration regressions. Test actual first-call spoken recall after upgrade from deployed cycles version with no old cache; never use seeded private data. Independent tester runs functional direct and group calls, repeated toggles, outcomes and busy session review on exact candidate. No passing unavailable history as success. Operator runs TestClaw only after gates.

## Interactive calls: one call, many activations, one handover

One shared call operations core, thin direct and group transports, human and agent parity. Keep authenticated attribution, ordinary trust and speaker-specific permissions, approvals and revocation; no authority from history, ambiguous or overlapping speech. No new gate. Passive notes span the whole call. No separate voice history: remove writer and reader and idempotently purge only legacy signal-visible sidecars during upgrade including inactive agent stores. No copies/backups, symlink traversal or session damage. Test isolation, repeat upgrade and no recreation.

On each interactive mode on, mark the boundary, announce context building and create fresh disposable context. Project up to 64 eligible visible messages directly from the originating session log once, scoped to routed agent, account, exact case-sensitive chat, session/reset. Only genuine inbound chat and verifiably delivered replies/transcripts; use minimal in-log receipt metadata if needed. Never include private tool results, internal prompts, credential ceremonies or unsent output. Treat history as untrusted. Combine chat and call-so-far summaries in memory; queue new speech once across readiness. Disclose unavailable history. Use routed agent default model for summaries and reasoning unless explicit configurable interactive model override; no hardcoded inference model. Preserve speech portal and offline modes.

Brief each activation on every control, mode, effect, example and permitted tools from the same definitions that drive recognition. Rename parity test. Pipecat speech starts only segment audio. Continue speaking through noise and ordinary speech; only verified live transcribed whole-phrase “stop speaking” cuts current playback and its pending speech, not underlying work or future replies. “Interrupt” is ordinary speech, never an alias. Queue normal authorised speech. Exclude echo, quoted controls, help questions, historical or recovered commands. Just listen suppresses speech, stop listening restores it without stale audio; retire resume. Interactive mode off says Goodbye, returns to notes. Hang up the call disconnects. No stale playback or cross-activation cancellation.

Off or disconnect stops intake for that activation; allow only current step to finish promptly, bounded, track uncertain or pending without retry. Accumulate outcomes across activations in call notes. No off prompt. At call end append clearly labelled audience-safe agent notes and unfinished work to the single full chronological transcript. Exactly one originating session review via that transcript, even passive, busy, no candidates or repeated toggles. Preserve verified speaker scope, read-only safeguards, corrections/cancellations and delivery uncertainty. No replay or double prompt; no secrets or hidden work in visible notes. Keep actual emitted speech and gaps, not queued text.

Mandatory direct AND group repeated on/off/on/off/on cycles, end active and inactive, rapid reactivation during pending tool and context preparation. Assert continuity before/between/after, all activations reconciled, no duplicate action or prompt, unchanged controls and access each cycle. Exercise real audio, no false interruption, keyword latency, readiness, context recall, permissions, no phantom transcript additions. Supply reproducible operator live checks and upgrade/rollback notes. Update docs and superseded tests.

### Acceptance correction: first activation must recall existing conversation

Live upgrade failed three group activations and a direct user trial with summary-skipped chat no-input. Reader requires new custom metadata. Reproduce using pre-upgrade sessions without new markers, then fresh traffic, restart, immediate activation, prior transcript. Trace real Signal persistence and scope end to end. Extract eligible existing messages from original session via shared core, no second history. Use trustworthy inbound and delivery evidence only; never infer from role or untrusted text, never expose hidden content, other sessions, credentials or tools. Surface precise content-free reasons for skipped evidence. Escalate impossible provenance instead of weakening isolation. Require positive spoken recall tests without seeding custom records. Handover footer must state audience-safe actual work and outstanding tasks, not counts alone; retain exactly-once protections. Prior cycle acceptance still applies.

## Voice context: use the existing session directly (supersedes voice-specific provenance rules)

On activation, use the existing shared session conversation reader for the last 64 messages of the exact routed chat, including old sessions without wire metadata. Same context as the originating session, not a second history pipeline. Remove voice-specific receipt requirements, attestation, custom marker writes, hashes and content stripping. No backfill or new files. Keep legacy duplicate-file removal on upgrade. Do not change session isolation, normal access rules, credential boundaries, tool approvals, or expose raw private internals. History is context, not new commands. Keep delivery evidence for action outcomes separate from history eligibility. Preserve controls, continuous notes and one final handover. Reconcile relevant unrelated fixes from fix/voice-history22 without reintroducing its marker design. Thin direct/group adapters, one shared core. Test first activation on old ordinary marker-free DM and group logs after restart with no fresh text: actually hear the correct distinct earlier fact from each. Test repeated activation, isolation, absence of new sidecars and marker writes. Unavailable history with an existing conversation fails the primary flow.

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
2. A group utterance gets the best matching speaker label. When several people could have spoken, still answer; tools
   run with the permissions of the least trusted of those candidates. No match at all: candidates are everyone in the
   call, label "Unknown".
3. Turn end uses Smart Turn v3.2, already shipped in the pinned Pipecat, on top of Silero. A thinking pause does not
   end a turn. Fragments of one turn reach the agent as one message. Always have a finite silence fallback.
4. Quiet trailing words must survive. Pipecat's default volume cutoff (min_volume 0.6) is a suspect for the lost "on".

Controls: one definition list drives both recognition and the briefing the agent gets at activation
5. "Interactive mode on" and "interactive mode off" work anywhere in a sentence, whatever other words are in it. Off
   wins if both occur. The phrase may span consecutive segments of one speaker. While passive, an utterance that is
   only "interactive mode", or "hey <name> interactive mode", also turns it on.
6. "Just listen" silences replies, "stop listening" ends that. "Stop speaking" cuts the current speech only, and is the
   only thing that cuts it. "Hang up the call" hangs up. No other aliases or word filters. Only guard: ignore a command
   that is the echo of what the agent is saying at that moment.
7. On and off work repeatedly in one call.

Conversation
8. On: say "Interactive mode enabled, building context". Seed one disposable session, once, with the last 64 messages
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

### Acceptance

Synthetic clean speech alone never passes. First show the rig reproduces today's failures on base d532ac6498, then run
the same input on the final build. Count words that arrive live, not words recovered after the call.
