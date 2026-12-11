import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "./types.js";

// Never read a real openclaw.json; each test sets the maintenance it needs.
const configState: { value: Record<string, unknown> } = { value: {} };
vi.mock("../config.js", () => ({ loadConfig: () => configState.value }));

type StoreModule = typeof import("./store.js");

const DAY_MS = 24 * 60 * 60 * 1000;
const TOTAL = 920;
const OLD = 268;

let root = "";
let realDir = "";
let linkDir = "";

/** ~920 entries, ~3 MB: well over the rotation size used here. */
function largeFixture(now: number): Record<string, SessionEntry> {
  const store: Record<string, SessionEntry> = {};
  for (let i = 0; i < TOTAL; i++) {
    const age = i < OLD ? 40 * DAY_MS + i : i * 1000;
    store[`agent:main:fixture:${i}`] = {
      sessionId: `fixture-${i}`,
      updatedAt: now - age,
      displayName: `chat ${i} ${"p".repeat(3000)}`,
    } as SessionEntry;
  }
  return store;
}

/** A fresh module instance: the second bundle copy, or the gateway after an in-process restart. */
async function freshStoreModule(): Promise<StoreModule> {
  vi.resetModules();
  return await import("./store.js");
}

function backups(): string[] {
  return fs.readdirSync(realDir).filter((f) => f.startsWith("sessions.json.bak."));
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-index-survival-")));
  realDir = path.join(root, "state", "agents", "main", "sessions");
  fs.mkdirSync(realDir, { recursive: true });
  // The same directory reached through a symlink: one file, two path spellings.
  linkDir = path.join(root, "link");
  fs.symlinkSync(path.join(root, "state"), linkDir);
});

afterEach(() => {
  configState.value = {};
  fs.rmSync(root, { recursive: true, force: true });
});

describe("session index survives large-store maintenance with concurrent writers", () => {
  it("never leaves the live index missing or empty across a restart sequence", async () => {
    const now = Date.now();
    const realPath = path.join(realDir, "sessions.json");
    const linkPath = path.join(linkDir, "agents", "main", "sessions", "sessions.json");
    fs.writeFileSync(realPath, JSON.stringify(largeFixture(now), null, 2));
    const sizeBefore = fs.statSync(realPath).size;
    expect(sizeBefore).toBeGreaterThan(2_500_000);

    // The operator chose enforce with a rotation size the pruned index still exceeds.
    configState.value = {
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "30d",
          maxEntries: 500,
          rotateBytes: 1_000_000,
        },
      },
    };

    // Two module copies in one process (core and plugin-sdk bundles), each
    // reaching the index through a different spelling of the same path.
    const a = await freshStoreModule();
    const b = await freshStoreModule();
    expect(a).not.toBe(b);

    // A reader that must never observe a missing or empty index.
    let reads = 0;
    let emptyReads = 0;
    let missingReads = 0;
    let reading = true;
    const reader = (async () => {
      while (reading) {
        if (!fs.existsSync(realPath)) {
          missingReads += 1;
        } else if (Object.keys(a.loadSessionStore(realPath, { skipCache: true })).length === 0) {
          emptyReads += 1;
        }
        reads += 1;
        await new Promise((r) => setImmediate(r));
      }
    })();

    const written: string[] = [];
    const writers: Promise<unknown>[] = [];
    for (let i = 0; i < 24; i++) {
      const mod = i % 2 === 0 ? a : b;
      const storePath = i % 3 === 0 ? linkPath : realPath;
      const key = `agent:main:signal:group:writer-${i}`;
      written.push(key);
      if (i % 4 === 0) {
        writers.push(
          mod.recordSessionMetaFromInbound({
            storePath,
            sessionKey: key,
            ctx: {
              From: `group:writer-${i}`,
              To: `group:writer-${i}`,
              ChatType: "group",
              Provider: "signal",
              Surface: "signal",
            } as never,
          }),
        );
      } else {
        writers.push(
          mod.updateSessionStore(storePath, (store) => {
            store[key] = { sessionId: `writer-${i}`, updatedAt: Date.now() };
          }),
        );
      }
    }
    await Promise.all(writers);
    reading = false;
    await reader;

    expect(reads).toBeGreaterThan(0);
    expect(missingReads).toBe(0);
    expect(emptyReads).toBe(0);

    // Restart: a new module instance reads the index from disk.
    const restarted = await freshStoreModule();
    const after = restarted.loadSessionStore(realPath, { skipCache: true });
    for (const key of written) {
      expect(after[key], key).toBeDefined();
    }
    // Retention removed only what the operator's settings asked for.
    expect(Object.keys(after).length).toBeGreaterThanOrEqual(490);
    expect(Object.keys(after).length).toBeLessThanOrEqual(500);
    // A burst of saves makes one backup, not a cycle that discards history.
    expect(backups()).toHaveLength(1);
    const bak = JSON.parse(fs.readFileSync(path.join(realDir, backups()[0]), "utf-8"));
    expect(Object.keys(bak).length).toBeGreaterThan(400);

    // A second restart in warn mode (the default) keeps every entry.
    configState.value = {};
    const second = await freshStoreModule();
    await second.updateSessionStore(linkPath, (store) => {
      store["agent:main:after-restart"] = { sessionId: "after", updatedAt: Date.now() };
    });
    const final = second.loadSessionStore(realPath, { skipCache: true });
    expect(Object.keys(final).length).toBe(Object.keys(after).length + 1);
  });

  it("an unchanged save after a size rotation leaves the index in place (sequential)", async () => {
    const realPath = path.join(realDir, "sessions.json");
    fs.writeFileSync(realPath, JSON.stringify(largeFixture(Date.now()), null, 2));
    configState.value = {
      session: {
        maintenance: { mode: "enforce", pruneAfter: "365d", maxEntries: 5000, rotateBytes: 1000 },
      },
    };
    const mod = await freshStoreModule();
    // Each of these saves finds the index over the rotation size.
    for (let i = 0; i < 4; i++) {
      await mod.updateSessionStore(realPath, () => undefined);
      expect(fs.existsSync(realPath)).toBe(true);
    }
    expect(Object.keys(mod.loadSessionStore(realPath, { skipCache: true }))).toHaveLength(TOTAL);
    expect(backups()).toHaveLength(1);
  });

  it("keeps the index when a writer that never saw it would replace it with an empty one", async () => {
    const realPath = path.join(realDir, "sessions.json");
    const now = Date.now();
    const fixture = largeFixture(now);
    fs.writeFileSync(realPath, JSON.stringify(fixture, null, 2));
    const mod = await freshStoreModule();
    await mod.saveSessionStore(realPath, {});
    expect(Object.keys(mod.loadSessionStore(realPath, { skipCache: true }))).toHaveLength(TOTAL);

    await mod.saveSessionStore(realPath, { only: { sessionId: "x", updatedAt: now } });
    expect(Object.keys(mod.loadSessionStore(realPath, { skipCache: true }))).toHaveLength(TOTAL);
  });

  it("still applies explicit deletes, including deleting every entry", async () => {
    const realPath = path.join(realDir, "sessions.json");
    fs.writeFileSync(realPath, JSON.stringify(largeFixture(Date.now()), null, 2));
    const mod = await freshStoreModule();
    await mod.updateSessionStore(realPath, (store) => {
      for (const key of Object.keys(store).slice(0, 900)) {
        delete store[key];
      }
    });
    expect(Object.keys(mod.loadSessionStore(realPath, { skipCache: true }))).toHaveLength(20);
    await mod.updateSessionStore(realPath, (store) => {
      for (const key of Object.keys(store)) {
        delete store[key];
      }
    });
    expect(mod.loadSessionStore(realPath, { skipCache: true })).toEqual({});
  });

  it("warn mode is the default even when the desktop link is enabled", async () => {
    configState.value = { gateway: { desktopLink: { enabled: true } } };
    const maint = await import("./store-maintenance.js");
    expect(maint.resolveMaintenanceConfig().mode).toBe("warn");
    configState.value = { session: { maintenance: { mode: "enforce" } } };
    expect(maint.resolveMaintenanceConfig().mode).toBe("enforce");
  });
});
