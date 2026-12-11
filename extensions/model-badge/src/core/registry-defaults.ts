// The shipped default for the `badges` config key: the operators' approved mark registry.
// This is data, not logic. It is used only when `badges` is absent from the plugin config;
// an operator who sets `badges` (even to []) gets exactly their own list, as documented.
// openclaw.plugin.json carries the same list as the schema default (a test keeps the two
// equal).
//
// Patterns are case-insensitive regular expressions, tried in order against the full
// model id and the part after the provider key; the first match wins, so the specific
// variant comes before its family (KH before KL, QM before QL). The last rule is the
// catch-all: a model no rule names resolves to the grey "?" mark, which is never painted
// over a picture a target already shows (only a target with no picture at all gets it).
// The colour pairs within Kimi (KL/KH) and DeepSeek (DS/DF) are deliberately related.

export type DefaultBadgeRule = {
  readonly pattern: string;
  readonly letter: string;
  readonly color: string;
  readonly outline?: string;
};

export const DEFAULT_BADGES: readonly DefaultBadgeRule[] = Object.freeze([
  { pattern: "claude-fable", letter: "F", color: "#FFD700" },
  { pattern: "gpt-6.*-sol", letter: "S", color: "#F5E9CF" },
  { pattern: "gpt-5\\.6-sol", letter: "S", color: "#F5E9CF" },
  { pattern: "(?:kimi|\\bk3\\b).*\\b1m\\b", letter: "KH", color: "#2E6BD6" },
  { pattern: "kimi|\\bk3\\b", letter: "KL", color: "#5DADE2" },
  // grok-build before the generic grok rule. Black (and the grey) need the light outline
  // to read on a dark base.
  { pattern: "grok-build", letter: "GB", color: "#7F8C8D", outline: "#F5F5F5" },
  { pattern: "grok-4\\.[67]", letter: "G", color: "#000000", outline: "#F5F5F5" },
  { pattern: "claude-opus", letter: "O", color: "#9B59D0" },
  { pattern: "claude-sonnet", letter: "SN", color: "#E67E22" },
  { pattern: "claude-haiku", letter: "H", color: "#1ABC9C" },
  { pattern: "deepseek-v4.*pro", letter: "DS", color: "#4A6FA5" },
  { pattern: "deepseek.*flash", letter: "DF", color: "#8FB3D9" },
  { pattern: "qwen.*max", letter: "QM", color: "#8A0303" },
  { pattern: "qwen", letter: "QL", color: "#E74C3C" },
  { pattern: "mimo", letter: "M", color: "#2ECC71" },
  { pattern: ".*", letter: "?", color: "#95A5A6" },
]);
