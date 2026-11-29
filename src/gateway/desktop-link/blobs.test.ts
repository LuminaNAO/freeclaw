import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDesktopBlobStore, DESKTOP_BLOB_TTL_MS } from "./blobs.js";
import { makeTempDir } from "./test-helpers.js";

const DEV_A = "a".repeat(64);
const DEV_B = "b".repeat(64);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = makeTempDir("desktop-blobs-");
  dirs.push(dir);
  const clock = { t: 1_000_000 };
  const store = createDesktopBlobStore({ dir: path.join(dir, "blobs"), now: () => clock.t });
  return { store, clock, dir: path.join(dir, "blobs") };
}

describe("desktop link blob store (desktop-link §6)", () => {
  it("stores content-addressed, 0600, and serves only to the devices it was announced to", async () => {
    const { store, dir } = setup();
    const buffer = Buffer.from("hello canvas");
    const sha = crypto.createHash("sha256").update(buffer).digest("hex");
    const entry = await store.announce({
      buffer,
      mime: "text/plain",
      name: "hello.txt",
      deviceIds: [DEV_A],
    });
    expect(entry.sha256).toBe(sha);
    expect(fs.readFileSync(path.join(dir, sha), "utf8")).toBe("hello canvas");
    expect(fs.statSync(path.join(dir, sha)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(await store.lookup(sha, DEV_A)).not.toBeNull();
    expect(await store.lookup(sha, DEV_B)).toBeNull();
    expect(await store.lookup("../index.json", DEV_A)).toBeNull();
    expect(await store.lookup(sha.toUpperCase(), DEV_A)).toBeNull();
  });

  it("expires after 24 h and the sweep removes the file", async () => {
    const { store, clock, dir } = setup();
    const buffer = Buffer.from("short lived");
    const { sha256 } = await store.announce({
      buffer,
      mime: "text/plain",
      name: "a.txt",
      deviceIds: [DEV_A],
    });
    clock.t += DESKTOP_BLOB_TTL_MS - 1;
    expect(await store.lookup(sha256, DEV_A)).not.toBeNull();
    clock.t += 1;
    expect(await store.lookup(sha256, DEV_A)).toBeNull();
    expect(await store.sweep()).toBe(1);
    expect(fs.existsSync(path.join(dir, sha256))).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it("a new announcement adds devices and renews the 24 h; revoke forgets a device", async () => {
    const { store, clock } = setup();
    const buffer = Buffer.from("shared");
    const { sha256 } = await store.announce({
      buffer,
      mime: "text/plain",
      name: "s.txt",
      deviceIds: [DEV_A],
    });
    clock.t += DESKTOP_BLOB_TTL_MS - 10;
    await store.announce({ buffer, mime: "text/plain", name: "s.txt", deviceIds: [DEV_B] });
    clock.t += 20;
    expect(await store.lookup(sha256, DEV_A)).not.toBeNull();
    expect(await store.lookup(sha256, DEV_B)).not.toBeNull();
    await store.forgetDevice(DEV_A);
    expect(await store.lookup(sha256, DEV_A)).toBeNull();
    expect(await store.lookup(sha256, DEV_B)).not.toBeNull();
  });

  it("the sweep also removes files the index does not know", async () => {
    const { store, dir } = setup();
    await store.announce({
      buffer: Buffer.from("x"),
      mime: "text/plain",
      name: "x",
      deviceIds: [DEV_A],
    });
    fs.writeFileSync(path.join(dir, "leftover.tmp"), "junk");
    await store.sweep();
    expect(fs.existsSync(path.join(dir, "leftover.tmp"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "index.json"))).toBe(true);
  });
});
