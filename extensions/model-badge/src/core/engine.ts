// The channel-agnostic engine (ARCH §1, §3, §4). One engine drives one provider. It is
// the ONLY caller of provider.apply and the only writer of applied.json, status.json, the
// asset cache and the stored image bases. Ported from the certified standalone
// reconciler: desired-state reconcile, single writer with lease, debounce, paced queue,
// rate-limit/captcha/outage pauses, parking, status/health.
import os from "node:os";
import path from "node:path";
import { createAdoptedStore, type AdoptedStore } from "./adopted.js";
import {
  createImageBases,
  MOTIF_SCENES,
  type BaseArtGenerator,
  type ImageBases,
} from "./baseart.js";
import { createAssetCache, type AssetCache, type AssetJob } from "./cache.js";
import type { Clock, Logger } from "./clock.js";
import { ALL_GROUPS, groupSelected, normalizeConfig, type ModelBadgeConfig } from "./config.js";
import {
  createView,
  targetIdOf as targetIdOfRef,
  type Desired,
  type HeldBase,
  type View,
} from "./desired.js";
import type { CoreFs } from "./fsio.js";
import { sha256 } from "./hash.js";
import { createLease, type Lease } from "./lease.js";
import { isMotif, seedFor, type BaseParams } from "./motif.js";
import {
  ANSWER_TEXT,
  ASK_TEXT,
  cleanPurpose,
  createPictureStore,
  describePicture,
  type PictureReason,
  type PictureRecord,
} from "./picture.js";
import {
  parseTargetKey,
  targetKey,
  type ApplyResult,
  type BadgeProvider,
  type TargetRef,
} from "./provider.js";
import {
  publicationDecision,
  WITHHELD_TEXT,
  type PublishDecision,
  type PublishMode,
} from "./publication.js";
import { isStamped, type Renderer } from "./render.js";
import { overrideSnapshot, type SessionEntryLike } from "./resolve.js";
import {
  createSceneStore,
  imageGenIsPrivate,
  validateScene,
  type SceneRecord,
  type SceneWriter,
} from "./scene.js";
import { createStyleStore, seededRules, type StyleRule } from "./style.js";

// Keeps ids and phone numbers out of logs and status messages.
export function redact(s: unknown): string {
  return String(s ?? "")
    .replace(/[A-Za-z0-9+/]{20,}={0,2}/g, "<id>")
    .replace(/\+\d{6,}/g, "<number>")
    .slice(0, 300);
}

export const PLUGIN_ID = "model-badge";

export type EnginePaths = {
  // Provider namespace: applied.json, status.json, writer.lease, assets/, bases/.
  stateDir: string;
  // Shared across providers: style.json.
  rootDir: string;
  sessionsStore: string;
  modelsJson: string;
  gatewayConfig: string;
};

export type EngineDeps = {
  config: ModelBadgeConfig;
  provider: BadgeProvider;
  paths: EnginePaths;
  fs: CoreFs;
  clock: Clock;
  log: Logger;
  // null: no rasteriser on the host → health renderer-missing, writer idle.
  renderer: Renderer | null;
  imageGenerator?: BaseArtGenerator | null;
  // ARCH §2c.11: writes a new group's scene through the plugin runtime (one agent run).
  sceneWriter?: SceneWriter | null;
  // ARCH §2c.14: whether group memory knows a group's purpose (group-memory ARCH §9).
  // Read-only; absent = never known.
  purposeOf?: (ref: TargetRef) => { known: boolean; text: string };
  parseConfigText?: (text: string) => unknown;
  initialGatewayConfig?: unknown;
  instanceId?: string;
  lease?: Lease;
  random?: () => number;
  hostname?: string;
  validationErrors?: string[];
  // Item 4: the publication mode of a target with no `targets.<id>.publish`. Production
  // never sets it ("request"); the reconciler suites written before the policy set "auto"
  // to exercise the queue machinery through the opt-in path.
  defaultPublish?: PublishMode;
};

// `base` records what the target shows, so image-first selection (§2c.4) can keep it
// while its image base is not ready. A record without `base` predates it.
type AppliedBase =
  | { kind: "vector"; params: BaseParams }
  | { kind: "raster"; source: "image" | "file" | "adopted"; sha: string };
type AppliedRecord = {
  hash: string;
  appliedAt: number;
  model?: string;
  mark?: string;
  base?: AppliedBase;
};
type AppliedState = { version: 1; targets: Record<string, AppliedRecord> };
type TargetInfo = {
  ref: TargetRef;
  sessionKey: string | null;
  canEdit?: boolean | "unknown";
  listed?: boolean;
};
type OkDesired = Extract<Desired, { ok: true }>;

type Inputs = {
  store: Record<string, SessionEntryLike>;
  modelsJson: unknown;
  gatewayConfig: unknown;
  rules: StyleRule[];
  pluginConfig: ModelBadgeConfig;
  profileFile: { file: string; sha: string } | null;
};

export type Role = "starting" | "writer" | "standby" | "idle" | "stopped";

// Item 7: one row of `/badge inventory`.
export type InventoryRow = {
  target: string;
  // Still a live target (false: only an applied record remains).
  tracked: boolean;
  // What the target is assigned to show now, and where that composite lives.
  assigned: {
    hash: string;
    mark: string | null;
    model: string | null;
    appliedAt: number;
    file: string | null;
    onDisk: boolean;
  } | null;
  // The base under the assigned picture: its source, sha and where it lives.
  base: {
    source: "vector" | "image" | "file" | "adopted";
    sha: string | null;
    file: string | null;
  } | null;
  baseOnDisk: boolean;
  // The group's own artwork captured on first sight (§2c.8), whether in use or not.
  adopted: { sha: string | null; active: boolean; none: string | null; file: string | null } | null;
};

export function createEngine(deps: EngineDeps) {
  const { provider, fs, clock, log, paths: P } = deps;
  const parseConfigText = deps.parseConfigText ?? ((t: string) => JSON.parse(t) as unknown);
  const random = deps.random ?? Math.random;
  const hostname = deps.hostname ?? os.hostname();
  const T = deps.config.timing;
  const L = deps.config.limits;
  const size = { width: provider.asset.width, height: provider.asset.height };
  const instanceId =
    deps.instanceId ?? sha256(`${process.pid}:${clock.now()}:${random()}`).slice(0, 16);
  const tag = `[model-badge:${provider.id}]`;

  const cache: AssetCache | null = deps.renderer
    ? createAssetCache({
        fs,
        renderer: deps.renderer,
        cacheDir: path.join(P.stateDir, "assets"),
        size,
        clock,
        log,
        concurrency: T.renderConcurrency,
      })
    : null;
  const images: ImageBases = createImageBases({
    fs,
    dir: path.join(P.stateDir, "bases"),
    generator: deps.imageGenerator ?? null,
    renderer: deps.renderer,
    size,
    clock,
    log,
    limits: {
      maxPerDay: deps.config.imageGen?.maxPerDay ?? 0,
      maxPerRun: deps.config.imageGen?.maxPerRun ?? 0,
      maxAttempts: deps.config.imageGen?.maxAttempts ?? 1,
      backoffMs: T.imageGenBackoffMs,
      maxBackoffMs: T.imageGenMaxBackoffMs,
    },
  });
  // ARCH §2c.8: a group's own artwork, captured once on first sight.
  const adopted: AdoptedStore = createAdoptedStore({
    fs,
    dir: path.join(P.stateDir, "adopted"),
    renderer: deps.renderer,
    size,
    clock,
    log,
  });
  const adoptAttempts = new Map<string, number>();
  // ARCH §2c.11: the scene the agent wrote per target, keyed by (name, generation).
  const scenes = createSceneStore({ fs, dir: path.join(P.stateDir, "scenes") });
  let scenesLoaded = false;
  const sceneQueue = new Set<string>();
  let sceneRun: Promise<void> | null = null;
  // ARCH §2c.14: per group target first seen with no avatar, whether it gets a picture.
  const pictures = createPictureStore({ fs, dir: path.join(P.stateDir, "pictures") });
  const styleStore = createStyleStore({ fs, stateDir: P.rootDir });
  const lease =
    deps.lease ??
    createLease({
      fs,
      stateDir: P.stateDir,
      clock,
      ttlMs: T.leaseTtlMs,
      instanceId,
      host: hostname,
    });
  const appliedPath = path.join(P.stateDir, "applied.json");
  const statusPath = path.join(P.stateDir, "status.json");

  let running = false;
  let started = false;
  let role: Role = "starting";
  let holder: { pid: number; host: string; heartbeatAt: number } | null = null;
  let applied: AppliedState = { version: 1, targets: {} };
  const status = {
    parked: {} as Record<
      string,
      { hash: string; reason: string; message: string; since: number; attempts: number }
    >,
    inflight: {} as Record<string, { hash: string; since: number; base?: AppliedBase }>,
    waiting: {} as Record<string, { reason: string; since: number }>,
    notices: {
      unavailableModels: {} as Record<string, { firstSeen: number; targets: string[] }>,
      unmatchedModels: {} as Record<string, { letter: string; color: string; firstSeen: number }>,
      // Item 2: where the available set came from, and any live-config/snapshot drift.
      availability: {} as Record<string, unknown>,
      // Item 1/4: targets whose desired state is recorded but not published, and why.
      withheld: {} as Record<
        string,
        { why: string; message: string; since: number; desired: string; model: string }
      >,
    },
    health: {} as Record<string, unknown>,
    cache: { fingerprint: null, required: 0, present: 0, failed: {}, builtAt: null } as Record<
      string,
      unknown
    >,
    triggers: {} as Record<string, { count: number; lastSeenAt: number | null }>,
    // Item 6: set while writes wait for the write budget.
    pacing: undefined as { reason: string; until: number; queued: number } | undefined,
    ids: {} as Record<string, string>,
  };

  let inputs: Inputs | null = null;
  let view: View | null = null;
  let targets = new Map<string, TargetInfo>();
  const gone = new Set<string>();
  const removedBases = new Set<string>();
  const snapshots = new Map<string, string>();
  const stats = new Map<string, string>();
  let lastBuiltFingerprint: string | null = null;
  let inputsBroken: string[] = [];
  let configFromAvatar = false;
  const artAttempts = new Map<string, number>();
  const nudged = new Set<string>();

  const debounce = new Map<string, unknown>();
  const queue: string[] = [];
  const delayed = new Set<string>();
  let pumpTimer: unknown = null;
  let timers: unknown[] = [];
  let lastSendAt = Number.NEGATIVE_INFINITY;
  // Item 6: per-target last write and the rolling window of write times.
  const lastWriteAt = new Map<string, number>();
  const writeTimes: number[] = [];
  let budgetTimer: unknown = null;
  let pausedUntil = 0;
  let pauseReason: string | null = null;
  let consecutivePauses = 0;
  let captchaPauseMs = 0;
  // After a captcha pause the next send is a probe. Sends are strictly serial and a
  // captcha result re-pauses before the next send, so exactly one probe goes out.
  let captchaProbe = false;
  let currentSend: Promise<void> | null = null;
  let rebuildPromise: Promise<void> | null = null;
  let rebuildAgain = false;
  let sweepAgain = false;
  // The available models at the last startup sweep (persisted in status.cache.sweep).
  let sweptModels: string[] | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  // Item 4: explicit human requests (repaint, regenerate, restore, picture yes) waiting to
  // be published, per target. Consumed when the target is applied or found converged.
  const requests = new Set<string>();
  // A repaint resends a target even when its recorded hash matches.
  const forced = new Set<string>();
  const errorAttempts = new Map<string, { n: number; nextAt: number }>();
  const ioStreak = new Map<string, { n: number; othersOk: boolean }>();
  const logged = new Map<string, unknown>();

  function once(key: string, value: unknown, fn: () => void) {
    if (logged.get(key) === value) {
      return;
    }
    logged.set(key, value);
    fn();
  }

  function bump(source: string) {
    const t = (status.triggers[source] ??= { count: 0, lastSeenAt: null });
    t.count++;
    t.lastSeenAt = clock.now();
  }

  function setHealth(name: string, value: unknown) {
    if (value === null || value === undefined) {
      if (name in status.health) {
        delete status.health[name];
        once(`health:${name}`, "ok", () => log.info(`${tag} ${name} ok`));
      }
      return;
    }
    status.health[name] = value;
    once(`health:${name}`, JSON.stringify(value), () =>
      log.error(`${tag} ${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`),
    );
  }

  // ---------------- persistence ----------------

  function snapshotStatus() {
    const now = clock.now();
    return {
      version: 1,
      provider: provider.id,
      ...status,
      imageGen: images.status(),
      adopted: adopted.status(),
      pictures: pictures.counts(),
      ids: provider.knownIds?.() ?? status.ids,
      role,
      holder: holder
        ? { pid: holder.pid, host: holder.host, heartbeatAt: holder.heartbeatAt }
        : null,
      queue: {
        length: queue.length,
        pausedUntil: pausedUntil > now ? pausedUntil : null,
        pauseReason: pausedUntil > now ? pauseReason : null,
        consecutive: consecutivePauses,
      },
    };
  }

  let lastAppliedText: string | null = null;
  function persist(opts: { applied?: boolean } = {}): Promise<void> {
    writeChain = writeChain
      .then(async () => {
        if (role !== "writer") {
          return;
        }
        await fs.mkdirp(P.stateDir);
        if (opts.applied) {
          const text = JSON.stringify(applied, null, 1);
          if (text !== lastAppliedText) {
            await fs.writeAtomic(appliedPath, text);
            lastAppliedText = text;
          }
        }
        await fs.writeAtomic(statusPath, JSON.stringify(snapshotStatus(), null, 1));
      })
      .catch((err) => log.error(`${tag} state write failed: ${(err as Error)?.message ?? err}`));
    return writeChain;
  }

  // Replaces in-memory assignment state with what is on disk. Runs on every lease
  // acquisition: a standby's memory is stale because the previous writer kept going.
  async function loadPersisted() {
    applied = { version: 1, targets: {} };
    lastAppliedText = null;
    try {
      const a = JSON.parse(await fs.readText(appliedPath)) as Partial<AppliedState>;
      if (a && typeof a.targets === "object" && a.targets) {
        applied = { version: 1, targets: a.targets };
        lastAppliedText = JSON.stringify(applied, null, 1);
      }
    } catch {
      // Fresh start: the first reconcile paints once, paced.
    }
    status.parked = {};
    status.inflight = {};
    errorAttempts.clear();
    ioStreak.clear();
    try {
      const s = JSON.parse(await fs.readText(statusPath)) as Record<string, unknown>;
      for (const k of ["parked", "inflight", "ids"] as const) {
        if (s?.[k] && typeof s[k] === "object") {
          (status as Record<string, unknown>)[k] = s[k];
        }
      }
      // Item 5: the model set of the last startup sweep, to report what was added/removed.
      const sw = (s?.cache as { sweep?: { list?: unknown } } | undefined)?.sweep?.list;
      sweptModels = Array.isArray(sw) ? sw.map(String) : null;
      // A status file from before a notice existed keeps that notice's empty default.
      if (s?.notices && typeof s.notices === "object") {
        for (const [k, v] of Object.entries(s.notices as Record<string, unknown>)) {
          if (k in status.notices && v && typeof v === "object") {
            (status.notices as Record<string, unknown>)[k] = v;
          }
        }
      }
      provider.seedIds?.(status.ids);
    } catch {
      // No status yet.
    }
    // A target still marked in-flight may show an asset other than the recorded one
    // (crash after send, before the applied write): it is repainted once, and the
    // in-flight hash stays protected from pruning until then.
    // The record keeps what the target (probably) shows, so image-first selection keeps
    // that avatar instead of painting a vector over it (§2c.4).
    for (const [k, i] of Object.entries(status.inflight)) {
      const rec = applied.targets[k];
      if (rec?.hash !== i?.hash) {
        applied.targets[k] = { hash: "", appliedAt: 0, base: i?.base ?? rec?.base };
      }
    }
    await images.load();
    await adopted.load();
    await pictures.load();
    adoptAttempts.clear();
    const merged = await scenes.load();
    const dropped = dropMiskeyedScenes(Object.keys(provider.knownIds?.() ?? status.ids ?? {}));
    if (merged > 0 || dropped) {
      await scenes.save();
    }
    scenesLoaded = true;
  }

  // ARCH §2c.11 migration: scene names stored under the raw event id (e.g. Signal's
  // "group:<id>") before the event id was normalised are never read; drop them. Returns
  // whether anything was removed (the caller saves).
  function dropMiskeyedScenes(idsLower: Iterable<string>): boolean {
    if (!provider.miskeyedEventIds) {
      return false;
    }
    let dropped = false;
    for (const idLower of idsLower) {
      for (const bad of provider.miskeyedEventIds({ kind: "group", idLower })) {
        if (scenes.remove(seedFor(provider.id, bad.toLowerCase()))) {
          dropped = true;
        }
      }
    }
    return dropped;
  }

  // ---------------- inputs ----------------

  async function statKey(p: string): Promise<string> {
    try {
      const s = await fs.stat(p);
      return s ? `${s.mtimeMs}:${s.size}` : "missing";
    } catch {
      return "error";
    }
  }

  function pluginConfigFrom(gatewayConfig: unknown): ModelBadgeConfig | null {
    const entry = (
      gatewayConfig as { plugins?: { entries?: Record<string, { config?: unknown }> } } | undefined
    )?.plugins?.entries?.[PLUGIN_ID];
    if (!entry || entry.config === undefined) {
      return null;
    }
    const n = normalizeConfig(entry.config, { gatewayStateDir: P.rootDir });
    if (!n.ok) {
      throw new Error(n.errors.join("; "));
    }
    return n.config;
  }

  // Reads every input. A file that fails to read or parse keeps its last good value.
  async function loadInputs(): Promise<boolean> {
    const prev = inputs;
    const broken: string[] = [];
    const load = async <R>(
      name: string,
      fn: () => Promise<R>,
      opts: { blocking?: boolean } = {},
    ): Promise<R | undefined> => {
      try {
        const v = await fn();
        setHealth(name, null);
        return v;
      } catch (err) {
        setHealth(
          name,
          `unreadable (${redact((err as Error)?.message ?? err).slice(0, 120)}); keeping last good`,
        );
        if (opts.blocking) {
          broken.push(name);
        }
        return undefined;
      }
    };
    const json = async (p: string, missing: unknown) =>
      (await fs.stat(p)) ? (JSON.parse(await fs.readText(p)) as unknown) : missing;

    const store = await load("sessionsStore", () => json(P.sessionsStore, {}));
    const modelsJson = await load("modelsJson", () => json(P.modelsJson, {}));
    const gatewayConfig = await load("gatewayConfig", async () =>
      (await fs.stat(P.gatewayConfig))
        ? parseConfigText(await fs.readText(P.gatewayConfig))
        : (deps.initialGatewayConfig ?? {}),
    );
    const pluginConfig =
      gatewayConfig === undefined
        ? undefined
        : await load("pluginConfig", async () => pluginConfigFrom(gatewayConfig), {
            blocking: true,
          });
    const stored = await load("style", () => styleStore.load(), { blocking: true });
    const profile = provider.profile();
    let profileFile: Inputs["profileFile"] | undefined = null;
    if (profile?.baseImage) {
      const file = profile.baseImage;
      profileFile = await load(
        "profileBaseImage",
        async () => ({
          file,
          sha: sha256(await fs.readFile(file)),
        }),
        { blocking: true },
      );
    }

    const pc = pluginConfig ?? prev?.pluginConfig ?? deps.config;
    const next: Inputs = {
      store: (store && typeof store === "object" ? store : (prev?.store ?? {})) as Inputs["store"],
      modelsJson: modelsJson ?? prev?.modelsJson ?? {},
      gatewayConfig: gatewayConfig ?? prev?.gatewayConfig ?? deps.initialGatewayConfig ?? {},
      pluginConfig: pc,
      rules: [
        ...seededRules(pc.steering.rules),
        ...(stored ?? prev?.rules.filter((r) => !r.id.startsWith("config-")) ?? []),
      ],
      profileFile: profileFile === undefined ? (prev?.profileFile ?? null) : profileFile,
    };
    // An unreadable plugin config, style file or profile image could repaint every
    // target wrongly, so sends stop until it is fixed (fail-safe, standalone §5).
    inputsBroken = broken;
    inputs = next;
    view = makeView(next);
    setHealth(
      "defaultModel",
      view.defaultModel ? null : "no default model configured (agents.defaults.model)",
    );
    noteAvailability(view);
    return true;
  }

  // Item 2: a disagreement between the live config and the models.json snapshot is a
  // defect to report, never a reason to paint. Shown in status and logged once per change.
  function noteAvailability(v: View) {
    const a = v.availability;
    const drift =
      a.snapshotLags.length || a.snapshotStale.length
        ? {
            ...(a.snapshotLags.length ? { missingFromSnapshot: a.snapshotLags } : {}),
            ...(a.snapshotStale.length ? { removedFromConfig: a.snapshotStale } : {}),
          }
        : null;
    status.notices.availability = {
      live: a.live.length,
      available: a.available.size,
      ...(a.sessions.length ? { fromSessions: a.sessions } : {}),
      ...(drift ? { snapshotDrift: drift } : {}),
    };
    setHealth(
      "modelsSnapshot",
      drift
        ? "models.json disagrees with the live config (see notices.availability); the live config is used"
        : null,
    );
  }

  function makeView(i: Inputs): View {
    return createView(
      {
        store: i.store,
        modelsJson: i.modelsJson,
        gatewayConfig: i.gatewayConfig,
        agentId: i.pluginConfig.agentId,
        badges: i.pluginConfig.badges,
        rules: i.rules,
        overrides: i.pluginConfig.targets,
        profileFile: i.profileFile,
        storedImage: (w) => images.current(w),
        imageMode: images.state !== "unconfigured",
        held: heldBase,
        generation: (key) => images.generation(key),
        adopted: (key) => adopted.active(key),
        scene: (key, generation) => writtenScene(key, generation),
        ...(i.pluginConfig.imageGen?.style !== undefined
          ? { look: i.pluginConfig.imageGen.style }
          : {}),
      },
      { providerId: provider.id, size },
    );
  }

  // What a target shows now, as a base the view can composite a new mark on (§2c.4).
  function heldBase(k: string): HeldBase | null {
    const rec = applied.targets[k];
    if (!rec) {
      return status.inflight[k] ? { kind: "unknown" } : null;
    }
    const b = rec.base;
    if (!b) {
      return { kind: "unknown" };
    }
    if (b.kind === "vector") {
      return { kind: "vector", params: b.params };
    }
    if (b.source === "adopted") {
      const a = adopted.bySha(b.sha);
      return a ? { kind: "raster", source: "adopted", ...a } : { kind: "unknown" };
    }
    if (b.source === "file") {
      const pf = inputs?.profileFile;
      return pf && pf.sha === b.sha
        ? { kind: "raster", source: "file", sha: pf.sha, file: pf.file }
        : { kind: "unknown" };
    }
    const s = images.bySha(b.sha);
    return s ? { kind: "raster", source: "image", sha: s.sha, file: s.file } : { kind: "unknown" };
  }

  function appliedBaseOf(d: OkDesired): AppliedBase {
    return d.base.kind === "vector"
      ? { kind: "vector", params: d.base.params }
      : { kind: "raster", source: d.base.source, sha: d.base.sha };
  }

  function watchedPaths(): string[] {
    const list = [P.sessionsStore, P.modelsJson, P.gatewayConfig, styleStore.file];
    const pb = provider.profile()?.baseImage;
    if (pb) {
      list.push(pb);
    }
    return list;
  }

  async function recordStats() {
    for (const p of watchedPaths()) {
      stats.set(p, await statKey(p));
    }
  }

  // ---------------- targets ----------------

  // Operator addendum (§2c target selection): `<provider>.groups`. A group this
  // instance does not drive is skipped entirely — never tracked, so never captured
  // (§2c.8), generated for, queued or painted. Read from the live plugin config.
  function driven(ref: TargetRef): boolean {
    if (ref.kind !== "group") {
      return true;
    }
    const sel = (inputs?.pluginConfig ?? deps.config).groups?.[provider.id] ?? ALL_GROUPS;
    return groupSelected(sel, ref.idLower);
  }

  // A group that stops being driven drops out of `targets` on the next input read (the
  // queue skips it too); its stored state (adopted artwork, image bases, applied record)
  // is kept, so including it again later carries on where it left off rather than
  // re-capturing another agent's paint.

  function notDrivenOr(k: string): string {
    const ref = parseTargetKey(k);
    return ref && !driven(ref)
      ? `this group is not driven by this agent (${provider.id}.groups)`
      : "unknown target";
  }

  function targetsFromStore(): Map<string, TargetInfo> {
    const out = new Map<string, TargetInfo>();
    for (const sessionKey of Object.keys(inputs?.store ?? {})) {
      const ref = provider.targetForSessionKey(sessionKey);
      if (!ref || ref.kind === "profile" || !driven(ref)) {
        continue;
      }
      const k = targetKey(ref);
      if (gone.has(k)) {
        continue;
      }
      const prev = targets.get(k);
      out.set(k, { ref, sessionKey, canEdit: prev?.canEdit, listed: prev?.listed });
    }
    const prof = provider.profile();
    if (prof) {
      out.set(targetKey(prof.ref), { ref: prof.ref, sessionKey: prof.sessionKey });
    }
    // Provider-listed targets with no session yet use the default model.
    for (const [k, t] of targets) {
      if (!out.has(k) && t.listed && driven(t.ref)) {
        out.set(k, t);
      }
    }
    return out;
  }

  // ARCH §3.3: a removed target loses its assignment record, parked state and (at the
  // next prune) its assets and stored base. No RPC.
  async function removeTarget(k: string, why: string) {
    const t = targets.get(k);
    const had = applied.targets[k] || status.parked[k];
    delete applied.targets[k];
    delete status.parked[k];
    delete status.waiting[k];
    delete status.inflight[k];
    delete status.notices.withheld[k];
    requests.delete(k);
    forced.delete(k);
    targets.delete(k);
    gone.add(k);
    const qi = queue.indexOf(k);
    if (qi !== -1) {
      queue.splice(qi, 1);
    }
    if (t && view) {
      const want = view.imageWant(t.ref);
      removedBases.add(want.key);
      await images.remove(want.key);
      await adopted.remove(want.key);
      if (scenes.remove(want.key)) {
        await scenes.save();
      }
      await pictures.remove(want.key);
    }
    if (had) {
      log.info(`${tag} target removed: ${why}`);
    }
  }

  async function refreshProviderTargets(): Promise<boolean> {
    const r = await provider.listTargets();
    if (!r.ok) {
      setHealth("daemon", "unreachable (target listing failed)");
      return false;
    }
    setHealth("daemon", null);
    const live = new Map(r.targets.map((t) => [targetKey(t.ref), t] as const));
    for (const [k, t] of live) {
      if (!t.member || !driven(t.ref)) {
        continue;
      }
      gone.delete(k);
      const cur = targets.get(k) ?? { ref: t.ref, sessionKey: provider.sessionKeyFor(t.ref) };
      cur.canEdit = t.canEdit;
      cur.listed = true;
      targets.set(k, cur);
    }
    for (const [k, t] of [...targets]) {
      if (t.ref.kind !== "group") {
        continue;
      }
      const l = live.get(k);
      if (!l || !l.member) {
        await removeTarget(k, "target is gone or the account is no longer a member");
      }
    }
    return true;
  }

  // ---------------- layer 1: generated assets ----------------

  // Item 5: two scopes. "sweep" runs at startup only (process start or lease takeover):
  // it compares the full required set — every live target × every mark of every
  // available model, plus "?" (§3.1) — against the cache, generates what newly
  // available models need and prunes what models that are gone left behind (grace
  // period respected; applied and in-flight assets are never pruned). It is the only
  // full sweep. "targets" runs on every other trigger: it builds only the asset each
  // live target's desired state needs, when missing, and prunes nothing but the assets
  // of removed targets (§3.3).
  type BuildScope = "sweep" | "targets";

  function rebuild(reason: string, scope: BuildScope = "targets"): Promise<void> {
    if (rebuildPromise) {
      rebuildAgain = true;
      if (scope === "sweep") {
        sweepAgain = true;
      }
      return rebuildPromise;
    }
    rebuildPromise = (async () => {
      let s: BuildScope = scope;
      do {
        rebuildAgain = false;
        if (sweepAgain) {
          s = "sweep";
          sweepAgain = false;
        }
        await doRebuild(reason, s);
        s = "targets";
      } while ((rebuildAgain || sweepAgain) && running);
    })().finally(() => {
      rebuildPromise = null;
    });
    return rebuildPromise;
  }

  // The asset each live target's desired state needs now.
  function desiredJobs(): Map<string, AssetJob> {
    const out = new Map<string, AssetJob>();
    if (!view) {
      return out;
    }
    for (const t of targets.values()) {
      if (pictureHeldRef(t.ref)) {
        continue;
      }
      const d = view.desired(t.ref, t.sessionKey);
      if (d.ok) {
        out.set(d.hash, { hash: d.hash, mark: d.mark.mark, base: d.base });
      }
    }
    return out;
  }

  // Image bases first (§2b.2), within the caps; then the assets of the scope.
  async function doRebuild(reason: string, scope: BuildScope) {
    if (!view || !cache || !inputs) {
      return;
    }
    const t0 = clock.now();
    const refs = liveRefs();
    const wants = refs
      .filter((r) => !view!.baseLocked(r))
      .map((r) => view!.imageWant(r))
      .filter((w) => !scenePending(w.key));
    const img = await images.ensure(wants);
    if (img.generated > 0) {
      view = makeView(inputs);
    }
    const fp = view.fingerprint(refs);

    const required = new Map<string, AssetJob>();
    if (scope === "sweep") {
      for (const ref of refs) {
        for (const job of view.requiredFor(ref)) {
          required.set(job.hash, job);
        }
      }
    }
    // The desired assets are always built (a sweep's set contains them already, except
    // for a model only a session names that the view does not list).
    for (const [h, job] of desiredJobs()) {
      required.set(h, job);
    }
    const toRender = new Map(
      [...required].filter(([h]) => (artAttempts.get(h) ?? 0) < L.maxArtAttempts),
    );
    const res = await cache.ensure(toRender);
    for (const f of res.failed) {
      artAttempts.set(f.hash, (artAttempts.get(f.hash) ?? 0) + 1);
    }

    const failed: Record<string, { attempts: number; gaveUp: boolean; error?: string }> = {};
    let present = 0;
    for (const h of required.keys()) {
      if (await cache.has(h)) {
        present++;
        artAttempts.delete(h);
      } else {
        const n = artAttempts.get(h) ?? 0;
        failed[h.slice(0, 12)] = {
          attempts: n,
          gaveUp: n >= L.maxArtAttempts,
          error: res.failed.find((f) => f.hash === h)?.error,
        };
      }
    }

    const pruned =
      scope === "sweep" ? await pruneUnused(required.keys()) : await pruneRemovedTargets();
    await pruneBases(refs);

    const summary = {
      required: required.size,
      present,
      failed,
      rendered: res.rendered,
      pruned,
      images: img,
      builtAt: clock.now(),
      durationMs: clock.now() - t0,
      reason,
    };
    if (scope === "sweep") {
      if (Object.keys(failed).length === 0) {
        lastBuiltFingerprint = fp;
      }
      const models = [...view.available].toSorted();
      const prev = sweptModels;
      status.cache = {
        fingerprint: fp,
        ...summary,
        sweep: {
          models: models.length,
          list: models,
          added: prev ? models.filter((m) => !prev.includes(m)) : models,
          removed: prev ? prev.filter((m) => !models.includes(m)) : [],
          at: clock.now(),
        },
      };
      sweptModels = models;
    } else {
      status.cache.targets = summary;
    }
    log.info(
      `${tag} assets (${scope}, ${reason}): ${required.size} required, ${res.rendered} rendered, ` +
        `${Object.keys(failed).length} failed, ${pruned} pruned`,
    );
    await persist();
  }

  // Outside the startup sweep only a removed target's assets go (at once, §3.3).
  async function pruneRemovedTargets(): Promise<number> {
    if (!cache || !view || removedBases.size === 0) {
      return 0;
    }
    const keep = new Set<string>();
    for (const a of Object.values(applied.targets)) {
      keep.add(a.hash);
    }
    for (const i of Object.values(status.inflight)) {
      keep.add(i.hash);
    }
    const live = new Set([...targets.values()].map((t) => view!.imageWant(t.ref).key));
    const removed = new Set([...removedBases].filter((b) => !live.has(b)));
    const { pruned } = await cache.prune({
      keep,
      graceMs: Number.POSITIVE_INFINITY,
      removedBases: removed,
    });
    removedBases.clear();
    return pruned;
  }

  // An asset goes once nothing needs it: not required, not applied, not in flight, and
  // older than the grace period — or at once if its target was removed (§3.2, §3.3).
  async function pruneUnused(required: Iterable<string>): Promise<number> {
    if (!cache || !view) {
      return 0;
    }
    const keep = new Set(required);
    for (const a of Object.values(applied.targets)) {
      keep.add(a.hash);
    }
    for (const i of Object.values(status.inflight)) {
      keep.add(i.hash);
    }
    const live = new Set([...targets.values()].map((t) => view!.imageWant(t.ref).key));
    const removed = new Set([...removedBases].filter((b) => !live.has(b)));
    const { pruned } = await cache.prune({ keep, graceMs: T.pruneGraceMs, removedBases: removed });
    removedBases.clear();
    return pruned;
  }

  // §2c.3: stored image bases go once no live target wants them and none shows them, so
  // a regenerated target's old picture is pruned after the new one is applied.
  async function pruneBases(refs: TargetRef[]) {
    if (!view) {
      return 0;
    }
    const seeds = new Set(refs.map((r) => view!.imageWant(r).target.seed));
    const shas = new Set<string>();
    for (const b of [
      ...Object.values(applied.targets).map((a) => a.base),
      ...Object.values(status.inflight).map((i) => i.base),
    ]) {
      if (b?.kind === "raster") {
        shas.add(b.sha);
      }
    }
    return images.prune({ seeds, shas });
  }

  // ---------------- ask before painting (§2c.14) ----------------

  function askConfig() {
    return (inputs?.pluginConfig ?? deps.config).ask;
  }

  function pictureKey(ref: TargetRef): string {
    return seedFor(provider.id, ref.idLower);
  }

  // A group first seen with no avatar whose picture is not accepted: nothing is painted
  // for it (not even vector). Targets seen before §2c.14, adopted art, the profile and
  // groups that had an avatar never have a held record.
  function pictureHeldRef(ref: TargetRef): boolean {
    if (ref.kind !== "group") {
      return false;
    }
    const key = pictureKey(ref);
    const rec = pictures.get(key);
    return Boolean(rec && rec.state !== "accepted" && adopted.record(key)?.none === "no-avatar");
  }
  function pictureHeld(t: TargetInfo): boolean {
    return pictureHeldRef(t.ref);
  }

  // The targets assets are made for: every target but the held ones.
  function liveRefs(): TargetRef[] {
    return [...targets.values()].map((t) => t.ref).filter((r) => !pictureHeldRef(r));
  }

  function purposeKnown(ref: TargetRef): { known: boolean; text: string } {
    try {
      const p = deps.purposeOf?.(ref);
      return p?.known && p.text.trim() ? p : { known: false, text: "" };
    } catch {
      return { known: false, text: "" };
    }
  }

  // The purpose the writer gets first: the members' answer, else group memory's.
  function writerPurpose(ref: TargetRef, key: string): string | null {
    const answered = pictures.get(key)?.purpose;
    if (answered) {
      return answered;
    }
    // ask.mode paint is the behaviour before §2c.14: a name-only scene.
    if (askConfig().mode === "paint") {
      return null;
    }
    const p = purposeKnown(ref);
    return p.known ? p.text : null;
  }

  async function setPicture(key: string, rec: PictureRecord) {
    const before = describePicture(pictures.get(key));
    await pictures.set(key, rec);
    // State changes are logged without the group, its name or the purpose.
    if (describePicture(rec) !== before) {
      log.info(`${tag} a group's picture is ${describePicture(rec)}`);
    }
  }

  async function accept(key: string, reason: PictureReason, purpose?: string) {
    const prev = pictures.get(key);
    await setPicture(key, {
      state: "accepted",
      since: clock.now(),
      reason,
      ...(purpose ? { purpose } : prev?.purpose ? { purpose: prev.purpose } : {}),
    });
  }

  // First sight of a group with no avatar (called from adoptNew).
  async function decideFirstSight(ref: TargetRef, key: string) {
    if (pictures.get(key)) {
      // Decided before first sight (an operator or member declared it): kept.
      return;
    }
    const ask = askConfig();
    if (ask.mode === "paint") {
      await accept(key, "ask-mode-paint");
    } else if ((inputs?.pluginConfig ?? deps.config).targets[ref.idLower]?.base === "generate") {
      await accept(key, "operator-config");
    } else if (purposeKnown(ref).known) {
      await accept(key, "purpose-known");
    } else {
      await setPicture(key, { state: "pending", since: clock.now() });
    }
  }

  // Each pass (and each group-memory event): a pending group whose purpose became known
  // paints; ask.mode paint releases pending and asked groups; an unanswered ask expires.
  // Returns whether anything was accepted (the caller rebuilds).
  async function sweepPictures(only?: TargetRef): Promise<boolean> {
    if (!pictures.loaded()) {
      return false;
    }
    const ask = askConfig();
    let accepted = false;
    for (const t of only ? [{ ref: only }] : targets.values()) {
      if (t.ref.kind !== "group" || !driven(t.ref)) {
        continue;
      }
      const key = pictureKey(t.ref);
      const rec = pictures.get(key);
      if (!rec || rec.state === "accepted" || rec.state === "declined") {
        continue;
      }
      if (ask.mode === "paint") {
        await accept(key, "ask-mode-paint");
        accepted = true;
      } else if (rec.state === "pending" && purposeKnown(t.ref).known) {
        await accept(key, "purpose-known");
        accepted = true;
      } else if (
        rec.state === "asked" &&
        clock.now() - (rec.askedAt ?? rec.since) >= ask.expireMs
      ) {
        await setPicture(key, {
          ...rec,
          state: "declined",
          since: clock.now(),
          reason: "no-answer",
        });
      }
    }
    if (accepted && inputs) {
      view = makeView(inputs);
    }
    return accepted;
  }

  // Accepted groups are painted now: new view, assets, scenes, then the queue.
  async function releasePictures(keys: string[]) {
    if (!inputs || role !== "writer" || !running) {
      return;
    }
    view = makeView(inputs);
    scheduleScenes();
    await rebuild("picture accepted");
    for (const k of keys) {
      if (targets.has(k)) {
        markDirty(k);
      }
    }
  }

  // The group target a session key is the own session of, if any: exactly the provider's
  // session for that group, of this agent. Direct chats, threads, other agents' sessions
  // and other channels never match.
  function ownGroupOf(sessionKey: string | undefined): { k: string; ref: TargetRef } | null {
    if (!sessionKey) {
      return null;
    }
    const ref = provider.targetForSessionKey(sessionKey);
    if (!ref || ref.kind !== "group" || !driven(ref)) {
      return null;
    }
    const own = provider.sessionKeyFor(ref);
    if (!own || own.toLowerCase() !== sessionKey.toLowerCase()) {
      return null;
    }
    const k = targetKey(ref);
    return targets.has(k) ? { k, ref } : null;
  }

  // ---------------- written scenes (§2c.11) ----------------

  // The scene the agent wrote for this base key at this generation, if it was accepted.
  function writtenScene(key: string, generation: number): string | null {
    // A group accepted with a purpose but no name yet is written under "" (§2c.14).
    const rec = scenes.record(key, scenes.name(key) ?? "", generation);
    return rec?.source === "writer" && rec.scene ? rec.scene : null;
  }

  // A target whose scene is being written: its image waits for it, so one new group makes
  // one picture, not a motif picture first and the written one after.
  function scenePending(key: string): boolean {
    return sceneQueue.has(key);
  }

  type SceneCandidate = { key: string; ref: TargetRef; name: string; generation: number };

  // Which group targets need the writer now: a name came from the new-group event, no
  // outcome exists for (name, generation) yet, the adoption check is done and the group
  // is not on its own artwork (§2c.8: then the writer is not called).
  function sceneCandidates(): SceneCandidate[] {
    const pw = deps.config.imageGen?.promptWriter;
    if (!view || !scenesLoaded || !pw?.enabled || !deps.sceneWriter) {
      return [];
    }
    if (images.state === "unconfigured") {
      return [];
    }
    const out: SceneCandidate[] = [];
    for (const t of targets.values()) {
      if (t.ref.kind !== "group" || !driven(t.ref)) {
        continue;
      }
      const key = view.imageWant(t.ref).key;
      // §2c.14: the writer is not called until the target is accepted or its purpose known.
      if (awaitingAdoption(t) || view.adoptedFor(t.ref) || pictureHeld(t)) {
        continue;
      }
      // A group accepted with a purpose is written even before its name is known.
      const name = scenes.name(key) ?? (pictures.get(key)?.state === "accepted" ? "" : null);
      if (name === null || (!name && !writerPurpose(t.ref, key))) {
        continue;
      }
      const generation = images.generation(key);
      if (scenes.record(key, name, generation)) {
        continue;
      }
      out.push({ key, ref: t.ref, name, generation });
    }
    return out;
  }

  async function writeOne(c: SceneCandidate): Promise<SceneRecord> {
    const pw = deps.config.imageGen!.promptWriter;
    const base = { name: c.name, generation: c.generation, at: clock.now() };
    // Boundary: names and memory never leave the box in a prompt.
    if (!imageGenIsPrivate(deps.config.imageGen)) {
      return { ...base, source: "motif", why: "imageGen is not loopback or private" };
    }
    let timer: unknown = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = clock.setTimeout(() => resolve("timeout"), pw.timeoutMs);
    });
    // §2c.14: the group's purpose is the first snippet, ahead of memory search, behind the
    // same private-backend boundary (checked above).
    const purpose = writerPurpose(c.ref, c.key);
    try {
      const out = await Promise.race([
        deps.sceneWriter!.write({
          name: c.name,
          memory: pw.memory,
          ...(purpose ? { purpose } : {}),
          ...(pw.model ? { model: pw.model } : {}),
          timeoutMs: pw.timeoutMs,
        }),
        timeout,
      ]);
      if (out === "timeout") {
        return { ...base, source: "motif", why: "the writer timed out" };
      }
      const v = validateScene(out, c.name);
      return v.ok
        ? { ...base, source: "writer", scene: v.scene }
        : { ...base, source: "motif", why: `rejected (${v.reason})` };
    } catch {
      return { ...base, source: "motif", why: "the writer failed" };
    } finally {
      clock.clearTimeout(timer);
    }
  }

  // Runs the writer for every candidate, one at a time, then refreshes the inputs so the
  // image is made with the new scene. Never blocks a pass.
  function scheduleScenes() {
    if (role !== "writer" || !running) {
      return;
    }
    const candidates = sceneCandidates();
    for (const c of candidates) {
      sceneQueue.add(c.key);
    }
    if (sceneRun || candidates.length === 0) {
      return;
    }
    sceneRun = (async () => {
      let wrote = false;
      const done = new Set<string>();
      for (;;) {
        const next = sceneCandidates().find((c) => sceneQueue.has(c.key));
        if (!next || !running) {
          break;
        }
        const rec = await writeOne(next);
        // The inputs may have moved on (rename, regenerate) while the writer ran: then the
        // target stays queued and is written again for its new inputs.
        if (
          (scenes.name(next.key) ?? "") === next.name &&
          images.generation(next.key) === next.generation
        ) {
          sceneQueue.delete(next.key);
          scenes.setRecord(next.key, rec);
          wrote = true;
          done.add(next.key);
          // Scenes are never logged; only the outcome is.
          log.info(
            `${tag} scene for a new group: ${rec.source === "writer" ? "written" : `motif (${rec.why})`}`,
          );
        }
      }
      // Anything still queued that no longer needs the writer (adopted meanwhile, removed,
      // or stopped) is released, so its image is not held back.
      const still = new Set(sceneCandidates().map((c) => c.key));
      for (const k of [...sceneQueue]) {
        if (!still.has(k) || !running) {
          sceneQueue.delete(k);
        }
      }
      if (wrote) {
        await scenes
          .save()
          .catch((err) =>
            log.error(`${tag} scene write failed: ${(err as Error)?.message ?? err}`),
          );
      }
      // The image held back while the scene was written is made now, with the written
      // scene or the motif one; the fingerprint alone would miss a motif fallback.
      if (running && role === "writer" && inputs && done.size > 0) {
        view = makeView(inputs);
        await rebuild("scene written");
        for (const [k, t] of targets) {
          if (done.has(view.imageWant(t.ref).key)) {
            markDirty(k);
          }
        }
      }
    })()
      .catch((err) => log.error(`${tag} scene writer: ${(err as Error)?.message ?? err}`))
      .finally(() => {
        sceneRun = null;
        // Queued while this run was finishing: start the next one.
        if (sceneQueue.size > 0) {
          scheduleScenes();
        }
      });
  }

  // `/badge status` shows the scene (§2c.11): what the image prompt is built from.
  function sceneSummary(ref: TargetRef): { source: string; text: string; why?: string } | null {
    if (!view || images.state === "unconfigured" || view.baseLocked(ref)) {
      return null;
    }
    const want = view.imageWant(ref);
    if (want.style.prompt) {
      return { source: "steering", text: want.style.prompt };
    }
    if (want.style.scene) {
      return { source: "writer", text: want.style.scene };
    }
    const rec = scenes.record(want.key, scenes.name(want.key) ?? "", want.generation);
    const motif = isMotif(want.style.motif) ? want.style.motif : want.target.params.motif;
    const palette = want.style.palette ?? want.target.params.palette;
    return {
      source: scenePending(want.key) ? "pending" : "motif",
      text: `${MOTIF_SCENES[motif]}, in ${palette} colours`,
      ...(rec?.why ? { why: rec.why } : {}),
    };
  }

  // ---------------- adoption (§2c.8) ----------------

  // A group target whose current avatar has not been looked at yet. Until it has, it is
  // never painted: painting first would destroy the artwork we are meant to keep.
  function awaitingAdoption(t: TargetInfo): boolean {
    return t.ref.kind === "group" && Boolean(view) && !adopted.seen(view!.imageWant(t.ref).key);
  }

  // First sight: capture the avatar each new group target shows, once. A target we have
  // already painted, one with no avatar, or one showing our own mark (stamp or pixels,
  // §2c.9) gets nothing adopted: it keeps the base we last applied, or a generated one.
  // Transient read failures are retried on later passes.
  async function adoptNew() {
    if (role !== "writer" || !view) {
      return;
    }
    let changed = false;
    for (const [k, t] of targets) {
      if (!driven(t.ref) || !awaitingAdoption(t)) {
        continue;
      }
      const key = view.imageWant(t.ref).key;
      // §2c.9: a prior-applied record means the target shows our mark: never adopted.
      if (applied.targets[k] || status.inflight[k]) {
        await adopted.markSeen(key, "ours");
        continue;
      }
      if (!provider.currentAvatar) {
        await adopted.markSeen(key, "unsupported");
        continue;
      }
      const r = await provider.resolve(t.ref, { minRefreshMs: T.listTargetsMinRefreshMs });
      let res: Awaited<ReturnType<NonNullable<BadgeProvider["currentAvatar"]>>>;
      if (!r.ok) {
        res = { kind: "retry", message: "target not resolvable yet" };
      } else {
        try {
          res = await provider.currentAvatar({ ref: t.ref, realId: r.realId });
        } catch (err) {
          res = { kind: "retry", message: String((err as Error)?.message ?? err) };
        }
      }
      if (res.kind === "retry") {
        const n = (adoptAttempts.get(key) ?? 0) + 1;
        adoptAttempts.set(key, n);
        if (n >= L.maxAttempts) {
          log.warn(
            `${tag} a target's avatar could not be read ${n} times; it gets a generated base`,
          );
          await adopted.markSeen(key, "unsupported");
          changed = true;
        }
        continue;
      }
      adoptAttempts.delete(key);
      if (res.kind === "none" || res.kind === "unsupported") {
        await adopted.markSeen(key, res.kind === "none" ? "no-avatar" : "unsupported");
        if (res.kind === "none" && t.ref.kind === "group") {
          await decideFirstSight(t.ref, key);
        }
      } else if (isStamped(res.bytes)) {
        await adopted.markSeen(key, "ours");
      } else {
        const rec = await adopted.adopt(key, res.bytes);
        if (rec.sha) {
          log.info(`${tag} adopted a group's own avatar as its base`);
        }
      }
      changed = true;
    }
    if (changed && inputs) {
      view = makeView(inputs);
    }
  }

  // ---------------- layer 2: reconcile ----------------

  function noteNotices(d: OkDesired, k: string) {
    if (d.mark.kind === "unknown") {
      const n = (status.notices.unavailableModels[d.model] ??= {
        firstSeen: clock.now(),
        targets: [],
      });
      if (!n.targets.includes(k)) {
        n.targets.push(k);
      }
      once(`unavailable:${d.model}`, 1, () =>
        log.warn(
          `${tag} model ${d.model} is not available; a target showing a picture keeps it (see notices.withheld)`,
        ),
      );
    } else if (d.mark.kind === "auto") {
      status.notices.unmatchedModels[d.model] ??= {
        letter: d.mark.mark.letter,
        color: d.mark.mark.color,
        firstSeen: clock.now(),
      };
    }
  }

  function park(k: string, hash: string, reason: string, message: string) {
    // A parked request is over; a later explicit request starts a new one.
    requests.delete(k);
    forced.delete(k);
    status.parked[k] = {
      hash,
      reason,
      message: redact(message),
      since: clock.now(),
      attempts: errorAttempts.get(k)?.n ?? 0,
    };
    errorAttempts.delete(k);
    ioStreak.delete(k);
    const i = queue.indexOf(k);
    if (i !== -1) {
      queue.splice(i, 1);
    }
    once(`park:${k}`, `${reason}:${hash}`, () =>
      log.warn(`${tag} target parked (${reason}): ${redact(message)}`),
    );
  }

  // Whether a target shows a picture now. Only a target known to have none (first seen
  // with no avatar and never painted by us) counts as bare; anything unknown counts as
  // showing one, so the unknown mark is never painted over a picture we cannot see.
  function showsPicture(k: string, t: TargetInfo): boolean {
    const rec = applied.targets[k];
    if (rec?.hash || rec?.base || status.inflight[k]) {
      return true;
    }
    if (t.ref.kind === "profile") {
      // The profile's picture cannot be read; it is assumed to exist.
      return true;
    }
    const seen = view ? adopted.record(view.imageWant(t.ref).key) : null;
    return seen?.none !== "no-avatar";
  }

  function publishMode(t: TargetInfo): PublishMode {
    return (
      (inputs?.pluginConfig ?? deps.config).targets[targetIdOfRef(t.ref)]?.publish ??
      deps.defaultPublish ??
      "request"
    );
  }

  function publishDecision(k: string, t: TargetInfo, d: OkDesired): PublishDecision {
    return publicationDecision({
      requested: requests.has(k),
      mode: publishMode(t),
      showsPicture: showsPicture(k, t),
      unknownMark: d.mark.kind === "unknown",
    });
  }

  // The desired state is recorded in status; the provider is not written. An explicit
  // request that is blocked (unknown model over a picture) is consumed, not deferred.
  function withhold(
    k: string,
    d: OkDesired,
    why: Extract<PublishDecision, { publish: false }>["why"],
  ) {
    const prev = status.notices.withheld[k];
    status.notices.withheld[k] = {
      why,
      message: WITHHELD_TEXT[why],
      since: prev?.why === why ? prev.since : clock.now(),
      desired: d.mark.label,
      model: d.model,
    };
    delete status.waiting[k];
    if (why === "unknown-model") {
      requests.delete(k);
      forced.delete(k);
      once(`withheld:${k}`, `${why}:${d.model}`, () =>
        log.warn(`${tag} a target keeps its picture: model ${d.model} has no mark (unknown)`),
      );
    }
  }

  async function evaluate(
    k: string,
  ): Promise<{ action: "skip"; why: string } | { action: "send"; d: OkDesired; t: TargetInfo }> {
    const t = targets.get(k);
    if (!t || !view || !cache) {
      return { action: "skip", why: "unknown-target" };
    }
    if (inputsBroken.length) {
      return { action: "skip", why: "inputs-broken" };
    }
    if (!driven(t.ref)) {
      return { action: "skip", why: "not-driven" };
    }
    if (awaitingAdoption(t)) {
      status.waiting[k] = {
        reason: "waiting-for-adoption",
        since: status.waiting[k]?.since ?? clock.now(),
      };
      return { action: "skip", why: "waiting-for-adoption" };
    }
    // §2c.14: nothing is painted until the group's picture is accepted.
    if (pictureHeld(t)) {
      status.waiting[k] = {
        reason: "waiting-for-picture",
        since: status.waiting[k]?.since ?? clock.now(),
      };
      return { action: "skip", why: "waiting-for-picture" };
    }
    const d = view.desired(t.ref, t.sessionKey);
    if (!d.ok) {
      if (d.class === "waiting-for-image") {
        status.waiting[k] = {
          reason: "waiting-for-image",
          since: status.waiting[k]?.since ?? clock.now(),
        };
        return { action: "skip", why: "waiting-for-image" };
      }
      return { action: "skip", why: "config" };
    }
    noteNotices(d, k);
    const parked = status.parked[k];
    if (parked) {
      if (parked.hash === d.hash) {
        return { action: "skip", why: "parked" };
      }
      delete status.parked[k];
      errorAttempts.delete(k);
    }
    if (applied.targets[k]?.hash === d.hash && !forced.has(k)) {
      delete status.waiting[k];
      delete status.notices.withheld[k];
      requests.delete(k);
      return { action: "skip", why: "converged" };
    }
    // Items 1 and 4: whether this desired state may be published at all.
    const decision = publishDecision(k, t, d);
    if (!decision.publish) {
      withhold(k, d, decision.why);
      return { action: "skip", why: decision.why };
    }
    delete status.notices.withheld[k];
    if (t.canEdit === false) {
      park(
        k,
        d.hash,
        "permission",
        "the account cannot edit this target's avatar (only admins can)",
      );
      return { action: "skip", why: "parked" };
    }
    // The apply path never renders (standalone O2): a missing asset waits for a rebuild.
    if (!(await cache.has(d.hash))) {
      status.waiting[k] = {
        reason: "waiting-for-asset",
        since: status.waiting[k]?.since ?? clock.now(),
      };
      return { action: "skip", why: "waiting-for-asset" };
    }
    delete status.waiting[k];
    return { action: "send", d, t };
  }

  async function reconcileAll(reason: string) {
    if (!view) {
      return;
    }
    bump(`pass:${reason}`);
    for (const k of targets.keys()) {
      if ((await evaluate(k)).action === "send") {
        enqueue(k);
      }
    }
    await persist({ applied: true });
    schedulePump();
  }

  // ---------------- queue ----------------

  function enqueue(k: string, opts: { head?: boolean } = {}) {
    if (queue.includes(k)) {
      return;
    }
    if (opts.head) {
      queue.unshift(k);
    } else {
      queue.push(k);
    }
  }

  function markDirty(k: string) {
    if (!running) {
      return;
    }
    const prev = debounce.get(k);
    if (prev) {
      clock.clearTimeout(prev);
    }
    debounce.set(
      k,
      clock.setTimeout(() => {
        debounce.delete(k);
        enqueue(k);
        schedulePump();
      }, T.debounceMs),
    );
  }

  function schedulePump() {
    if (!running || role !== "writer" || pumpTimer || currentSend || queue.length === 0) {
      return;
    }
    const now = clock.now();
    const wait = Math.max(0, pausedUntil - now, lastSendAt + T.queueSpacingMs - now);
    pumpTimer = clock.setTimeout(() => {
      pumpTimer = null;
      return pump().catch((err) => log.error(`${tag} queue: ${(err as Error)?.message ?? err}`));
    }, wait);
  }

  function pauseQueue(reason: string, ms: number) {
    pausedUntil = Math.max(pausedUntil, clock.now() + ms);
    pauseReason = reason;
    once("pause", `${reason}:${consecutivePauses}`, () =>
      log.warn(`${tag} queue paused (${reason}) for ${Math.round(ms / 1000)} s`),
    );
  }

  function backoffMs(hintMs?: number) {
    const computed = Math.min(
      T.rateLimitBaseMs * 2 ** Math.max(0, consecutivePauses - 1),
      T.rateLimitMaxBackoffMs,
    );
    return Math.max(hintMs ?? 0, Math.round(computed * (1 + 0.1 * random())));
  }

  // Item 6: when the write budget allows the next write. Write times of the rolling
  // window are kept; the oldest one leaving the window frees a slot.
  function budgetWaitMs(now: number): number {
    while (writeTimes.length && writeTimes[0]! <= now - T.writeWindowMs) {
      writeTimes.shift();
    }
    return writeTimes.length < L.writeBudget ? 0 : writeTimes[0]! + T.writeWindowMs - now;
  }

  // Item 6: a target written less than a cooldown ago waits; it stays queued once, so
  // every request inside the cooldown coalesces into one write of the latest state.
  function cooldownWaitMs(k: string, now: number): number {
    const last = lastWriteAt.get(k);
    return last === undefined ? 0 : Math.max(0, last + T.targetCooldownMs - now);
  }

  function holdUntil(k: string, at: number) {
    if (delayed.has(k)) {
      return;
    }
    delayed.add(k);
    timers.push(
      clock.setTimeout(() => {
        delayed.delete(k);
        enqueue(k);
        schedulePump();
      }, at - clock.now()),
    );
  }

  async function pump() {
    if (!running || role !== "writer" || currentSend) {
      return;
    }
    const now = clock.now();
    if (now < pausedUntil || now < lastSendAt + T.queueSpacingMs) {
      schedulePump();
      return;
    }
    if (queue.length === 0) {
      delete status.pacing;
      return;
    }
    const budget = budgetWaitMs(now);
    if (budget > 0) {
      status.pacing = { reason: "write-budget", until: now + budget, queued: queue.length };
      if (!budgetTimer) {
        budgetTimer = clock.setTimeout(() => {
          budgetTimer = null;
          schedulePump();
        }, budget);
        timers.push(budgetTimer);
      }
      return;
    }
    delete status.pacing;
    const k = queue.shift();
    if (k === undefined) {
      return;
    }
    const cool = cooldownWaitMs(k, now);
    if (cool > 0) {
      bump("cooldown-coalesced");
      holdUntil(k, now + cool);
      schedulePump();
      return;
    }
    const nextAt = errorAttempts.get(k)?.nextAt ?? 0;
    if (now < nextAt) {
      holdUntil(k, nextAt);
      schedulePump();
      return;
    }
    if (captchaProbe) {
      bump("captchaProbe");
    }
    currentSend = sendOne(k).catch((err) =>
      log.error(`${tag} send: ${(err as Error)?.message ?? err}`),
    );
    try {
      await currentSend;
    } finally {
      currentSend = null;
      await persist({ applied: true });
      schedulePump();
    }
  }

  async function sendOne(k: string) {
    if (!(await lease.stillMine())) {
      becomeStandby();
      return;
    }
    const e = await evaluate(k);
    if (e.action !== "send" || !cache) {
      return;
    }
    const { d, t } = e;
    const r = await provider.resolve(t.ref, { minRefreshMs: T.listTargetsMinRefreshMs });
    if (!r.ok) {
      await handleResult(k, d, r.result);
      return;
    }
    // In-flight is recorded atomically before the send: it protects the asset from
    // pruning across a crash between the send and the applied write (standalone RC2).
    status.inflight[k] = { hash: d.hash, since: clock.now(), base: appliedBaseOf(d) };
    await persist();

    lastSendAt = clock.now();
    lastWriteAt.set(k, lastSendAt);
    writeTimes.push(lastSendAt);
    bump("send");
    let result: ApplyResult;
    try {
      result = await provider.apply({ ref: t.ref, realId: r.realId }, cache.pngPath(d.hash));
    } catch (err) {
      result = { kind: "error", message: String((err as Error)?.message ?? err) };
    }
    const before = applied.targets[k]?.base;
    await handleResult(k, d, result);
    delete status.inflight[k];
    // §2c.3: once a new image base is applied, the one it replaced goes (if nothing else
    // shows it and no live target wants it).
    const after = applied.targets[k]?.base;
    if (before?.kind === "raster" && (after?.kind !== "raster" || after.sha !== before.sha)) {
      await pruneBases([...targets.values()].map((x) => x.ref));
    }
  }

  function recordApplied(k: string, d: OkDesired) {
    requests.delete(k);
    forced.delete(k);
    applied.targets[k] = {
      hash: d.hash,
      appliedAt: clock.now(),
      model: d.model,
      mark: d.mark.label,
      base: appliedBaseOf(d),
    };
    delete status.parked[k];
    errorAttempts.delete(k);
    ioStreak.delete(k);
    for (const s of ioStreak.values()) {
      s.othersOk = true;
    }
  }

  function clearConfigFromAvatar() {
    if (configFromAvatar) {
      configFromAvatar = false;
      setHealth("config", null);
    }
  }

  async function handleResult(k: string, d: OkDesired, r: ApplyResult) {
    switch (r.kind) {
      case "ok":
        recordApplied(k, d);
        consecutivePauses = 0;
        captchaPauseMs = 0;
        captchaProbe = false;
        setHealth("captcha", null);
        setHealth("daemon", null);
        setHealth("providerIo", null);
        clearConfigFromAvatar();
        return;

      case "ok-rate-limited":
        recordApplied(k, d);
        captchaProbe = false;
        setHealth("captcha", null);
        clearConfigFromAvatar();
        consecutivePauses++;
        pauseQueue("rate-limit", backoffMs(r.retryAfterMs));
        return;

      case "rate-limit-uncommitted":
        consecutivePauses++;
        enqueue(k, { head: true });
        pauseQueue("rate-limit", backoffMs(r.retryAfterMs));
        return;

      case "captcha": {
        if (r.committed) {
          recordApplied(k, d);
        } else {
          enqueue(k, { head: true });
        }
        // First pause: max(hint, captchaMinPauseMs). Each repeat doubles, capped at
        // captchaMaxPauseMs; a server hint is a floor for the current pause only.
        const doubled = captchaPauseMs
          ? Math.min(captchaPauseMs * 2, T.captchaMaxPauseMs)
          : T.captchaMinPauseMs;
        const ms = Math.max(r.retryAfterMs ?? 0, doubled);
        captchaPauseMs = ms;
        captchaProbe = true;
        const since =
          (status.health.captcha as { since?: number } | undefined)?.since ?? clock.now();
        status.health.captcha = {
          since,
          retryAfterSeconds: r.retryAfterMs ? Math.round(r.retryAfterMs / 1000) : null,
          pausedUntil: clock.now() + ms,
          action: "solve the provider's challenge for this account, then /badge repaint",
          probeAfterPause: true,
        };
        once("captcha", since, () =>
          log.error(
            `${tag} the provider requires a challenge (captcha) for this account; avatar updates paused`,
          ),
        );
        pauseQueue("captcha", ms);
        return;
      }

      case "pause": {
        consecutivePauses++;
        if (r.reason === "daemon-down") {
          setHealth("daemon", "unreachable");
        } else {
          setHealth("providerIo", "provider-side I/O failures; queue paused");
        }
        pauseQueue(r.reason, backoffMs(r.retryAfterMs));
        if (r.reason !== "provider-io") {
          enqueue(k, { head: true });
          return;
        }
        // Retry at the head once; after that let other targets go first, so a
        // target-specific failure cannot block the queue and is told apart from an outage.
        const s = ioStreak.get(k) ?? { n: 0, othersOk: false };
        s.n++;
        ioStreak.set(k, s);
        if (!r.neverPark && s.n >= L.ioErrorParkThreshold && s.othersOk) {
          park(
            k,
            d.hash,
            "error",
            `${s.n} consecutive provider-side failures on this target while others succeeded`,
          );
          return;
        }
        enqueue(k, { head: s.n === 1 });
        return;
      }

      case "permanent":
        if (r.reason === "not-found") {
          // Removed (§3.3); if the provider lists it again it comes back as a new target.
          await removeTarget(k, "not found on apply");
          void rebuild("target removed");
          return;
        }
        park(k, d.hash, r.reason, r.message);
        return;

      case "config":
        if (r.source === "avatar") {
          configFromAvatar = true;
        }
        setHealth("config", r.message);
        enqueue(k, { head: true });
        pauseQueue("config", T.reconcileIntervalMs);
        return;

      default: {
        const ea = errorAttempts.get(k) ?? { n: 0, nextAt: 0 };
        ea.n++;
        ea.nextAt =
          clock.now() + Math.round(T.errorBackoffBaseMs * 2 ** (ea.n - 1) * (1 + 0.1 * random()));
        errorAttempts.set(k, ea);
        if (ea.n >= L.maxAttempts) {
          park(k, d.hash, "error", r.message);
        } else {
          log.warn(`${tag} apply error (attempt ${ea.n}/${L.maxAttempts}): ${redact(r.message)}`);
          enqueue(k);
        }
      }
    }
  }

  // ---------------- triggers (ARCH §5.2, closed set) ----------------

  // Store/input watchers: one stat per watched path; read and diff only on change. This
  // is the fallback for the events freeclaw does not emit to plugins (model swaps,
  // models.json changes, input edits).
  async function watchTick() {
    if (!running || role !== "writer") {
      return;
    }
    bump("watch");
    let changed = nudged.size > 0;
    nudged.clear();
    for (const p of watchedPaths()) {
      const s = await statKey(p);
      if (stats.get(p) !== s) {
        changed = true;
        stats.set(p, s);
      }
    }
    if (!changed) {
      return;
    }

    const prevView = view;
    const wasBroken = inputsBroken.length > 0;
    await loadInputs();
    if (inputsBroken.length) {
      return;
    }
    const prevKeys = new Set(targets.keys());
    targets = targetsFromStore();
    await recordStats();
    const fresh = [...targets].filter(([k]) => !prevKeys.has(k)).map(([, t]) => t.ref);
    if (fresh.length) {
      // §2c.11 migration: a target first seen here (created while the badge was down, or
      // named before the provider listed it) drops its raw-id scene entry now, before the
      // writer is scheduled, not at the next periodic pass.
      if (
        scenesLoaded &&
        dropMiskeyedScenes(fresh.filter((r) => r.kind === "group").map((r) => r.idLower))
      ) {
        await scenes.save();
      }
      await adoptNew();
      scheduleScenes();
    }

    const refs = liveRefs();
    const fp = view!.fingerprint(refs);
    const prevFp = prevView?.fingerprint(refs) ?? null;
    const availChanged =
      prevView !== null &&
      [...prevView.available].toSorted().join("\n") !== [...view!.available].toSorted().join("\n");
    const defaultChanged = prevView !== null && prevView.defaultModel !== view!.defaultModel;

    // Item c: one tick coalesces every trigger it saw (catalogue, inputs, session switch,
    // new target) into one set of targets to re-evaluate, each evaluated once. The
    // publication policy then decides whether anything is written; with the shipped
    // default a background trigger only records the desired state.
    const dirty = new Set<string>();
    if (fp !== prevFp || defaultChanged || wasBroken) {
      bump(availChanged ? "models-available-change" : "inputs-change");
      for (const k of targets.keys()) {
        dirty.add(k);
      }
    }
    for (const [k, t] of targets) {
      if (!t.sessionKey) {
        continue;
      }
      const snap = overrideSnapshot(inputs!.store[t.sessionKey]);
      const prev = snapshots.get(t.sessionKey);
      snapshots.set(t.sessionKey, snap);
      if (!prevKeys.has(k)) {
        bump("target-create");
        dirty.add(k);
      } else if (prev !== undefined && prev !== snap) {
        bump("session-model-change");
        dirty.add(k);
      }
    }
    if (dirty.size === 0) {
      return;
    }
    // Item 5: only the assets these desired states need; the full sweep is startup's.
    await rebuild(availChanged ? "available models changed" : "inputs changed");
    for (const k of dirty) {
      markDirty(k);
    }
  }

  async function fullPass(reason: string) {
    // §2c.4: a probe that failed is retried with backoff on each pass; when it comes up,
    // bases upgrade on this pass, without a restart.
    if (await images.probeIfDue()) {
      log.info(`${tag} image generator is up; upgrading bases`);
    }
    status.health.imageGen = images.state;
    const watchedStoreStat = stats.get(P.sessionsStore);
    const watchedSnaps = new Map(snapshots);
    await loadInputs();
    targets = targetsFromStore();
    await refreshProviderTargets();
    targets = targetsFromStore();
    if (
      scenesLoaded &&
      role === "writer" &&
      dropMiskeyedScenes([...targets.values()].map((t) => t.ref.idLower))
    ) {
      await scenes.save();
    }

    // Watcher health: the store's stat is unchanged since the watcher last looked, yet an
    // override differs from what it recorded. Only a watcher fault explains that.
    if (
      reason === "periodic" &&
      watchedStoreStat !== undefined &&
      (await statKey(P.sessionsStore)) === watchedStoreStat
    ) {
      for (const [sk, snap] of watchedSnaps) {
        if (overrideSnapshot(inputs!.store[sk]) !== snap) {
          status.health.watcherMisses =
            ((status.health.watcherMisses as number | undefined) ?? 0) + 1;
          once("watcherMiss", 1, () =>
            log.warn(
              `${tag} sessions store changed without the watcher noticing; check the store path`,
            ),
          );
          break;
        }
      }
    }

    for (const t of targets.values()) {
      if (t.sessionKey) {
        snapshots.set(t.sessionKey, overrideSnapshot(inputs!.store[t.sessionKey]));
      }
    }
    await recordStats();
    await adoptNew();
    await sweepPictures();
    scheduleScenes();
    // Item 5: startup (process start or lease takeover) is the one full sweep: generate
    // for newly available models, prune for gone ones. Every other pass (periodic,
    // operator, regenerate, restore) only builds what the targets' desired states are
    // missing, so it can repair a missing asset or picture but never mass-renders.
    await rebuild(reason, reason === "startup" ? "sweep" : "targets");
    await reconcileAll(reason);
  }

  // ---------------- writer role ----------------

  function becomeStandby() {
    if (role === "standby") {
      return;
    }
    role = "standby";
    queue.length = 0;
    once("role", "standby", () =>
      log.warn(
        `${tag} standby: another instance holds the writer lease (pid ${holder?.pid ?? "?"})`,
      ),
    );
  }

  async function tryLease(): Promise<"acquired" | "held" | "standby"> {
    try {
      const r = await lease.acquire();
      holder = r.holder;
      if (r.held) {
        delete status.health.duplicateGateway;
        if (role !== "writer") {
          await loadPersisted();
          role = "writer";
          logged.delete("role");
          log.info(`${tag} writer lease acquired`);
          return "acquired";
        }
        return "held";
      }
      if (holder?.host === hostname) {
        status.health.duplicateGateway = {
          holderPid: holder.pid,
          since:
            (status.health.duplicateGateway as { since?: number } | undefined)?.since ??
            clock.now(),
        };
      }
      becomeStandby();
      return "standby";
    } catch (err) {
      setHealth("lease", String((err as Error)?.message ?? err));
      becomeStandby();
      return "standby";
    }
  }

  function every(ms: number, fn: () => Promise<void>) {
    const loop = () => {
      if (!running) {
        return;
      }
      timers.push(
        clock.setTimeout(async () => {
          try {
            await fn();
          } catch (err) {
            log.error(`${tag} ${(err as Error)?.message ?? err}`);
          }
          loop();
        }, ms),
      );
    };
    loop();
  }

  async function writerOnly<R>(fn: () => Promise<R>): Promise<R | { ok: false; message: string }> {
    if (role !== "writer") {
      return {
        ok: false,
        message: role === "standby" ? "this instance is in standby" : `writer is ${role}`,
      };
    }
    return fn();
  }

  const api = {
    instanceId,
    provider,

    async start() {
      if (started) {
        return;
      }
      started = true;
      running = true;
      const providerError = provider.configError();
      const errors = [...(deps.validationErrors ?? []), ...(providerError ? [providerError] : [])];
      if (errors.length) {
        role = "idle";
        setHealth("config", errors.join("; "));
        return;
      }
      if (!deps.renderer) {
        role = "idle";
        setHealth("renderer", "renderer-missing: install rsvg-convert (librsvg) or ImageMagick");
        return;
      }
      const state = await images.probe();
      status.health.imageGen = state;
      if ((await tryLease()) !== "standby") {
        await fullPass("startup");
      }
      every(T.watchMs, watchTick);
      every(T.reconcileIntervalMs, async () => {
        const l = await tryLease();
        if (l !== "standby") {
          await fullPass(l === "acquired" ? "startup" : "periodic");
        }
      });
      every(T.leaseHeartbeatMs, async () => {
        if ((await tryLease()) === "acquired") {
          await fullPass("startup");
        }
      });
    },

    // ARCH §3.4: turn off. The writer stops; nothing is repainted back.
    async stop(opts: { releaseLease?: boolean } = {}) {
      running = false;
      for (const h of timers) {
        clock.clearTimeout(h);
      }
      timers = [];
      for (const h of debounce.values()) {
        clock.clearTimeout(h);
      }
      debounce.clear();
      if (pumpTimer) {
        clock.clearTimeout(pumpTimer);
      }
      pumpTimer = null;
      budgetTimer = null;
      delayed.clear();
      queue.length = 0;
      if (currentSend) {
        const pending = currentSend;
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            const h = clock.setTimeout(resolve, T.rpcTimeoutMs);
            void pending.finally(() => clock.clearTimeout(h));
          }),
        ]);
      }
      await writeChain;
      if (opts.releaseLease !== false && role === "writer") {
        await lease.release().catch(() => {});
      }
      role = "stopped";
    },

    // A plugin event saw a session start; check the inputs on the next tick (T2).
    nudge(sessionKey: string) {
      if (provider.targetForSessionKey(sessionKey)) {
        nudged.add(sessionKey);
      }
    },

    // ARCH §2c.11: group memory's new-group event (created or renamed) names a group.
    // The name is kept per target; a new name means new writer inputs. `groupId` is the
    // event's id as group memory sends it (Signal: "group:<id>") or the bare target id;
    // the provider normalises it to the target id the seed and scenes are keyed by.
    async groupNamed(groupId: string, name: string) {
      const clean = name.replace(/[\r\n]+/g, " ").trim();
      if (!clean) {
        return { ok: false as const, message: "no name" };
      }
      const ref: TargetRef | null = provider.groupRefForEventId
        ? provider.groupRefForEventId(groupId)
        : { kind: "group", idLower: groupId.trim().toLowerCase() };
      if (!ref || ref.kind !== "group" || !ref.idLower) {
        return { ok: false as const, message: "no group id" };
      }
      if (!driven(ref)) {
        return { ok: false as const, message: notDrivenOr(targetKey(ref)) };
      }
      const key = seedFor(provider.id, ref.idLower);
      const changed = scenes.setName(key, clean, { loaded: scenesLoaded && role === "writer" });
      if (changed && scenesLoaded && role === "writer") {
        await scenes.save();
      }
      // A brand-new group may not be a known target yet; the watcher or the next pass
      // picks it up and schedules the writer then.
      if (provider.sessionKeyFor(ref)) {
        nudged.add(provider.sessionKeyFor(ref)!);
      }
      // §2c.14: a group-memory event re-reads a pending group's purpose.
      if (role === "writer" && running && (await sweepPictures(ref))) {
        await releasePictures([targetKey(ref)]);
      }
      scheduleScenes();
      return { ok: true as const, changed };
    },

    // ARCH §2c.14: the per-turn text for a turn of `sessionKey`, from the prompt-build
    // hook. Only the group's own session gets it; every other session (direct chats, other
    // groups, other agents) gets null. Pending: the ask text, and the injection is recorded
    // so the next delivered reply of this session marks the group asked. Asked (not
    // expired): the answer line. Nothing else ever.
    async promptContext(sessionKey: string | undefined): Promise<string | null> {
      if (role !== "writer" || !running || !pictures.loaded()) {
        return null;
      }
      const own = ownGroupOf(sessionKey);
      if (!own) {
        return null;
      }
      const key = pictureKey(own.ref);
      const rec = pictures.get(key);
      if (!rec || !pictureHeldRef(own.ref)) {
        return null;
      }
      const ask = askConfig();
      if (ask.mode !== "ask") {
        return null;
      }
      if (rec.state === "pending") {
        await setPicture(key, { ...rec, injectedAt: clock.now() });
        return ASK_TEXT;
      }
      if (rec.state === "asked") {
        if (clock.now() - (rec.askedAt ?? rec.since) >= ask.expireMs) {
          await setPicture(key, {
            ...rec,
            state: "declined",
            since: clock.now(),
            reason: "no-answer",
          });
          return null;
        }
        return ANSWER_TEXT;
      }
      return null;
    },

    // ARCH §2c.14: the message_sent hook reported a delivered reply of `sessionKey`. The
    // first one after the ask text was injected into a turn of the pending group's own
    // session marks it asked. Failed sends and other sessions change nothing.
    async replyDelivered(sessionKey: string | undefined, success: boolean): Promise<boolean> {
      if (!success || role !== "writer" || !running || !pictures.loaded()) {
        return false;
      }
      const own = ownGroupOf(sessionKey);
      if (!own) {
        return false;
      }
      const key = pictureKey(own.ref);
      const rec = pictures.get(key);
      if (rec?.state !== "pending" || rec.injectedAt === undefined || !pictureHeldRef(own.ref)) {
        return false;
      }
      const now = clock.now();
      await setPicture(key, { state: "asked", since: now, askedAt: now });
      return true;
    },

    // ARCH §2c.14: the `picture` action. `yes` accepts (with the members' purpose, one
    // sentence), `no` declines. A group not seen yet is decided ahead of first sight (an
    // operator declaring a new group's purpose). A group that was never asked because it
    // already had a picture, or was set up before asking existed, is left alone.
    async picture(k: string, decision: "yes" | "no", purposeRaw?: unknown) {
      return writerOnly(async () => {
        const ref = parseTargetKey(k);
        if (!ref || ref.kind !== "group") {
          return { ok: false as const, message: "only a group has a picture to decide" };
        }
        if (!driven(ref)) {
          return { ok: false as const, message: notDrivenOr(k) };
        }
        const cleaned = cleanPurpose(purposeRaw);
        if (!cleaned.ok) {
          return { ok: false as const, message: cleaned.error };
        }
        const key = pictureKey(ref);
        const rec = pictures.get(key);
        if (!rec && adopted.seen(key)) {
          return {
            ok: false as const,
            message:
              "this group was never asked about a picture (it already has one, or was set up before asking existed)",
          };
        }
        if (decision === "no") {
          if (rec?.state === "accepted" && !pictureHeldRef(ref) && applied.targets[k]) {
            return { ok: false as const, message: "this group's picture is already painted" };
          }
          await setPicture(key, { state: "declined", since: clock.now() });
          return { ok: true as const, state: "declined" as const };
        }
        await accept(key, "answer", cleaned.purpose ?? undefined);
        // `picture yes` is an explicit request: publishes without opt-in (item 4).
        requests.add(k);
        await releasePictures([k]);
        return { ok: true as const, state: "accepted" as const };
      });
    },

    pictureState: (k: string) => {
      const ref = parseTargetKey(k);
      return ref?.kind === "group" ? describePicture(pictures.get(pictureKey(ref))) : null;
    },

    // Stepping seams for tests.
    watchTick,
    // Test seam: a full sweep by default (what startup runs).
    rebuild: (reason = "manual", scope: BuildScope = "sweep") => rebuild(reason, scope),
    runPass: async (kind = "periodic") => {
      const l = await tryLease();
      if (l !== "standby") {
        await fullPass(l === "acquired" ? "startup" : kind);
      }
    },
    markDirty,
    async idle() {
      while (sceneRun) {
        await sceneRun;
      }
      await rebuildPromise;
      await currentSend;
      await writeChain;
    },
    status: () => structuredClone(snapshotStatus()),
    applied: () => structuredClone(applied),
    role: () => role,
    knownTargets: () => [...targets.keys()],
    targetKeyForSession(sessionKey: string) {
      const ref = provider.targetForSessionKey(sessionKey);
      return ref ? targetKey(ref) : null;
    },
    view: () => view,
    rules: () => inputs?.rules ?? [],
    // A view over the current inputs with a different rule list: steering preview
    // (§2a.3). Pure; nothing is written.
    viewWithRules: (rules: StyleRule[]) => (inputs ? makeView({ ...inputs, rules }) : null),
    refs: () => [...targets.values()].map((t) => t.ref),
    cachePath: (hash: string) => cache?.pngPath(hash) ?? null,
    renderer: () => deps.renderer,
    size: () => size,

    // ---------------- operator actions (/badge, the style tool) ----------------
    // These only change engine state; the engine stays the single writer.

    async repaint(k: string) {
      return writerOnly(async () => {
        if (!targets.has(k)) {
          return { ok: false as const, message: notDrivenOr(k) };
        }
        delete status.parked[k];
        // An explicit request: publishes without opt-in (item 4), and is sent again even
        // when the recorded hash already matches (`forced`). The applied record is kept,
        // so the asset the target shows stays protected from pruning until a new one is
        // applied, and image first keeps what it shows (§2c.4).
        requests.add(k);
        forced.add(k);
        errorAttempts.delete(k);
        ioStreak.delete(k);
        if (pauseReason === "captcha") {
          pausedUntil = 0;
          pauseReason = null;
          captchaPauseMs = 0;
        }
        await persist({ applied: true });
        enqueue(k);
        schedulePump();
        return { ok: true as const };
      });
    },

    async reconcileNow() {
      return writerOnly(async () => {
        if (pauseReason === "captcha") {
          pausedUntil = 0;
          pauseReason = null;
          captchaPauseMs = 0;
        }
        await fullPass("operator");
        return { ok: true as const };
      });
    },

    // Picks up a style.json change now instead of on the next watch tick.
    async inputsChanged() {
      if (role === "writer") {
        nudged.add("*");
        await watchTick();
      }
    },

    // `regenerate` (§2b.4, §2c.3, §2c.8). A target on its adopted artwork leaves it for a
    // generated base (the adopted bytes stay on disk for `restore`); otherwise the
    // generation counter is bumped, so the image seed — and the picture — changes. The
    // old base stays until the new one is applied.
    async regenerate(k: string) {
      return writerOnly(async () => {
        const t = targets.get(k);
        if (!t || !view) {
          return { ok: false as const, message: notDrivenOr(k) };
        }
        if (t.ref.kind === "profile" && inputs?.profileFile) {
          return { ok: false as const, message: "the profile uses profileBaseImage" };
        }
        const key = view.imageWant(t.ref).key;
        // An explicit request: publishes without opt-in (item 4).
        requests.add(k);
        // §2c.14: an explicit regenerate on a pending, asked or declined group is a yes.
        if (pictureHeld(t)) {
          await accept(key, "regenerate");
          view = inputs ? makeView(inputs) : view;
          await fullPass("regenerate");
          return {
            ok: true as const,
            generation: images.generation(key),
            imageGen: images.state,
            picture: "accepted" as const,
          };
        }
        if (view.adoptedFor(t.ref)) {
          await adopted.setActive(key, false);
          await fullPass("regenerate");
          return {
            ok: true as const,
            replaced: "adopted" as const,
            generation: images.generation(key),
            imageGen: images.state,
          };
        }
        if (images.state === "unconfigured") {
          requests.delete(k);
          return { ok: false as const, message: "image generation is unconfigured" };
        }
        const generation = await images.regenerate(key);
        await fullPass("regenerate");
        return { ok: true as const, generation, imageGen: images.state };
      });
    },

    // `restore` (§2c.8): puts a group's adopted artwork back as its base.
    async restore(k: string) {
      return writerOnly(async () => {
        const t = targets.get(k);
        if (!t || !view) {
          return { ok: false as const, message: notDrivenOr(k) };
        }
        const key = view.imageWant(t.ref).key;
        if (!adopted.record(key)?.sha) {
          return { ok: false as const, message: "this target has no adopted artwork to restore" };
        }
        if (inputs?.pluginConfig.targets[targetIdOfRef(t.ref)]?.base === "generate") {
          return {
            ok: false as const,
            message: "the operator set this target to generated bases (targets.<id>.base)",
          };
        }
        if (adopted.active(key)) {
          return { ok: true as const, already: true };
        }
        // An explicit request: publishes without opt-in (item 4).
        requests.add(k);
        await adopted.setActive(key, true);
        await fullPass("restore");
        return { ok: true as const };
      });
    },

    // ARCH §3.4: `/badge purge` removes this provider's cache and state on request. The
    // engine is stopped first; nothing is repainted.
    async purge() {
      await api.stop();
      await fs.rmrf(P.stateDir);
      applied = { version: 1, targets: {} };
      status.parked = {};
      status.inflight = {};
      status.waiting = {};
      lastBuiltFingerprint = null;
      return { ok: true as const };
    },

    targetSummary(k: string) {
      const t = targets.get(k);
      if (!t || !view) {
        return null;
      }
      const d = view.desired(t.ref, t.sessionKey);
      return {
        desired: d.ok
          ? { mark: d.mark.label, model: d.model, base: d.base.kind, hash: d.hash.slice(0, 12) }
          : { error: d.message },
        applied: applied.targets[k]?.hash
          ? {
              mark: applied.targets[k].mark,
              model: applied.targets[k].model,
              hash: applied.targets[k].hash.slice(0, 12),
            }
          : null,
        converged: d.ok && !pictureHeld(t) && applied.targets[k]?.hash === d.hash,
        parked: status.parked[k] ?? null,
        waiting: status.waiting[k] ?? null,
        queuePosition: queue.indexOf(k),
        scene: pictureHeld(t) ? null : sceneSummary(t.ref),
        picture: t.ref.kind === "group" ? describePicture(pictures.get(pictureKey(t.ref))) : null,
      };
    },

    // Item 7, salvage: a read-only inventory of every target — what it is assigned to
    // show now (the applied picture), its base (source, sha, where the base file lives)
    // and where the composite lives — so an operator can take a baseline copy before
    // changing anything. Reads only: no state, no provider call, nothing pruned.
    async inventory() {
      const rows: InventoryRow[] = [];
      const keys = new Set([...targets.keys(), ...Object.keys(applied.targets)]);
      for (const k of [...keys].toSorted()) {
        const t = targets.get(k);
        const ref = t?.ref ?? parseTargetKey(k);
        const rec = applied.targets[k];
        const composite = rec?.hash && cache ? cache.pngPath(rec.hash) : null;
        const b = rec?.base;
        let base: InventoryRow["base"] = null;
        if (b?.kind === "vector") {
          base = { source: "vector", sha: null, file: null };
        } else if (b?.kind === "raster") {
          const file =
            b.source === "adopted"
              ? (adopted.bySha(b.sha)?.file ?? null)
              : b.source === "file"
                ? inputs?.profileFile?.sha === b.sha
                  ? inputs.profileFile.file
                  : null
                : (images.bySha(b.sha)?.file ?? null);
          base = { source: b.source, sha: b.sha, file };
        }
        const adoptedRec = ref && view ? adopted.record(view.imageWant(ref).key) : null;
        rows.push({
          target: k,
          tracked: Boolean(t),
          assigned: rec?.hash
            ? {
                hash: rec.hash,
                mark: rec.mark ?? null,
                model: rec.model ?? null,
                appliedAt: rec.appliedAt,
                file: composite,
                onDisk: composite ? Boolean(await fs.stat(composite)) : false,
              }
            : null,
          base,
          baseOnDisk: base?.file ? Boolean(await fs.stat(base.file)) : false,
          adopted: adoptedRec
            ? {
                sha: adoptedRec.sha ?? null,
                active: Boolean(adoptedRec.active),
                none: adoptedRec.none ?? null,
                file: adoptedRec.sha ? (adopted.bySha(adoptedRec.sha)?.file ?? null) : null,
              }
            : null,
        });
      }
      return { provider: provider.id, stateDir: P.stateDir, targets: rows };
    },

    // Item 7: copies each target's assigned composite (and its base, when on disk) into
    // `dir`, which the caller chose. The only writes are new files in `dir`; nothing of
    // the engine's state, cache or the provider is touched. Never overwrites a file.
    async exportInventory(dir: string) {
      if (!path.isAbsolute(dir)) {
        return { ok: false as const, message: "the export directory must be an absolute path" };
      }
      const root = path.resolve(dir);
      const own = path.resolve(P.rootDir);
      if (root === own || root.startsWith(own + path.sep)) {
        return {
          ok: false as const,
          message: "the export directory must be outside the plugin's state directory",
        };
      }
      const inv = await api.inventory();
      const out = path.join(root, provider.id);
      await fs.mkdirp(out);
      const files: Array<{ target: string; kind: "composite" | "base"; file: string }> = [];
      const skipped: Array<{ target: string; reason: string }> = [];
      const put = async (name: string, from: string) => {
        const to = path.join(out, name);
        if (await fs.stat(to)) {
          throw new Error(`${name} already exists in the export directory`);
        }
        await fs.writeFile(to, await fs.readFile(from));
        return to;
      };
      try {
        for (const r of inv.targets) {
          const name = r.target.replace(/[^a-z0-9._=-]+/gi, "_");
          if (!r.assigned?.file || !r.assigned.onDisk) {
            skipped.push({
              target: r.target,
              reason: r.assigned ? "assigned picture is not on disk" : "nothing assigned",
            });
          } else {
            files.push({
              target: r.target,
              kind: "composite",
              file: await put(`${name}.png`, r.assigned.file),
            });
          }
          if (r.base?.file && r.baseOnDisk) {
            const ext = r.base.source === "adopted" ? "img" : "png";
            files.push({
              target: r.target,
              kind: "base",
              file: await put(`${name}.base.${ext}`, r.base.file),
            });
          }
        }
        await fs.writeFile(
          path.join(out, "inventory.json"),
          JSON.stringify({ exportedAt: clock.now(), ...inv }, null, 1),
        );
      } catch (err) {
        return { ok: false as const, message: String((err as Error)?.message ?? err), files };
      }
      return { ok: true as const, dir: out, files, skipped };
    },

    // `/badge audit`: a read-only consistency check of both layers.
    async audit() {
      const rows = [...targets.keys()].map((k) => ({ key: k, ...api.targetSummary(k)! }));
      let missing = 0;
      if (view && cache) {
        for (const ref of liveRefs()) {
          for (const job of view.requiredFor(ref)) {
            if (!(await cache.has(job.hash))) {
              missing++;
            }
          }
        }
      }
      return {
        targets: rows.length,
        converged: rows.filter((r) => r.converged).length,
        mismatched: rows.filter((r) => !r.converged && !r.parked).map((r) => r.key),
        parked: rows.filter((r) => r.parked).map((r) => ({ key: r.key, reason: r.parked!.reason })),
        assetsMissing: missing,
        role,
      };
    },
  };
  return api;
}

export type Engine = ReturnType<typeof createEngine>;
