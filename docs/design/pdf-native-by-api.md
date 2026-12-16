# PDF tool: native by wire protocol, not provider name

Status: operator design, 16 Dec 2026.

## 1. Problem

The `pdf` tool sends a PDF natively only when the provider id is literally `anthropic` or `google`
(`NATIVE_PDF_PROVIDERS`). A provider that speaks the same protocol under another id (a proxy such as
`cloudburst-opus-5-5`, `api: openai-completions`, or a custom Anthropic-compatible id) always falls back to local text
extraction, plus page images for scans. The model never sees the file, even when it reads PDFs natively.

## 2. Design

Native PDF is decided by what the model's endpoint accepts, not by its name:

- `anthropic-messages` endpoints: the PDF goes as a `document` block (the existing Anthropic path, using the model's
  own base URL and key).
- `openai-completions` endpoints whose model lists `image` input: the PDF goes as an OpenAI `file` part
  (`data:application/pdf;base64,...`) in the user message.
- `google` as today. Anything else: today's extraction fallback, unchanged.

If the endpoint refuses the file, its error is the tool's error (no silent fallback to extraction). `pages` with a
native path stays an error as today.

No new config or options. Remove the name list once the protocol check replaces it.

## 3. Acceptance

Unit tests with a fake endpoint: an `openai-completions` provider with a non-`anthropic` id and image input sends a
`file` part and no extracted text; an `anthropic-messages` provider with a custom id sends a `document` block; a
text-only model still extracts; an endpoint 400 surfaces as the tool error.
