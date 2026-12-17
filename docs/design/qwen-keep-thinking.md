# Qwen keeps its reasoning in history (operator, 17 Dec 2026)

Status: operator design. Root fix, no template workaround.

## 1. Problem

Qwen's chat template keeps reasoning in history (`preserve_thinking` on). A past assistant turn that reaches a Qwen
model without its reasoning is rendered as an empty think block; after many of those the model stops thinking, keeps
calling tools and never finishes (measured 17 Dec on Qwen4 35B-A3B: 5 of 10 hard tasks hit a 60-call cap; with
reasoning replayed: 0 of 10). A past turn whose reasoning reaches the model as plain text is worse: the model reads its
own thoughts as things it said and starts saying them out loud.

Two causes:

1. `src/agents/provider-capabilities.ts` listed `qwen` in the `llama.cpp` drop hints (added 13 Apr for Gemma 4), so
   every past turn lost its reasoning. Removed in v36.
2. The model library (pi-ai) sends past reasoning as reasoning only when the earlier turn counts as the same model and,
   on `anthropic-messages`, only when the thinking block carries a signature. llama.cpp's Anthropic-style endpoint
   streams thinking with an **empty** signature, so on `anthropic-messages` every past Qwen thought goes back as a
   plain text block. Measured 17 Dec on TestClaw v36 (fresh session, Qwen4, capture proxy): 0 thinking blocks, all past
   reasoning in text blocks; the same session on `openai-completions` was correct (`reasoning_content`). Lumina's
   server log showed the same on a long session, with her reasoning appearing in her replies.

## 2. Design

- Qwen models keep their reasoning in history on every provider: `qwen` stays out of the `llama.cpp` drop hints and
  no other rule drops Qwen thinking at send time. Gemma (and the other hints) keep the drop.
- Past Qwen reasoning goes back **as reasoning, never as text**, on both wire formats:
  - `openai-completions`: in `reasoning_content` (the model library already does this; no change).
  - `anthropic-messages`: as a `thinking` block. A block with an empty signature from the same model is sent as
    `{ type: "thinking", thinking, signature: "" }` (llama.cpp accepts it) instead of being turned into text.
- "Same model" for this purpose is the model id (case-insensitive, with any `.gguf` suffix and path stripped), not the
  provider name or wire format, so a session that changes provider entry or wire format keeps its Qwen reasoning as
  reasoning. Reasoning from a different model is still never sent to Qwen as reasoning (it is dropped, not turned into
  text).
- The change is the smallest one at the point where the outgoing request is built for these two wire formats, scoped
  to models with the Qwen keep-thinking hint. Empty reasoning is not sent. No new config, no per-model switch, no
  template change on the model side.

## 3. Acceptance

Unit (both wire formats): a Qwen model's past turns carry their reasoning as reasoning (`reasoning_content`, or a
`thinking` block with empty signature) and never as text, including when the signature is empty, the id ends in
`.gguf`, and the earlier turn came from another provider entry or wire format with the same model id; a Gemma model
still drops; reasoning from another model is not sent to Qwen.

Live (operator, TestClaw against a llama-server running Qwen4 with reasoning, capture proxy), on BOTH
`anthropic-messages` and `openai-completions`, fresh session each: a 10-step tool task finishes with a clean reply,
every past turn carries its reasoning as reasoning on the wire and none as text, and no reasoning appears in the reply.
Plus one session switched from `anthropic-messages` to `openai-completions` mid-way: its older turns also go out as
reasoning.
