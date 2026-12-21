import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import { resolveStateDir, resolveOAuthDir } from "../../config/paths.js";
import { withFileLock } from "../../infra/file-lock.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { isCanonicalTrustNumber, isCanonicalTrustUuid, type SignalTrustEntry } from "./identity.js";

const SIGNAL_TRUST_STORE_VERSION = 1;

type SignalTrustStoreFile = {
  version: typeof SIGNAL_TRUST_STORE_VERSION;
  accountId: string;
  trusted: SignalTrustEntry[];
};

const STORE_KEYS = new Set(["version", "accountId", "trusted"]);
const ENTRY_KEYS = new Set(["number", "uuid", "addedAt", "agent"]);
const LOCK_OPTIONS = {
  retries: { retries: 10, factor: 2, minTimeout: 50, maxTimeout: 2_000, randomize: true },
  stale: 30_000,
} as const;

/** Same sanitization as the pairing store's account key (path-traversal safe). */
function safeAccountKey(accountId: string): string {
  const raw = normalizeAccountId(accountId).toLowerCase();
  const safe = raw.replace(/[\\/:*?"<>|]/g, "_").replace(/\.\./g, "_");
  if (!safe || safe === "_") {
    throw new Error("invalid signal trust account id");
  }
  return safe;
}

/** Returns an error string, or null when the parsed document is a valid store for accountId. */
function validateSignalTrustStore(value: unknown, accountId: string): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "store is not a JSON object";
  }
  const doc = value as Record<string, unknown>;
  for (const key of Object.keys(doc)) {
    if (!STORE_KEYS.has(key)) {
      return `unknown top-level key "${key}"`;
    }
  }
  if (doc.version !== SIGNAL_TRUST_STORE_VERSION) {
    return "unsupported store version";
  }
  if (doc.accountId !== normalizeAccountId(accountId)) {
    return "store accountId does not match this account";
  }
  if (!Array.isArray(doc.trusted)) {
    return '"trusted" must be an array';
  }
  const numbers = new Set<string>();
  const uuids = new Set<string>();
  for (const [index, rawEntry] of doc.trusted.entries()) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      return `trusted[${index}] is not an object`;
    }
    const entry = rawEntry as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) {
        return `trusted[${index}] has unknown key "${key}"`;
      }
    }
    if (entry.number === undefined && entry.uuid === undefined) {
      return `trusted[${index}] has neither number nor uuid`;
    }
    if (entry.number !== undefined) {
      if (!isCanonicalTrustNumber(entry.number)) {
        return `trusted[${index}].number is not canonical E.164`;
      }
      if (numbers.has(entry.number)) {
        return `trusted[${index}].number is a duplicate`;
      }
      numbers.add(entry.number);
    }
    if (entry.uuid !== undefined) {
      if (!isCanonicalTrustUuid(entry.uuid)) {
        return `trusted[${index}].uuid is not a canonical lowercase uuid`;
      }
      if (uuids.has(entry.uuid)) {
        return `trusted[${index}].uuid is a duplicate`;
      }
      uuids.add(entry.uuid);
    }
    if (entry.addedAt !== undefined && typeof entry.addedAt !== "string") {
      return `trusted[${index}].addedAt must be a string`;
    }
    if (entry.agent !== undefined && entry.agent !== true) {
      return `trusted[${index}].agent must be true when present`;
    }
    if (entry.agent === true && entry.uuid === undefined) {
      return `trusted[${index}].agent requires a uuid`;
    }
  }
  return null;
}

function checkFileSafety(stat: fs.Stats): string | null {
  if (stat.isSymbolicLink()) {
    return "store is a symlink";
  }
  if (!stat.isFile()) {
    return "store is not a regular file";
  }
  if (process.platform !== "win32") {
    if ((stat.mode & 0o022) !== 0) {
      return "store is group- or world-writable";
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && stat.uid !== uid) {
      return "store is not owned by the gateway user";
    }
  }
  return null;
}

/** tmp (0600) -> fsync -> rename; the rename changes the inode so readers see it on next lstat. */
async function writeStoreAtomic(filePath: string, value: unknown): Promise<void> {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.promises.open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(
        typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`,
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, filePath);
    if (process.platform !== "win32") {
      await fs.promises.chmod(filePath, 0o600);
    }
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
  }
}

// Only explicit marks and paired identity constraints are stored. No admission, allowlist or graph data.
function agentPath(accountId: string, env?: NodeJS.ProcessEnv) {
  return path.join(resolveOAuthDir(env), `signal-agents-${safeAccountKey(accountId)}.json`);
}
async function safeRead(file: string) {
  const stat = await fs.promises.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") {
      return null;
    }
    throw e;
  });
  if (!stat) {
    return null;
  }
  const error = checkFileSafety(stat);
  if (error) {
    throw new Error(error);
  }
  return fs.promises.readFile(file, "utf8");
}
type Options = { accountId: string; env?: NodeJS.ProcessEnv; storePath?: string };
type Binding = { uuid: string; number: string };
type Metadata = { agents: string[]; bindings?: Binding[] };
async function readMetadata(opts: Options): Promise<Metadata> {
  const raw = await safeRead(opts.storePath ?? agentPath(opts.accountId, opts.env));
  if (raw === null) {
    return { agents: [] };
  }
  const doc = JSON.parse(raw);
  if (
    doc.version !== 1 ||
    doc.accountId !== normalizeAccountId(opts.accountId) ||
    !Array.isArray(doc.agents) ||
    !doc.agents.every(isCanonicalTrustUuid)
  ) {
    throw new Error("Invalid Signal agent metadata");
  }
  if (
    doc.bindings !== undefined &&
    (!Array.isArray(doc.bindings) ||
      !doc.bindings.every(
        (b: Binding) => isCanonicalTrustUuid(b.uuid) && isCanonicalTrustNumber(b.number),
      ))
  ) {
    throw new Error("Invalid Signal identity metadata");
  }
  return doc;
}
export async function readSignalAgents(opts: Options) {
  return (await readMetadata(opts)).agents;
}
// Explicit historical ACI/phone pairs are negative constraints only. Neither
// a matching pair nor the absence of one can substitute for numeric trust.
export async function conflictsWithSignalBinding(opts: Options, uuid: string, number: string) {
  const { bindings } = await readMetadata(opts);
  return bindings?.some((b) => (b.uuid === uuid) !== (b.number === number)) ?? false;
}
export async function setSignalTrustAgentMark(opts: Options & { uuid: string; agent: boolean }) {
  if (!isCanonicalTrustUuid(opts.uuid)) {
    throw new Error("Invalid Signal agent uuid");
  }
  const file = agentPath(opts.accountId, opts.env);
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  return withFileLock(file, LOCK_OPTIONS, async () => {
    const metadata = await readMetadata(opts);
    const marks = new Set(metadata.agents);
    const changed = marks.has(opts.uuid) !== opts.agent;
    if (changed) {
      if (opts.agent) {
        marks.add(opts.uuid);
      } else {
        marks.delete(opts.uuid);
      }
      await writeStoreAtomic(file, {
        ...metadata,
        version: 1,
        accountId: normalizeAccountId(opts.accountId),
        agents: [...marks],
      });
    }
    return { changed };
  });
}

const key = "OPENCLAW_SIGNAL_TRUST_GATE";
async function files(dir: string) {
  return fs.promises.readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") {
      return [];
    }
    throw e;
  });
}
// Stage every account first. No original is retired until all marks have been
// validated and persisted. Backups are inert, byte-exact and never overwritten.
export async function retireSignalGate(env: NodeJS.ProcessEnv = process.env) {
  const dir = resolveOAuthDir(env),
    state = resolveStateDir(env);
  const retire = new Map<string, { before: string; after: string | null }>();
  const migrations: SignalTrustStoreFile[] = [];
  for (const name of await files(dir)) {
    const id = /^signal-trust-(.+)\.json$/.exec(name)?.[1];
    if (!id) {
      continue;
    }
    if (safeAccountKey(id) !== id) {
      throw new Error("Unexpected Signal account filename");
    }
    const file = path.join(dir, name),
      before = await safeRead(file);
    if (before === null) {
      continue;
    }
    const doc = JSON.parse(before) as SignalTrustStoreFile;
    const error = validateSignalTrustStore(doc, id);
    if (error) {
      throw new Error(error);
    }
    await readSignalAgents({ accountId: id, env });
    migrations.push(doc);
    retire.set(file, { before, after: null });
  }
  const config = env.OPENCLAW_CONFIG_PATH || path.join(state, "openclaw.json");
  const unit = (env.OPENCLAW_SYSTEMD_UNIT || "openclaw-gateway").replace(/\.service$/, "");
  if (!/^[\w@.-]+$/.test(unit)) {
    throw new Error("Invalid gateway unit");
  }
  const targets = [config, path.join(state, ".env")];
  if (env.HOME && (env.OPENCLAW_SYSTEMD_UNIT || state === path.join(env.HOME, ".openclaw"))) {
    const service = path.join(
      env.XDG_CONFIG_HOME || path.join(env.HOME, ".config"),
      "systemd/user",
      `${unit}.service`,
    );
    targets.push(
      service,
      ...(await files(service + ".d"))
        .filter((name) => name.endsWith(".conf"))
        .map((name) => path.join(service + ".d", name)),
    );
  }
  for (const file of targets) {
    const before = await safeRead(file);
    if (!before?.includes(key)) {
      continue;
    }
    let after: string | null = before;
    if (file === config) {
      const doc = JSON5.parse(before);
      let changed = false;
      for (const obj of [doc.env, doc.env?.vars]) {
        if (obj && Object.hasOwn(obj, key)) {
          delete obj[key];
          changed = true;
        }
      }
      if (changed) {
        after = JSON.stringify(doc, null, 2) + "\n";
      }
    } else {
      after = before.replace(
        /^[ \t]*(?:Environment\s*=\s*|export[ \t]+)?["']?OPENCLAW_SIGNAL_TRUST_GATE\s*=\s*["']?[\w-]*["']?[ \t]*(?:#.*)?(?:\r?\n|$)/gm,
        "",
      );
      if (
        path.basename(file) === "zz-fe-signal-trust-gate.conf" &&
        after !== before &&
        after.split("\n").every((l) => /^\s*(?:#.*|\[Service\])?\s*$/.test(l))
      ) {
        after = null;
      }
    }
    if (after !== before) {
      retire.set(file, { before, after });
    }
  }
  for (const [file, { before }] of retire) {
    const backup = file + ".pre-retirement";
    const old = await safeRead(backup);
    if (old === null) {
      await writeStoreAtomic(backup, before);
    } else if (old !== before) {
      throw new Error("Conflicting Signal migration backup");
    }
  }
  for (const { accountId, trusted } of migrations) {
    const file = agentPath(accountId, env);
    await withFileLock(file, LOCK_OPTIONS, async () => {
      const metadata = await readMetadata({ accountId, env });
      const agents = new Set(metadata.agents);
      const bindings = [...(metadata.bindings ?? [])];
      for (const { agent, uuid, number } of trusted) {
        if (!uuid) {
          continue;
        }
        if (agent) {
          agents.add(uuid);
        }
        if (number) {
          if (bindings.some((b) => (b.uuid === uuid) !== (b.number === number))) {
            throw new Error("Conflicting Signal identity metadata");
          }
          if (!bindings.some((b) => b.uuid === uuid)) {
            bindings.push({ uuid, number });
          }
        }
      }
      if (
        agents.size !== metadata.agents.length ||
        bindings.length !== (metadata.bindings?.length ?? 0)
      ) {
        await writeStoreAtomic(file, {
          ...metadata,
          version: 1,
          accountId,
          agents: [...agents],
          bindings,
        });
      }
    });
  }
  for (const [file, { before, after }] of retire) {
    if ((await safeRead(file)) !== before) {
      throw new Error("Signal migration input changed; retry");
    }
    if (after === null) {
      await fs.promises.unlink(file);
    } else {
      await writeStoreAtomic(file, after);
    }
  }
  return retire.size;
}
