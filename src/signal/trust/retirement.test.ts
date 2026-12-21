import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, afterEach } from "vitest";
import { conflictsWithSignalBinding } from "./store.js";
import { retireSignalGate, readSignalAgents, setSignalTrustAgentMark } from "./store.js";
const uuid = "00000000-0000-4000-8000-000000000001";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "signal21-"));
const state = path.join(home, ".openclaw");
const dir = path.join(state, "credentials");
const env = { HOME: home, OPENCLAW_STATE_DIR: state };
const unit = path.join(
  home,
  ".config/systemd/user/openclaw-gateway.service.d/zz-fe-signal-trust-gate.conf",
);
const legacy = (id: string) => path.join(dir, `signal-trust-${id}.json`);
function write(file: string, value: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o600 });
}
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
it.each(["off", "enforce"])(
  "upgrades %s, preserves unrelated policy and rollback",
  async (mode) => {
    const raw = JSON.stringify({
      version: 1,
      accountId: "default",
      trusted: [{ uuid, agent: true }, { number: "+15550000001" }],
    });
    write(legacy("default"), raw);
    write(legacy("work"), JSON.stringify({ version: 1, accountId: "work", trusted: [{ uuid }] }));
    write(unit, `[Service]\nEnvironment=OPENCLAW_SIGNAL_TRUST_GATE=${mode}\n`);
    const cfg = path.join(state, "openclaw.json");
    write(
      cfg,
      JSON.stringify({ env: { vars: { OPENCLAW_SIGNAL_TRUST_GATE: mode, KEEP: "yes" } } }),
    );
    const audit = path.join(state, "security/signal-trust-attempts.jsonl");
    write(audit, "history");
    const graph = path.join(state, "trustgraph.yaml");
    write(graph, "trust: 0");
    expect(await retireSignalGate(env)).toBe(4);
    expect(await retireSignalGate(env)).toBe(0);
    expect(await readSignalAgents({ env, accountId: "default" })).toEqual([uuid]);
    expect(await readSignalAgents({ env, accountId: "work" })).toEqual([]);
    expect(fs.existsSync(unit)).toBe(false);
    expect(fs.readFileSync(audit, "utf8")).toBe("history");
    expect(fs.readFileSync(graph, "utf8")).toBe("trust: 0");
    expect(JSON.parse(fs.readFileSync(cfg, "utf8"))).toEqual({ env: { vars: { KEEP: "yes" } } });
    for (const f of [legacy("default"), legacy("work"), cfg, unit]) {
      fs.copyFileSync(f + ".pre-retirement", f);
    }
    expect(fs.readFileSync(legacy("default"), "utf8")).toBe(raw);
    expect(await retireSignalGate(env)).toBe(4);
  },
);
it("does not partially retire accounts on invalid input", async () => {
  write(
    legacy("default"),
    JSON.stringify({ version: 1, accountId: "default", trusted: [{ uuid, agent: true }] }),
  );
  write(legacy("work"), "{}");
  await expect(retireSignalGate(env)).rejects.toThrow();
  expect(fs.existsSync(legacy("default"))).toBe(true);
  expect(await readSignalAgents({ env, accountId: "default" })).toEqual([]);
});
it("fresh install: no list, marks independent of admission", async () => {
  expect(await retireSignalGate(env)).toBe(0);
  expect(fs.existsSync(dir)).toBe(false);
  await setSignalTrustAgentMark({ accountId: "default", uuid, env, agent: true });
  expect(fs.existsSync(legacy("default"))).toBe(false);
});
it("migrates only explicit identity constraints and preserves mixed unit settings", async () => {
  const accountId = "default";
  const number = "+15550000001";
  const opts = { accountId, env };
  write(legacy(accountId), JSON.stringify({ version: 1, accountId, trusted: [{ uuid, number }] }));
  write(
    unit,
    '[Service]\nEnvironment="OPENCLAW_SIGNAL_TRUST_GATE=enforce"\nEnvironment=KEEP=yes\n',
  );
  await retireSignalGate(env);
  expect(fs.readFileSync(unit, "utf8")).toBe("[Service]\nEnvironment=KEEP=yes\n");
  expect(await conflictsWithSignalBinding(opts, uuid, number)).toBe(false);
  expect(await conflictsWithSignalBinding(opts, uuid, "+15550000002")).toBe(true);
  expect(
    await conflictsWithSignalBinding({ ...opts, accountId: "other" }, uuid, "+15550000002"),
  ).toBe(false);
  expect(await readSignalAgents(opts)).toEqual([]);
});
