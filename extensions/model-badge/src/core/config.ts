import path from "node:path";
import { BANNED_PROMPT_WORDS } from "./baseart.js";
import { isHex } from "./color.js";
import { isMotif, MOTIFS } from "./motif.js";
import { PALETTE_NAMES } from "./palette.js";
import { DEFAULT_BADGES } from "./registry-defaults.js";

// Plugin config (plugins.entries.model-badge.config). Everything operator-specific is
// runtime config; nothing here is committed data (ARCH §2.4).

export type BadgeRule = {
  pattern: string;
  letter: string;
  color: string;
  textDark?: boolean;
  // A light ring inside the disc, for very dark mark colours.
  outline?: string;
};
// ARCH §2c.8: `base` overrides per target whether its own artwork is adopted (default
// adopt) or a base is always generated.
export type TargetOverride = {
  motif?: string;
  palette?: string;
  base?: "adopt" | "generate";
  // Item 4: "auto" opts this target in to automatic publication (a model switch repaints
  // it). Unset/"request": only an explicit request (repaint, regenerate, restore, picture
  // yes) publishes, and a target with no picture may be repaired.
  publish?: "auto" | "request";
};

export type SecretRefLike = { source: string; provider: string; id: string };

// ARCH §2c.11: the agent writes a new group's scene. `model` defaults to the agent's
// default model; `memory` sends the agent's own memory snippets for the group name.
export type PromptWriterConfig = {
  enabled: boolean;
  model?: string;
  timeoutMs: number;
  memory: boolean;
};

export const PROMPT_WRITER_DEFAULTS = { enabled: true, timeoutMs: 60_000, memory: true };

export type ImageGenConfig =
  | {
      kind: "openai-images";
      baseUrl: string;
      model: string;
      size: string;
      apiKey: SecretRefLike;
      seed: boolean;
      timeoutMs: number;
      maxAttempts: number;
      maxPerDay: number;
      maxPerRun: number;
      promptWriter: PromptWriterConfig;
      // ARCH §2c.13: the install's style clause; absent = the house style, "" = none.
      style?: string;
    }
  | {
      kind: "command";
      command: string;
      args: string[];
      timeoutMs: number;
      maxAttempts: number;
      maxPerDay: number;
      maxPerRun: number;
      promptWriter: PromptWriterConfig;
      // ARCH §2c.13: the install's style clause; absent = the house style, "" = none.
      style?: string;
    };

export const DEFAULT_TIMING = {
  watchMs: 3000,
  debounceMs: 1500,
  queueSpacingMs: 2000,
  reconcileIntervalMs: 600_000,
  rpcTimeoutMs: 30_000,
  renderTimeoutMs: 20_000,
  renderConcurrency: 2,
  pruneGraceMs: 86_400_000,
  listTargetsMinRefreshMs: 60_000,
  rateLimitBaseMs: 30_000,
  rateLimitMaxBackoffMs: 900_000,
  captchaMinPauseMs: 3_600_000,
  captchaMaxPauseMs: 86_400_000,
  errorBackoffBaseMs: 60_000,
  imageGenBackoffMs: 600_000,
  // ARCH §2c.4: image retries back off from imageGenBackoffMs, capped here.
  imageGenMaxBackoffMs: 1_800_000,
  leaseHeartbeatMs: 30_000,
  leaseTtlMs: 120_000,
  // Item 6: a target is written at most once per cooldown; requests inside it coalesce
  // into one write of the latest desired state when it ends.
  targetCooldownMs: 120_000,
  // Item 6: at most `limits.writeBudget` writes per window, across all targets; the
  // rest wait (paced, in order) for the window to roll.
  writeWindowMs: 600_000,
};

export const DEFAULT_LIMITS = {
  maxAttempts: 5,
  maxArtAttempts: 3,
  ioErrorParkThreshold: 10,
  // Item 6: writes per `timing.writeWindowMs`.
  writeBudget: 10,
};

export type Timing = typeof DEFAULT_TIMING;
export type Limits = typeof DEFAULT_LIMITS;

export type ProviderBlock = Record<string, unknown>;

// Operator addendum (§2c target selection): which of a provider's groups this instance
// drives. Every member of a Signal group shares the group avatar, so two agents running
// model-badge in one group would overwrite each other; each picks its own groups.
export type GroupSelection = { mode: "all" | "include" | "exclude"; ids: string[] };
export const ALL_GROUPS: GroupSelection = { mode: "all", ids: [] };

export function normalizeGroups(raw: unknown, where: string, errors: string[]): GroupSelection {
  if (raw === undefined || raw === null) {
    return ALL_GROUPS;
  }
  const g = obj(raw);
  const mode = g.mode ?? "all";
  if (mode !== "all" && mode !== "include" && mode !== "exclude") {
    errors.push(`${where}.mode must be "all", "include" or "exclude"`);
    return ALL_GROUPS;
  }
  if (g.ids !== undefined && !(Array.isArray(g.ids) && g.ids.every((x) => typeof x === "string"))) {
    errors.push(`${where}.ids must be an array of group ids`);
    return ALL_GROUPS;
  }
  const ids = [
    ...new Set(
      ((g.ids as string[] | undefined) ?? []).map((x) =>
        x
          .trim()
          .replace(/^group:/i, "")
          .toLowerCase(),
      ),
    ),
  ].filter(Boolean);
  return { mode, ids };
}

// Whether a group target id (lowercased) is driven by this instance.
export function groupSelected(sel: GroupSelection, idLower: string): boolean {
  if (sel.mode === "all") {
    return true;
  }
  const listed = sel.ids.includes(idLower);
  return sel.mode === "include" ? listed : !listed;
}

// ARCH §2c.14: what happens to a group first seen with no avatar whose purpose is unknown.
// ask (default): the agent asks once in its own reply; paint: the §2c.11 behaviour before
// §2c.14 (name-only scene, no question); skip: never painted, never asked.
export type AskMode = "ask" | "paint" | "skip";
export const ASK_MODES: readonly AskMode[] = ["ask", "paint", "skip"];
export type AskConfig = { mode: AskMode; expireMs: number };
// No answer within this time after asking → declined (no-answer). Default 7 days.
export const ASK_DEFAULTS: AskConfig = { mode: "ask", expireMs: 7 * 24 * 60 * 60 * 1000 };

function normalizeAsk(raw: unknown, errors: string[]): AskConfig {
  if (raw === undefined || raw === null) {
    return { ...ASK_DEFAULTS };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("ask must be an object");
    return { ...ASK_DEFAULTS };
  }
  const c = obj(raw);
  if (c.mode !== undefined && !ASK_MODES.includes(c.mode as AskMode)) {
    errors.push(`ask.mode must be one of ${ASK_MODES.join(", ")}`);
  }
  if (c.expireMs !== undefined && !(Number.isInteger(c.expireMs) && (c.expireMs as number) > 0)) {
    errors.push("ask.expireMs must be a positive integer");
  }
  return {
    mode: ASK_MODES.includes(c.mode as AskMode) ? (c.mode as AskMode) : ASK_DEFAULTS.mode,
    expireMs: posInt(c.expireMs, ASK_DEFAULTS.expireMs),
  };
}

export type ModelBadgeConfig = {
  providers: string[];
  providerBlocks: Record<string, ProviderBlock>;
  // Per provider id: the groups it drives (`<provider>.groups`, default all).
  groups: Record<string, GroupSelection>;
  agentId: string;
  operators: string[];
  badges: BadgeRule[];
  targets: Record<string, TargetOverride>;
  steering: { allowGroupMembers: boolean; rules: unknown[] };
  imageGen: ImageGenConfig | null;
  ask: AskConfig;
  stateDir: string;
  timing: Timing;
  limits: Limits;
};

export type NormalizeResult =
  | { ok: true; config: ModelBadgeConfig }
  | { ok: false; errors: string[]; config: ModelBadgeConfig };

// ARCH §2c.4: defaults sized for a local generator; operators lower them for metered backends.
export const IMAGE_DEFAULTS = {
  timeoutMs: 120_000,
  maxAttempts: 10,
  maxPerDay: 200,
  maxPerRun: 16,
};

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function posInt(v: unknown, fallback: number): number {
  return Number.isInteger(v) && (v as number) > 0 ? (v as number) : fallback;
}

function isSecretRef(v: unknown): v is SecretRefLike {
  const r = obj(v);
  return (
    typeof r.source === "string" &&
    ["env", "file", "exec"].includes(r.source) &&
    typeof r.provider === "string" &&
    typeof r.id === "string" &&
    r.id.length > 0
  );
}

function normalizePromptWriter(raw: unknown, errors: string[]): PromptWriterConfig {
  if (raw === undefined || raw === null) {
    return { ...PROMPT_WRITER_DEFAULTS };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("imageGen.promptWriter must be an object");
    return { ...PROMPT_WRITER_DEFAULTS };
  }
  const c = obj(raw);
  if (c.enabled !== undefined && typeof c.enabled !== "boolean") {
    errors.push("imageGen.promptWriter.enabled must be a boolean");
  }
  if (c.memory !== undefined && typeof c.memory !== "boolean") {
    errors.push("imageGen.promptWriter.memory must be a boolean");
  }
  if (c.model !== undefined && !(typeof c.model === "string" && /^[^\s/]+\/\S+$/.test(c.model))) {
    errors.push('imageGen.promptWriter.model must be "provider/model"');
  }
  if (
    c.timeoutMs !== undefined &&
    !(Number.isInteger(c.timeoutMs) && (c.timeoutMs as number) > 0)
  ) {
    errors.push("imageGen.promptWriter.timeoutMs must be a positive integer");
  }
  return {
    enabled: c.enabled !== false,
    ...(typeof c.model === "string" && c.model ? { model: c.model } : {}),
    timeoutMs: posInt(c.timeoutMs, PROMPT_WRITER_DEFAULTS.timeoutMs),
    memory: c.memory !== false,
  };
}

const STYLE_BANNED_RE = new RegExp(`\\b(?:${BANNED_PROMPT_WORDS.join("|")})s?\\b`, "i");

// ARCH §2c.13: `imageGen.style` replaces the house style clause. It goes into every
// generated-base prompt, so it gets the §2c.10 banned-word check; "" means no style clause.
// A rejected value keeps the house style.
function normalizeStyle(raw: unknown, errors: string[]): { style?: string } {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== "string") {
    errors.push("imageGen.style must be a string");
    return {};
  }
  const style = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s,.;:]+$/, "");
  const banned = STYLE_BANNED_RE.exec(style);
  if (banned) {
    errors.push(
      `imageGen.style must not contain "${banned[0].toLowerCase()}" (banned in image prompts: ${BANNED_PROMPT_WORDS.join(", ")})`,
    );
    return {};
  }
  return { style };
}

function normalizeImageGen(raw: unknown, errors: string[]): ImageGenConfig | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const c = obj(raw);
  const common = {
    timeoutMs: posInt(c.timeoutMs, IMAGE_DEFAULTS.timeoutMs),
    maxAttempts: posInt(c.maxAttempts, IMAGE_DEFAULTS.maxAttempts),
    maxPerDay:
      Number.isInteger(c.maxPerDay) && (c.maxPerDay as number) >= 0
        ? (c.maxPerDay as number)
        : IMAGE_DEFAULTS.maxPerDay,
    maxPerRun:
      Number.isInteger(c.maxPerRun) && (c.maxPerRun as number) >= 0
        ? (c.maxPerRun as number)
        : IMAGE_DEFAULTS.maxPerRun,
    promptWriter: normalizePromptWriter(c.promptWriter, errors),
    ...normalizeStyle(c.style, errors),
  };
  if (c.kind === "openai-images") {
    if (typeof c.baseUrl !== "string" || !/^https?:\/\//.test(c.baseUrl)) {
      errors.push("imageGen.baseUrl must be an http(s) URL");
    }
    if (typeof c.model !== "string" || !c.model) {
      errors.push("imageGen.model is required");
    }
    // ARCH §2b.1: the key is a SecretRef only, never a literal in config.
    if (!isSecretRef(c.apiKey)) {
      errors.push("imageGen.apiKey must be a SecretRef ({ source, provider, id })");
    }
    return {
      kind: "openai-images",
      baseUrl: String(c.baseUrl ?? "").replace(/\/+$/, ""),
      model: String(c.model ?? ""),
      size: typeof c.size === "string" && c.size ? c.size : "1024x1024",
      apiKey: isSecretRef(c.apiKey) ? c.apiKey : { source: "env", provider: "default", id: "" },
      seed: c.seed === true,
      ...common,
    };
  }
  if (c.kind === "command") {
    if (typeof c.command !== "string" || !path.isAbsolute(c.command)) {
      errors.push("imageGen.command must be an absolute path");
    }
    const args = Array.isArray(c.args) ? c.args.map(String) : [];
    return { kind: "command", command: String(c.command ?? ""), args, ...common };
  }
  errors.push('imageGen.kind must be "openai-images" or "command"');
  return null;
}

export function normalizeConfig(raw: unknown, ctx: { gatewayStateDir: string }): NormalizeResult {
  const errors: string[] = [];
  const c = obj(raw);

  // Absent → ["signal"]. ARCH §2c.12: an explicit list is kept as written, even empty (a new
  // install whose onboarding configured no supported channel drives nothing, and says so).
  const providers = Array.isArray(c.providers) ? [...new Set(c.providers.map(String))] : ["signal"];
  const providerBlocks: Record<string, ProviderBlock> = {};
  const groups: Record<string, GroupSelection> = {};
  for (const id of providers) {
    if (!/^[a-z][a-z0-9-]*$/.test(id)) {
      errors.push(`providers: invalid provider id "${id}"`);
    }
    providerBlocks[id] = obj(c[id]);
    groups[id] = normalizeGroups(providerBlocks[id].groups, `${id}.groups`, errors);
  }

  // Absent → the shipped registry (registry-defaults.ts). Present, even empty → exactly the
  // operator's list.
  const badges: BadgeRule[] = [];
  if (c.badges !== undefined && c.badges !== null && !Array.isArray(c.badges)) {
    errors.push("badges must be an array of { pattern, letter, color } rules");
  }
  const rawBadges: unknown[] = Array.isArray(c.badges)
    ? c.badges
    : c.badges === undefined || c.badges === null
      ? DEFAULT_BADGES.map((r) => ({ ...r }))
      : [];
  for (const [i, b] of rawBadges.entries()) {
    const r = obj(b);
    if (typeof r.pattern !== "string" || !r.pattern) {
      errors.push(`badges[${i}].pattern is required`);
      continue;
    }
    if (typeof r.letter !== "string" || !/^[A-Za-z0-9?]{1,2}$/.test(r.letter)) {
      errors.push(`badges[${i}].letter must be 1-2 letters or digits`);
      continue;
    }
    if (!isHex(r.color)) {
      errors.push(`badges[${i}].color must be #RRGGBB`);
      continue;
    }
    if (r.outline !== undefined && !isHex(r.outline)) {
      errors.push(`badges[${i}].outline must be #RRGGBB`);
      continue;
    }
    try {
      new RegExp(r.pattern, "i");
    } catch {
      errors.push(`badges[${i}].pattern is not a valid regular expression`);
      continue;
    }
    badges.push({
      pattern: r.pattern,
      letter: r.letter.toUpperCase(),
      color: r.color.toUpperCase(),
      textDark: typeof r.textDark === "boolean" ? r.textDark : undefined,
      ...(isHex(r.outline) ? { outline: r.outline.toUpperCase() } : {}),
    });
  }

  const targets: Record<string, TargetOverride> = {};
  for (const [k, v] of Object.entries(obj(c.targets))) {
    const o = obj(v);
    if (o.motif !== undefined && !isMotif(o.motif)) {
      errors.push(`targets.${k}.motif must be one of ${MOTIFS.join(", ")}`);
    }
    if (
      o.palette !== undefined &&
      !(typeof o.palette === "string" && PALETTE_NAMES.includes(o.palette.toLowerCase()))
    ) {
      errors.push(`targets.${k}.palette must be one of ${PALETTE_NAMES.join(", ")}`);
    }
    if (o.base !== undefined && o.base !== "adopt" && o.base !== "generate") {
      errors.push(`targets.${k}.base must be "adopt" or "generate"`);
    }
    if (o.publish !== undefined && o.publish !== "auto" && o.publish !== "request") {
      errors.push(`targets.${k}.publish must be "auto" or "request"`);
    }
    targets[k.toLowerCase()] = {
      motif: isMotif(o.motif) ? o.motif : undefined,
      palette: typeof o.palette === "string" ? o.palette.toLowerCase() : undefined,
      base: o.base === "adopt" || o.base === "generate" ? o.base : undefined,
      ...(o.publish === "auto" || o.publish === "request" ? { publish: o.publish } : {}),
    };
  }

  const steeringRaw = obj(c.steering);
  const steering = {
    // ARCH §2c.2: members may act on their own group unless the operator turns it off.
    allowGroupMembers: steeringRaw.allowGroupMembers !== false,
    rules: Array.isArray(steeringRaw.rules) ? steeringRaw.rules : [],
  };

  const imageGen = normalizeImageGen(c.imageGen, errors);
  const ask = normalizeAsk(c.ask, errors);

  const paths = obj(c.paths);
  const stateDir =
    typeof paths.stateDir === "string" && paths.stateDir
      ? paths.stateDir
      : path.join(ctx.gatewayStateDir, "plugins", "model-badge");
  if (!path.isAbsolute(stateDir)) {
    errors.push("paths.stateDir must be absolute");
  }

  const timing = { ...DEFAULT_TIMING };
  for (const [k, v] of Object.entries(obj(c.timing))) {
    if (k in timing && typeof v === "number" && Number.isFinite(v) && v >= 0) {
      (timing as Record<string, number>)[k] = v;
    }
  }
  const limits = { ...DEFAULT_LIMITS };
  for (const [k, v] of Object.entries(obj(c.limits))) {
    if (k in limits && Number.isInteger(v) && (v as number) > 0) {
      (limits as Record<string, number>)[k] = v as number;
    }
  }

  const config: ModelBadgeConfig = {
    providers,
    providerBlocks,
    groups,
    agentId: typeof c.agentId === "string" && c.agentId ? c.agentId : "main",
    operators: Array.isArray(c.operators) ? c.operators.map(String).filter(Boolean) : [],
    badges,
    targets,
    steering,
    imageGen,
    ask,
    stateDir,
    timing,
    limits,
  };
  return errors.length ? { ok: false, errors, config } : { ok: true, config };
}
