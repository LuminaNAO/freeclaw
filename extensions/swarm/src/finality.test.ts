import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { briefFor } from "./briefs.js";
import { openChildrenOf, spawnChild } from "./children.js";
import { taskDirFor } from "./contract.js";
import { createSwarmEmitTool } from "./emit.js";
import { SwarmEngine } from "./engine.js";
import {
  EMIT_UNROUTED,
  LEAD_EXIT_WITHOUT_EMIT,
  LEAD_FINAL_RULE,
  LEAD_MISS_REASON,
  PLAN_INFO_NOTICE,
  PLAN_NOTED,
  WORKER_PLAN_RULE,
} from "./finality.js";
import { IDLE_SWEEP_MS, RESUMED_IDLE, startIdleSweep } from "./heal.js";
import { createSwarmHooks } from "./hooks.js";
import { readEvents, readTasksIndex, type SwarmEvent } from "./store.js";
import { startTask } from "./tasks.js";
import { makeFakeClock, makeStubRuntime } from "./test-runtime.js";

// docs/design/swarm-finality.md §5: every turn ends in a routed event (ARCH §5.4, §6.2, §6.3).
// Stub runtime and fake clock only: no gateway, no model, no timers. Generic placeholders.

const tmp = fs.mkdtempSync(path.join(tmpdir(), "swarm-finality-test-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const MODEL = "provider-a/model-a";
const UP = "agent:main:up";
const SHA = "init";
/** Session key of a holon's role (a child's path segments are joined with `:`). */
const key = (task: string, role: string) => `agent:main:swarm:${task.replaceAll("/", ":")}:${role}`;

const holonYaml = (id: string, extra = "") => `id: ${id}
kind: build
goal: add a greeting
done_when: the unit test passes
lead: { kind: agent, model: ${MODEL}, thinking: "off" }
lanes:
  build: { model: ${MODEL}, thinking: "off" }
  audit: { model: ${MODEL}, thinking: "off" }
  test: { model: ${MODEL}, thinking: "off" }
upstream:
  sessionKey: ${UP}
  events: [DONE, BLOCKED, FAILED]
${extra}`;

const GATED = "canon:\n  approve: [plan]\n";

async function setup(id: string, extra = "", opts: { start?: boolean } = {}) {
  const stateDir = path.join(tmp, `${id}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(stateDir, { recursive: true });
  const runtime = makeStubRuntime();
  const clock = makeFakeClock();
  const engine = new SwarmEngine({ stateDir, runtime, clock: clock.clock });
  createSwarmHooks(() => engine).attach(engine);
  if (opts.start !== false) {
    await startTask(engine, { contractYaml: holonYaml(id, extra) });
  }
  const tool = (task: string, role: string) =>
    createSwarmEmitTool({ engine, callerSessionKey: key(task, role) });
  const emit = async (role: string, args: Record<string, unknown>, task = id) =>
    (await tool(task, role).execute("c", { sha: SHA, body: "b", ...args })).details as Record<
      string,
      unknown
    >;
  const events = (task = id) => readEvents(stateDir, task);
  const named = (name: string, task = id) => events(task).filter((e) => e.event === name);
  const runsTo = (role: string, task = id) =>
    runtime.runs.filter((r) => r.sessionKey === key(task, role));
  const lastTo = (role: string, task = id) => runsTo(role, task).at(-1)?.message ?? "";
  /** The lead's kickoff turn ends (it owes nothing); the workers' first turns keep running. */
  const kickoff = (task = id) => runtime.end(key(task, "taskmaster"));
  return { stateDir, runtime, clock, engine, emit, events, named, runsTo, lastTo, kickoff };
}

describe("§1 an unrouted emit is refused, never logged only", () => {
  it("from a worker: ok:false with the valid list; the turn is not exited", async () => {
    const h = await setup("unrouted-worker");
    await h.runtime.end(key("unrouted-worker", "taskmaster"));
    const res = await h.emit("build", { event: "AUDIT_PASS" });
    expect(res).toMatchObject({ ok: false, error: "no route for AUDIT_PASS from build" });
    expect(res.valid).toEqual(["BUILD_DONE", "BLOCKED", "PLAN"]);
    expect(h.named(EMIT_UNROUTED)).toMatchObject([
      { from: "build", data: { event: "AUDIT_PASS" } },
    ]);
    expect(h.events().filter((e) => e.kind === "emit")).toHaveLength(0);
    // Not the turn's exit: the worker emits again in the same turn and is routed.
    expect(await h.emit("build", { event: "BUILD_DONE", sha: "c1" })).toMatchObject({
      ok: true,
      routedTo: "audit",
    });
    await h.runtime.end(key("unrouted-worker", "build"));
    expect(h.named("WORKER_EXIT_WITHOUT_EMIT")).toHaveLength(0);
  });

  it("a worker's refused emit alone is a turn without an exit (reported to the lead)", async () => {
    const h = await setup("unrouted-exit");
    await h.runtime.end(key("unrouted-exit", "taskmaster"));
    await h.emit("build", { event: "TEST_PASS" });
    await h.runtime.end(key("unrouted-exit", "build"));
    expect(h.named("WORKER_EXIT_WITHOUT_EMIT").filter((e) => e.to === "taskmaster")).toHaveLength(
      1,
    );
  });

  it("from the lead: ok:false with every event it can emit and its arguments", async () => {
    const h = await setup("unrouted-lead");
    const res = await h.emit("taskmaster", { event: "SHIP_IT" });
    expect(res).toMatchObject({ ok: false, error: "no route for SHIP_IT from taskmaster" });
    expect(res.valid).toEqual([
      "BUILD_DONE",
      "AUDIT_FAIL",
      "AUDIT_PASS",
      "TEST_FAIL",
      "DONE",
      "BLOCKED",
      "FAILED",
      "RETRY (role: build|audit|test)",
      "APPROVED (role: build|audit|test)",
    ]);
    expect(h.named(EMIT_UNROUTED)).toHaveLength(1);
    // The lead's turn is not exited by it: it can still answer in the same turn.
    expect(await h.emit("taskmaster", { event: "BLOCKED" })).toMatchObject({ ok: true });
  });

  it("APPROVED in the valid list names the role whose PLAN is being answered", async () => {
    const h = await setup("unrouted-plan", GATED);
    await h.kickoff();
    await h.emit("build", { event: "PLAN", body: "three steps" });
    const res = await h.emit("taskmaster", { event: "OK_GO" });
    expect(res.valid).toContain("APPROVED (role: build)");
  });
});

describe("§1 PLAN_APPROVED is APPROVED", () => {
  it("reaches the planning role as `approved: go on`, role taken from the PLAN", async () => {
    const h = await setup("alias", GATED);
    await h.kickoff();
    await h.emit("build", { event: "PLAN", body: "three steps" });
    await h.runtime.end(key("alias", "build"));
    const res = await h.emit("taskmaster", { event: "PLAN_APPROVED", body: "go ahead" });
    expect(res).toMatchObject({ ok: true, routedTo: "build" });
    expect(h.events().findLast((e) => e.kind === "emit")).toMatchObject({
      event: "APPROVED",
      from: "taskmaster",
      to: "build",
    });
    expect(h.lastTo("build")).toMatch(/EVENT APPROVED[\s\S]*approved: go on/);
  });

  it("no other alias: PLAN_OK is refused", async () => {
    const h = await setup("alias-only", GATED);
    expect(await h.emit("taskmaster", { event: "PLAN_OK", role: "build" })).toMatchObject({
      ok: false,
    });
  });
});

describe("§2 a lead's turn without a routed event", () => {
  /** The lead has an unanswered input: build's BLOCKED. */
  async function leadOwes(h: Awaited<ReturnType<typeof setup>>, id: string) {
    await h.runtime.end(key(id, "taskmaster")); // kickoff: nothing owed
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT, id)).toHaveLength(0);
    await h.emit("build", { event: "BLOCKED", body: "which file?" }, id);
    await h.runtime.end(key(id, "build"));
  }

  it("root: re-prompted once at once; second miss -> BLOCKED upstream with the reason", async () => {
    const id = "lead-root";
    const h = await setup(id);
    await leadOwes(h, id);
    const before = h.runsTo("taskmaster").length;
    await h.runtime.end(key(id, "taskmaster")); // text only
    expect(h.runsTo("taskmaster")).toHaveLength(before + 1);
    const reprompt = h.lastTo("taskmaster");
    expect(reprompt).toContain(
      "Your turn ended without a routed event. Answer BLOCKED from build by calling swarm_emit; valid: ",
    );
    expect(reprompt).toContain("RETRY (role: build|audit|test)");
    expect(reprompt).toMatch(/never delivered to anyone/);
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT)).toMatchObject([{ data: { attempt: 1 } }]);

    await h.runtime.end(key(id, "taskmaster")); // text only again
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT)).toMatchObject([
      { data: { attempt: 1 } },
      { data: { attempt: 2, escalated: true } },
    ]);
    const up = h.runtime.runs.filter((r) => r.sessionKey === UP);
    expect(up).toHaveLength(1);
    expect(up[0]?.message).toMatch(/EVENT BLOCKED/);
    expect(up[0]?.message).toContain(LEAD_MISS_REASON);
    // No third prompt: once escalated, the lead is not driven again for the same input.
    expect(h.runsTo("taskmaster")).toHaveLength(before + 1);
  });

  it("a routed emit in the re-prompted turn answers it: no escalation", async () => {
    const id = "lead-answers";
    const h = await setup(id);
    await leadOwes(h, id);
    await h.runtime.end(key(id, "taskmaster"));
    await h.emit("taskmaster", { event: "RETRY", role: "build", body: "edit greet.ts" });
    await h.runtime.end(key(id, "taskmaster"));
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT)).toHaveLength(1);
    expect(h.runtime.runs.filter((r) => r.sessionKey === UP)).toHaveLength(0);
  });

  it("child: second miss goes to the parent lead, not upstream", async () => {
    const root = "lead-parent";
    const h = await setup(root);
    await h.kickoff();
    const child = await spawnChild(
      h.engine,
      root,
      holonYaml("lane-a").replace(/upstream:[\s\S]*$/, ""),
    );
    const cid = child.taskId;
    await h.kickoff(cid);
    await h.emit("build", { event: "BLOCKED", body: "which file?" }, cid);
    await h.runtime.end(key(cid, "build"));
    await h.runtime.end(key(cid, "taskmaster"));
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT, cid)).toHaveLength(1);
    await h.runtime.end(key(cid, "taskmaster"));
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT, cid)).toHaveLength(2);
    expect(h.named("CHILD_BLOCKED", root)).toMatchObject([{ to: "taskmaster" }]);
    expect(h.lastTo("taskmaster", root)).toContain(LEAD_MISS_REASON);
    expect(h.runtime.runs.filter((r) => r.sessionKey === UP)).toHaveLength(0);
  });

  it("a lead with nothing owed (kickoff, a worker still busy) is not re-prompted", async () => {
    const h = await setup("lead-nothing");
    await h.runtime.end(key("lead-nothing", "taskmaster"));
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT)).toHaveLength(0);
  });
});

describe("§3 a worker waiting on a plan is never forgotten", () => {
  it("the idle sweep makes the lead owe the PLAN's answer, not the worker idle", async () => {
    const id = "plan-owed";
    const h = await setup(id, GATED);
    await h.kickoff();
    await h.emit("build", { event: "PLAN", body: "three steps" });
    await h.runtime.end(key(id, "build"));
    // The lead's turn on the PLAN ends text only: re-prompted at once (§2).
    await h.runtime.end(key(id, "taskmaster"));
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT)).toMatchObject([{ data: { input: "PLAN" } }]);
    expect(h.lastTo("taskmaster")).toContain("Answer PLAN from build");
    // The run end of the re-prompt is lost: only the sweep can notice.
    const handler = h.engine.runEndHandler;
    h.engine.runEndHandler = undefined;
    await h.runtime.settleAll();
    h.engine.runEndHandler = handler;
    startIdleSweep(h.engine, (t) => openChildrenOf(h.stateDir, t));
    await h.clock.advance(IDLE_SWEEP_MS);
    expect(h.named(LEAD_EXIT_WITHOUT_EMIT)).toMatchObject([
      { data: { attempt: 1 } },
      { data: { attempt: 2, escalated: true, reason: "plan-unanswered" } },
    ]);
    expect(h.named(RESUMED_IDLE).filter((e) => e.data?.role === "build")).toHaveLength(0);
    expect(h.runtime.runs.filter((r) => r.sessionKey === UP).at(-1)?.message).toContain(
      LEAD_MISS_REASON,
    );
    h.engine.timers.stopAll();
  });
});

describe("§4 briefs", () => {
  it("the lead brief lists every event with its arguments and the final rule", async () => {
    const h = await setup("brief-lead");
    const brief = String(h.runsTo("taskmaster").at(-1)?.extraSystemPrompt);
    expect(brief).toContain(
      "Events you may emit (with their arguments): BUILD_DONE, AUDIT_FAIL, AUDIT_PASS, " +
        "TEST_FAIL, DONE, BLOCKED, FAILED, RETRY (role: <role>), APPROVED (role: <role>).",
    );
    expect(brief).toContain("<role> is one of: build, audit, test.");
    expect(brief).toContain(LEAD_FINAL_RULE);
    expect(LEAD_FINAL_RULE).toBe("End every turn with swarm_emit; plain text reaches nobody.");
  });

  it("the worker brief carries the plan rule and its emittable events", async () => {
    const h = await setup("brief-worker");
    const brief = String(h.runsTo("build").at(-1)?.extraSystemPrompt);
    expect(brief).toContain(WORKER_PLAN_RULE);
    expect(WORKER_PLAN_RULE).toBe(
      "Write a plan if useful, then start; emit PLAN only when the contract has `approve: [plan]`.",
    );
    expect(brief).toContain("Events you may emit: BUILD_DONE, BLOCKED, PLAN.");
    expect(briefFor(h.engine.loadState("brief-worker").contract, "test")).toContain(
      "Events you may emit: TEST_FAIL, TEST_PASS, BLOCKED, PLAN.",
    );
  });
});

describe("§4 PLAN without approve: [plan] does not stop the worker", () => {
  it("routed to the lead as information; the worker goes on in the same turn", async () => {
    const id = "plan-info";
    const h = await setup(id);
    await h.kickoff();
    const res = await h.emit("build", { event: "PLAN", body: "three steps" });
    expect(res).toMatchObject({ ok: true, routedTo: "taskmaster", notice: PLAN_INFO_NOTICE });
    expect(h.lastTo("taskmaster")).toMatch(/plan for information \(no approval needed\)/);
    // The worker does not wait: it hands its build on in the same turn; nothing is owed.
    expect(await h.emit("build", { event: "BUILD_DONE", sha: "c1" })).toMatchObject({
      routedTo: "audit",
    });
    await h.runtime.end(key(id, "build"));
    expect(h.named("WORKER_EXIT_WITHOUT_EMIT")).toHaveLength(0);
    expect(h.named(PLAN_NOTED)).toHaveLength(0);
  });

  it("a worker whose turn still ended on it is told to go on by the idle sweep", async () => {
    const id = "plan-info-idle";
    const h = await setup(id);
    await h.kickoff();
    await h.emit("build", { event: "PLAN", body: "three steps" });
    await h.runtime.end(key(id, "build"));
    await h.emit("taskmaster", { event: "BLOCKED", body: "unrelated question upstream" });
    await h.runtime.settleAll();
    const builds = h.runsTo("build").length;
    startIdleSweep(h.engine, (t) => openChildrenOf(h.stateDir, t));
    await h.clock.advance(IDLE_SWEEP_MS);
    expect(h.named(PLAN_NOTED)).toMatchObject([{ to: "build" }]);
    expect(h.runsTo("build")).toHaveLength(builds + 1);
    expect(h.lastTo("build")).toMatch(/EVENT PLAN_NOTED[\s\S]*go on with the work now/);
    h.engine.timers.stopAll();
  });

  it("with approve: [plan] the worker waits; the PLAN is for approval", async () => {
    const id = "plan-gated";
    const h = await setup(id, GATED);
    await h.kickoff();
    const res = await h.emit("build", { event: "PLAN", body: "three steps" });
    expect(res.notice).toBeUndefined();
    expect(h.lastTo("taskmaster")).toMatch(/plan for approval/);
    const builds = h.runsTo("build").length;
    await h.runtime.end(key(id, "build"));
    expect(h.runsTo("build")).toHaveLength(builds);
    expect(h.named(PLAN_NOTED)).toHaveLength(0);
  });

  it("a worker that ends on a PLAN again after being told to go on goes to the lead (no loop)", async () => {
    const id = "plan-again";
    const h = await setup(id);
    await h.kickoff();
    await h.emit("build", { event: "PLAN" });
    await h.runtime.end(key(id, "build"));
    await h.emit("taskmaster", { event: "BLOCKED", body: "unrelated question upstream" });
    await h.runtime.settleAll();
    startIdleSweep(h.engine, (t) => openChildrenOf(h.stateDir, t));
    await h.clock.advance(IDLE_SWEEP_MS);
    await h.emit("build", { event: "PLAN", body: "the same plan" });
    await h.runtime.end(key(id, "build"));
    await h.runtime.settleAll();
    await h.clock.advance(IDLE_SWEEP_MS);
    expect(h.named(PLAN_NOTED).map((e) => e.to)).toEqual(["build", "taskmaster"]);
    expect(h.lastTo("taskmaster")).toMatch(/RETRY \(role: build\)/);
    await h.clock.advance(IDLE_SWEEP_MS * 3);
    expect(h.named(PLAN_NOTED)).toHaveLength(2);
    h.engine.timers.stopAll();
  });
});

/**
 * The live stall: an agent lead answered a builder's PLAN with `PLAN_APPROVED` (the table has
 * APPROVED). The old engine logged it as unrouted and told the lead it succeeded; the builder
 * waited 42 minutes for an answer that never came. The fixture is that log up to the lead's
 * emit, with bodies, shas and ids replaced by placeholders and times relative to the start.
 */
describe("§5 replay of the live stall", () => {
  const FIXTURE = path.join(import.meta.dirname, "fixtures", "live-stall-plan-approved.jsonl");
  type Row = Omit<SwarmEvent, "ts" | "taskId"> & { t: number };
  const rows = fs
    .readFileSync(FIXTURE, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Row);
  const lastEmit = rows.at(-1)!;

  it("the fixture is the stall: PLAN from build, then the lead's PLAN_APPROVED 18 min later", () => {
    const plan = rows.find((r) => r.kind === "emit" && r.event === "PLAN")!;
    expect(plan).toMatchObject({ from: "build", to: "taskmaster" });
    expect(lastEmit).toMatchObject({ kind: "emit", event: "PLAN_APPROVED", from: "taskmaster" });
    expect(lastEmit.t - plan.t).toBeGreaterThan(15 * 60);
    expect(rows.filter((r) => r.event === "RESUMED_IDLE")).toHaveLength(4);
  });

  it("with the fix the builder receives the approval and the holon goes on without operator help", async () => {
    const id = "live-stall";
    const h = await setup(id, "", { start: false });
    // Rebuild the holon as the log left it just before the lead's emit: the holon file, the
    // index, and the log (every row but the lead's PLAN_APPROVED).
    const dir = taskDirFor(h.stateDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "holon.yaml"), holonYaml(id));
    const start = Date.UTC(2026, 11, 7, 8, 0);
    const toEvent = ({ t, ...r }: Row): SwarmEvent => ({ ...r, ts: start + t * 1000, taskId: id });
    fs.writeFileSync(
      path.join(dir, "events.jsonl"),
      rows
        .slice(0, -1)
        .map((r) => `${JSON.stringify(toEvent(r))}\n`)
        .join(""),
    );
    fs.writeFileSync(
      path.join(h.stateDir, "swarm", "tasks.json"),
      JSON.stringify({ [id]: { status: "open", sha: rows.at(-2)?.sha ?? SHA } }),
    );

    // The lead makes the same call it made live.
    const res = await h.emit("taskmaster", {
      event: lastEmit.event,
      sha: lastEmit.sha,
      body: lastEmit.body,
    });
    expect(res).toMatchObject({ ok: true, routedTo: "build" });
    const approval = h.lastTo("build");
    expect(approval).toMatch(/FROM taskmaster \| TO build/);
    expect(approval).toMatch(/EVENT APPROVED[\s\S]*approved: go on/);
    expect(approval).toContain(lastEmit.body);

    // The holon goes on: build hands its work to audit, audit to test, test to the lead,
    // the lead reports DONE; nobody outside the holon is asked for anything on the way.
    await h.runtime.end(key(id, "taskmaster"));
    await h.emit("build", { event: "BUILD_DONE", sha: "c2" });
    await h.runtime.end(key(id, "build"));
    await h.emit("audit", { event: "AUDIT_PASS", sha: "c2" });
    await h.runtime.end(key(id, "audit"));
    await h.emit("test", { event: "TEST_PASS", sha: "c2" });
    await h.runtime.end(key(id, "test"));
    await h.emit("taskmaster", { event: "DONE", sha: "c2", body: "all parts built" });
    await h.runtime.settleAll();
    expect(readTasksIndex(h.stateDir)[id]?.status).toBe("done");
    expect(h.named("OPERATOR")).toHaveLength(0);
    expect(h.named(EMIT_UNROUTED)).toHaveLength(0);
    const up = h.runtime.runs.filter((r) => r.sessionKey === UP).map((r) => r.message);
    expect(up).toHaveLength(1);
    expect(up[0]).toMatch(/EVENT DONE/);
  });

  it("the old wrong name alone, with the alias gone, would be refused, not lost", async () => {
    const h = await setup("live-stall-refused");
    const res = await h.emit("taskmaster", { event: "APPROVED_PLAN" });
    expect(res).toMatchObject({ ok: false });
    expect(res.valid).toContain("APPROVED (role: build|audit|test)");
  });
});
