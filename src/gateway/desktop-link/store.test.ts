import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDesktopLinkStore,
  DESKTOP_PAIR_TOKEN_TTL_MS,
  hashDesktopPairToken,
  verifyDesktopSignature,
} from "./store.js";
import { makeDeviceKeyPair, makeTempDir } from "./test-helpers.js";

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setup(nowRef = { t: 1_000_000 }) {
  const dir = makeTempDir("desktop-store-");
  dirs.push(dir);
  return { store: createDesktopLinkStore({ dir, now: () => nowRef.t }), dir, nowRef };
}

describe("desktop link store (desktop-link §2)", () => {
  it("creates a 32-byte base64url token, 10 minutes, and stores only its hash", async () => {
    const { store, dir } = setup();
    const { token, expiresAtMs } = await store.createPairToken(A);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAtMs).toBe(1_000_000 + DESKTOP_PAIR_TOKEN_TTL_MS);
    const raw = fs.readFileSync(path.join(dir, "pair-tokens.json"), "utf8");
    expect(raw).not.toContain(token);
    expect(raw).toContain(hashDesktopPairToken(token));
    expect(fs.statSync(path.join(dir, "pair-tokens.json")).mode & 0o777).toBe(0o600);
  });

  it("claim binds the device key to the token's Signal id in devices.json (0600)", async () => {
    const { store, dir } = setup();
    const { token } = await store.createPairToken(A);
    const { deviceKey } = makeDeviceKeyPair();
    const res = await store.claimPairToken({ token, deviceKey, deviceName: "Laptop" });
    expect(res.ok).toBe(true);
    if (!res.ok) {
      return;
    }
    expect(res.device.signalId).toBe(A);
    expect(res.device.deviceKey).toBe(deviceKey);
    const file = path.join(dir, "devices.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.devices).toEqual([res.device]);
    expect(fs.readFileSync(path.join(dir, "pair-tokens.json"), "utf8")).not.toContain(token);
  });

  it("a token is single use", async () => {
    const { store } = setup();
    const { token } = await store.createPairToken(A);
    const first = await store.claimPairToken({ token, deviceKey: makeDeviceKeyPair().deviceKey });
    expect(first.ok).toBe(true);
    const second = await store.claimPairToken({ token, deviceKey: makeDeviceKeyPair().deviceKey });
    expect(second).toEqual({ ok: false, reason: "used-token" });
    expect(await store.listDevices()).toHaveLength(1);
  });

  it("a burnt token can never be claimed (desktop-link §2.1)", async () => {
    const { store } = setup();
    const { token } = await store.createPairToken(A);
    expect(await store.burnPairToken(token)).toBe(true);
    expect(await store.claimPairToken({ token, deviceKey: makeDeviceKeyPair().deviceKey })).toEqual(
      { ok: false, reason: "used-token" },
    );
    expect(await store.burnPairToken("unknown")).toBe(false);
    expect(await store.listDevices()).toEqual([]);
  });

  it("a token expires after 10 minutes", async () => {
    const nowRef = { t: 1_000_000 };
    const { store } = setup(nowRef);
    const { token } = await store.createPairToken(A);
    nowRef.t += DESKTOP_PAIR_TOKEN_TTL_MS;
    const res = await store.claimPairToken({ token, deviceKey: makeDeviceKeyPair().deviceKey });
    expect(res.ok).toBe(false);
    expect(await store.listDevices()).toEqual([]);
  });

  it("refuses a wrong token and a bad device key", async () => {
    const { store } = setup();
    const { token } = await store.createPairToken(A);
    const wrong = Buffer.alloc(32, 7).toString("base64url");
    expect(
      await store.claimPairToken({ token: wrong, deviceKey: makeDeviceKeyPair().deviceKey }),
    ).toEqual({ ok: false, reason: "invalid-token" });
    expect(await store.claimPairToken({ token, deviceKey: "not-a-key" })).toEqual({
      ok: false,
      reason: "invalid-device-key",
    });
    // The bad-key attempt did not burn the token.
    const ok = await store.claimPairToken({ token, deviceKey: makeDeviceKeyPair().deviceKey });
    expect(ok.ok).toBe(true);
  });

  it("revoke removes the device", async () => {
    const { store } = setup();
    const { token } = await store.createPairToken(A);
    const res = await store.claimPairToken({ token, deviceKey: makeDeviceKeyPair().deviceKey });
    if (!res.ok) {
      throw new Error("claim failed");
    }
    expect((await store.revokeDevice(res.device.deviceId))?.deviceId).toBe(res.device.deviceId);
    expect(await store.listDevices()).toEqual([]);
    expect(await store.revokeDevice(res.device.deviceId)).toBeUndefined();
  });

  it("verifies signatures with the device key and refuses another key", () => {
    const a = makeDeviceKeyPair();
    const b = makeDeviceKeyPair();
    expect(verifyDesktopSignature(a.deviceKey, "nonce", a.sign("nonce"))).toBe(true);
    expect(verifyDesktopSignature(a.deviceKey, "nonce", b.sign("nonce"))).toBe(false);
    expect(verifyDesktopSignature(a.deviceKey, "other", a.sign("nonce"))).toBe(false);
  });
});
