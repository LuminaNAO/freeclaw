import type { SwarmEngine, TaskState } from "./engine.js";
import type { Holon } from "./holon.js";
import { emittableEvents, TASKMASTER, type RouteRow } from "./routing.js";
import { laneRoleOf } from "./sessions.js";
import type { SwarmEvent } from "./store.js";

// Swarm finality (docs/design/swarm-finality.md; ARCH §5.4, §6.2, §6.3): every turn ends in a
// routed event. An unrouted emit is refused with the valid list; a lead turn that ends without
// a routed event while it owes an answer is re-prompted once at once, then escalated; a worker
// waiting on a PLAN is never forgotten; a PLAN without `approve: [plan]` never stops a worker.

/** The one alias the design allows: `PLAN_APPROVED` is `APPROVED`. */
export const EVENT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  PLAN_APPROVED: "APPROVED",
});

/** Logged (never routed) when an emit has no route; the emitter may emit again. */
export const EMIT_UNROUTED = "EMIT_UNROUTED";
/** A lead turn ended without a routed event while it owed an answer (§2). */
export const LEAD_EXIT_WITHOUT_EMIT = "LEAD_EXIT_WITHOUT_EMIT";
/** A worker's PLAN went to the lead as information only; the worker is told to go on (§4). */
export const PLAN_NOTED = "PLAN_NOTED";

/** The reason a root lead's automatic BLOCKED carries (§2). */
export const LEAD_MISS_REASON = "lead turn ended without a routed event twice";

/** The line a worker gets for a PLAN in a holon without `approve: [plan]` (§4). */
export const PLAN_INFO_NOTICE =
  "PLAN sent to the lead as information only (this holon has no `approve: [plan]`): do not " +
  "wait for an answer; go on with the work now and end with your result event.";

export const LEAD_FINAL_RULE = "End every turn with swarm_emit; plain text reaches nobody.";
export const WORKER_PLAN_RULE =
  "Write a plan if useful, then start; emit PLAN only when the contract has `approve: [plan]`.";

export function canonicalEvent(event: string): string {
  return EVENT_ALIASES[event] ?? event;
}

/** §4: the holon's canon asks for the lead's yes on a plan. */
export function planNeedsApproval(holon: Pick<Holon, "canon">): boolean {
  return holon.canon?.approve.includes("plan") ?? false;
}

/**
 * Swarm finality §4: an information-only PLAN the worker's turn ended on, with nothing sent to
 * that worker since: the worker is not waiting for anyone, so the sweep tells it to go on.
 */
export function idlePlanInfo(
  state: Pick<TaskState, "events" | "holon">,
  role: string,
): SwarmEvent | undefined {
  if (planNeedsApproval(state.holon)) {
    return undefined;
  }
  const last = state.events.findLast((e) => e.kind === "emit" && e.from === role);
  if (last?.event !== "PLAN" || !last.to) {
    return undefined;
  }
  const sinceInput = state.events.some(
    (e) => e.seq > last.seq && e.to === role && (e.kind === "emit" || e.kind === "system"),
  );
  return sinceInput ? undefined : last;
}

/** The worker was already told to go on after its previous PLAN, and ended on a PLAN again. */
export function planNotedBefore(events: SwarmEvent[], role: string, planSeq: number): boolean {
  const prevNote = events.findLast(
    (e) => e.seq < planSeq && e.kind === "system" && e.event === PLAN_NOTED && e.to === role,
  );
  if (!prevNote) {
    return false;
  }
  return !events.some(
    (e) =>
      e.seq > prevNote.seq &&
      e.seq < planSeq &&
      e.to === role &&
      (e.kind === "emit" || e.kind === "system"),
  );
}

/**
 * §4: a worker's turn ended on a PLAN for information. It is told at once to go on (a
 * PLAN_NOTED input); if it ends on a PLAN again right after that, the lead is told once and
 * owes it an answer, so it never loops. Returns who was told. Caller holds the task lock.
 */
export async function notePlanInfo(
  engine: SwarmEngine,
  state: TaskState,
  role: string,
): Promise<string | undefined> {
  const plan = idlePlanInfo(state, role);
  if (!plan) {
    return undefined;
  }
  const taskId = state.contract.id;
  const sha = plan.sha ?? state.sha;
  if (planNotedBefore(state.events, role, plan.seq)) {
    if (state.events.some((e) => e.event === PLAN_NOTED && e.data?.plan === plan.seq)) {
      return undefined;
    }
    await engine.notify(taskId, state, {
      event: PLAN_NOTED,
      from: role,
      sha,
      body:
        `worker ${role} ended its turn on a PLAN again after it was told to go on (this holon ` +
        `has no \`approve: [plan]\`). Answer it: swarm_emit RETRY (role: ${laneRoleOf(role)}) ` +
        "with what to do, or BLOCKED.",
      data: { role, plan: plan.seq, repeated: true },
    });
    return TASKMASTER;
  }
  const rec = engine.record(taskId, {
    kind: "system",
    event: PLAN_NOTED,
    from: "swarm",
    to: role,
    sha,
    body: PLAN_INFO_NOTICE,
    data: { plan: plan.seq },
  });
  await engine.sendTo(taskId, state, {
    to: role,
    from: "swarm",
    event: PLAN_NOTED,
    sha,
    body: PLAN_INFO_NOTICE,
    seqs: [rec.seq],
  });
  return role;
}

/**
 * Inputs to the lead that ask nothing of it: the kickoff, "wait" notices, the swarm's own
 * re-prompts and notices about things already escalated. Every other input to the lead is
 * answered by a routed event (§2).
 */
const NO_ANSWER_OWED = new Set([
  "TASK_STARTED",
  "ROUND_STARTED",
  "LANE_WAITING",
  "LEAD_CHANGED",
  "MODEL_MISMATCH",
  LEAD_EXIT_WITHOUT_EMIT,
]);

/** A routed emit: logged as kind emit with a target (refused emits are never kind emit). */
function routedEmit(e: SwarmEvent, from: string): boolean {
  return e.kind === "emit" && e.from === from && e.to !== null && e.to !== undefined;
}

/**
 * §3: PLANs that wait for the lead's answer: a worker's last emit is a PLAN and no APPROVED or
 * RETRY to its lane has been routed since. With `approve: [plan]` the worker waits for it;
 * without, the worker goes on (§4), but the lead still owes the answer.
 */
export function pendingPlans(state: Pick<TaskState, "events">): SwarmEvent[] {
  const lastEmit = new Map<string, SwarmEvent>();
  for (const e of state.events) {
    if (e.kind === "emit" && e.from && e.from !== TASKMASTER) {
      lastEmit.set(e.from, e);
    }
  }
  return [...lastEmit.values()]
    .filter((plan) => plan.event === "PLAN")
    .filter(
      (plan) =>
        !state.events.some(
          (e) =>
            e.seq > plan.seq &&
            routedEmit(e, TASKMASTER) &&
            (e.event === "APPROVED" || e.event === "RETRY") &&
            (e.to === laneRoleOf(plan.from ?? "") || e.to === plan.from),
        ),
    )
    .toSorted((a, b) => a.seq - b.seq);
}

/** The lane role whose PLAN an APPROVED without `role` answers: the latest pending one. */
export function planRoleToAnswer(state: Pick<TaskState, "events">): string | undefined {
  const plan = pendingPlans(state).at(-1);
  if (plan?.from) {
    return laneRoleOf(plan.from);
  }
  // Once answered, the latest PLAN from a worker is still the one meant.
  const last = state.events.findLast(
    (e) => e.kind === "emit" && e.event === "PLAN" && e.from && e.from !== TASKMASTER,
  );
  return last?.from ? laneRoleOf(last.from) : undefined;
}

/**
 * §1/§4: what a role can emit, with arguments, e.g. `APPROVED (role: build)`. For the lead the
 * `role` of APPROVED names the PLAN being answered when there is one; otherwise the workers.
 */
export function validEventsFor(
  state: Pick<TaskState, "events" | "contract">,
  from: string,
): string[] {
  const workers = Object.keys(state.contract.workers).join("|") || "<role>";
  return emittableEvents(state.contract.routes, laneRoleOf(from), (event) =>
    event === "APPROVED" ? (planRoleToAnswer(state) ?? workers) : workers,
  );
}

/** Brief form: every event a role can emit, with its arguments, `<role>` as written (§4). */
export function briefEvents(routes: readonly RouteRow[], from: string): string[] {
  return emittableEvents(routes, from);
}

/** What the lead owes an answer to: the oldest pending PLAN, else its latest unanswered input. */
export type Owed = { seq: number; event: string; from: string };

/**
 * How a CHILD_* report is answered outside this holon's log: the lead answers a child with
 * swarm_holon (logged as PARENT in the child), and a child report while siblings are still
 * open asks for nothing yet (the lead cannot report DONE until they close).
 */
export type LeadView = {
  openChildren: () => string[];
  childAnswered: (child: string, afterTs: number) => boolean;
  /** Another participant has a turn running, queued or scheduled. */
  othersBusy: () => boolean;
};

const nothingElse: LeadView = {
  openChildren: () => [],
  childAnswered: () => false,
  othersBusy: () => false,
};

function childReportOwed(e: SwarmEvent, view: LeadView): boolean {
  const child = typeof e.data?.child === "string" ? e.data.child : undefined;
  if (!child) {
    return true;
  }
  const open = view.openChildren();
  if (open.includes(child)) {
    // A child waiting on its parent (CHILD_BLOCKED) is answered by swarm_holon answer/cancel.
    return !view.childAnswered(child, e.ts);
  }
  // The child is closed: the lead owes its next step only once no sibling is still running.
  return open.length === 0;
}

export function leadOwes(
  state: Pick<TaskState, "events" | "holon">,
  view: LeadView = nothingElse,
): Owed | undefined {
  const plan = pendingPlans(state)[0];
  if (plan) {
    return { seq: plan.seq, event: plan.event, from: plan.from ?? "?" };
  }
  const lastAnswer = state.events.findLast((e) => routedEmit(e, TASKMASTER))?.seq ?? 0;
  const input = state.events.findLast(
    (e) =>
      e.seq > lastAnswer &&
      e.to === TASKMASTER &&
      (e.kind === "emit" || e.kind === "system") &&
      e.from !== TASKMASTER &&
      !NO_ANSWER_OWED.has(e.event),
  );
  if (!input || (input.event.startsWith("CHILD_") && !childReportOwed(input, view))) {
    return undefined;
  }
  // The lead acted on the input by splitting the work into child holons (swarm_holon spawn):
  // the children report back; nothing is owed until they do.
  if (state.events.some((e) => e.seq > input.seq && e.event === "CHILD_SPAWNED")) {
    return undefined;
  }
  // More work while the holon is busy is folded into the next handoff; on an idle holon the
  // lead must hand it to someone, or nothing would ever run it.
  if (input.event === "WORK_ADDED" && view.othersBusy()) {
    return undefined;
  }
  return { seq: input.seq, event: input.event, from: input.from ?? "swarm" };
}

/** Misses already logged for one owed input. */
export function leadMissesFor(events: SwarmEvent[], inputSeq: number): number {
  return events.filter(
    (e) =>
      e.kind === "system" && e.event === LEAD_EXIT_WITHOUT_EMIT && e.data?.inputSeq === inputSeq,
  ).length;
}

export function leadReprompt(owed: Owed, valid: string[]): string {
  return (
    `Your turn ended without a routed event. Answer ${owed.event} from ${owed.from} by calling ` +
    `swarm_emit; valid: ${valid.join(", ")}. Text you write is never delivered to anyone.`
  );
}

/**
 * §2: the lead's turn ended without a routed event while it owes `owed`. First miss: re-prompt
 * once, at once (queued behind the ending run). Second miss: escalate; a child's lead goes to
 * its parent lead, a root lead's holon reports BLOCKED upstream. Caller holds the task lock.
 */
export async function handleLeadMiss(
  engine: SwarmEngine,
  state: TaskState,
  owed: Owed,
  reason: "text-only" | "plan-unanswered",
): Promise<"re-prompted" | "escalated" | "none"> {
  const taskId = state.contract.id;
  const misses = leadMissesFor(state.events, owed.seq);
  if (misses >= 2) {
    return "none";
  }
  if (misses === 0) {
    await engine.notify(taskId, state, {
      event: LEAD_EXIT_WITHOUT_EMIT,
      body: leadReprompt(owed, validEventsFor(state, TASKMASTER)),
      data: { inputSeq: owed.seq, input: owed.event, inputFrom: owed.from, attempt: 1, reason },
    });
    return "re-prompted";
  }
  engine.record(taskId, {
    kind: "system",
    event: LEAD_EXIT_WITHOUT_EMIT,
    from: "swarm",
    sha: state.sha,
    data: {
      inputSeq: owed.seq,
      input: owed.event,
      inputFrom: owed.from,
      attempt: 2,
      reason,
      escalated: true,
    },
  });
  await engine.toUpstream(
    taskId,
    state,
    {
      event: "BLOCKED",
      from: TASKMASTER,
      sha: state.sha,
      body: `${LEAD_MISS_REASON} (unanswered: ${owed.event} from ${owed.from}).`,
    },
    { force: true },
  );
  return "escalated";
}

/**
 * §3: the idle sweep's view of a PLAN still waiting for the lead after the lead's next turn:
 * the lead owes the answer. Returns the PLAN when the lead has had a turn since the PLAN (and
 * since its last re-prompt) and the swarm has not escalated it yet.
 */
export function planOwedAfterLeadTurn(
  state: Pick<TaskState, "events" | "holon">,
): Owed | undefined {
  const plan = pendingPlans(state)[0];
  if (!plan) {
    return undefined;
  }
  const since = Math.max(
    plan.seq,
    state.events.findLast(
      (e) =>
        e.kind === "system" && e.event === LEAD_EXIT_WITHOUT_EMIT && e.data?.inputSeq === plan.seq,
    )?.seq ?? 0,
  );
  const leadTurn = state.events.some(
    (e) => e.seq > since && e.kind === "send" && e.event === "DELIVERED" && e.to === TASKMASTER,
  );
  if (!leadTurn || leadMissesFor(state.events, plan.seq) >= 2) {
    return undefined;
  }
  return { seq: plan.seq, event: plan.event, from: plan.from ?? "?" };
}
