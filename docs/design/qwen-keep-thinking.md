# Qwen keeps its reasoning in history (operator, 17 Dec 2026)

Status: operator design. Root fix, no template workaround.

## 1. Problem

`src/agents/provider-capabilities.ts` gives the `llama.cpp` provider `dropThinkingBlockModelHints` that include
`qwen` (added 13 Apr for Gemma 4 leaking reasoning). So every past assistant turn reaches a Qwen model with its
reasoning removed. Qwen's chat template keeps reasoning in history (`preserve_thinking` on) and renders each stripped
turn as an empty think block. After many of those the model stops thinking, keeps calling tools and never finishes
(measured 17 Dec on Qwen4 35B-A3B: 5 of 10 hard tasks hit a 60-call cap; with reasoning replayed: 0 of 10).

## 2. Design

- Qwen models keep their reasoning in history on every provider: remove `qwen` from the `llama.cpp` drop hints, and
  make sure no other rule drops Qwen thinking at send time. Gemma (and the other hints) keep the drop.
- The reasoning goes back on the wire as reasoning, never as plain text: on `openai-completions` the assistant turn
  carries it in the field the server streamed it in (`reasoning_content` for llama.cpp); on `anthropic-messages` as
  a `thinking` block (no signature). Empty reasoning is not sent.
- No new config, no per-model switch, no template change on the model side.

## 3. Acceptance

Unit: a Qwen model on `llama.cpp` keeps thinking blocks in the outgoing history in both APIs; a Gemma model still
drops them; the openai-completions payload carries `reasoning_content` on past assistant turns and no reasoning text
in `content`. Live (operator, testclaw against a llama-server running Qwen4 with reasoning on): a multi-step tool task
finishes with a reply, every turn thinks, and the request log shows past reasoning in `reasoning_content`.
