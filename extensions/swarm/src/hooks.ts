import type {
  PluginHookAgentContext,
  PluginHookBeforeToolCallEvent,
  PluginHookLlmInputEvent,
  PluginHookMessageContext,
  PluginHookMessageReceivedEvent,
  PluginHookMessageSendingEvent,
  PluginHookToolContext,
} from "openclaw/plugin-sdk/swarm";
import { openChildrenOf } from "./children.js";
import type { RunEnd } from "./delivery.js";
import { SWARM_EMIT_TOOL } from "./emit.js";
import { lastInputSeqFor, type SwarmEngine, type TaskState } from "./engine.js";
import { handleLeadMiss, leadOwes } from "./finality.js";
import { handleRunError, runErrorOf, sessionRolesOf } from "./heal.js";
import { isMemberRole, RELAY_ROLE } from "./holon.js";
import { onRelayRunEnd, relayMemberReply, relayModelOf } from "./relay.js";
import { TASKMASTER } from "./routing.js";
import { isSwarmSessionKey, laneRoleOf, parseSwarmSessionKey } from "./sessions.js";
import { readEvents, readTasksIndex, type SwarmEvent } from "./store.js";

// Run end: exit enforcement and run errors (ARCH §5, §7, §7.1), plus the model check (ARCH §3, §10.5).
// A run is over when the gateway reports the whole run settled (mailbox), never earlier.

export type FollowUp = "re-prompt" | "escalate";

export { isQuotaError } from "./heal.js";

function countSince(events: SwarmEvent[], name: string, role: string, inputSeq: number): number {
  return events.filter((e) => e.event === name && e.from === role && e.seq > inputSeq).length;
}

/** First silent end for an input → re-prompt; any further one → escalate. */
export function decideFollowUp(
  events: SwarmEvent[],
  role: string,
  inputSeq = lastInputSeqFor(events, role) ?? 0,
): FollowUp {
  return countSince(events, "WORKER_EXIT_WITHOUT_EMIT", role, inputSeq) <= 1
    ? "re-prompt"
    : "escalate";
}

/** A child holon got its parent lead's answer (PARENT) after `afterTs`, or is closed. */
export function childAnsweredAfter(engine: SwarmEngine, child: string, afterTs: number): boolean {
  if (readTasksIndex(engine.stateDir)[child]?.status !== "open") {
    return true;
  }
  try {
    return readEvents(engine.stateDir, child).some(
      (e) => e.kind === "system" && e.event === "PARENT" && e.ts >= afterTs,
    );
  } catch {
    return false;
  }
}

/** Swarm finality §2: what the lead's owed answer depends on outside its own log. */
export function leadView(engine: SwarmEngine, state: TaskState) {
  const taskId = state.contract.id;
  return {
    openChildren: () => openChildrenOf(engine.stateDir, taskId),
    childAnswered: (child: string, afterTs: number) => childAnsweredAfter(engine, child, afterTs),
    othersBusy: () =>
      sessionRolesOf(state.holon).some(
        (r) => r !== TASKMASTER && !engine.mailbox.isIdle(engine.sessionKey(taskId, r)),
      ),
  };
}

/** Seq of the DELIVERED event that started this run, if the swarm started it. */
function deliverySeqFor(events: SwarmEvent[], runId: string): number | undefined {
  return events.findLast((e) => e.kind === "send" && e.data?.runId === runId)?.seq;
}

export function createSwarmHooks(getEngine: () => SwarmEngine | undefined) {
  const recordedModelRuns = new Set<string>();

  /** Attach to an engine so every settled run it started comes here. */
  function attach(engine: SwarmEngine) {
    engine.runEndHandler = (end) => onRunEnd(engine, end);
  }

  async function onRunEnd(engine: SwarmEngine, end: RunEnd) {
    const ref = parseSwarmSessionKey(end.sessionKey);
    if (!ref || end.status === "aborted") {
      return; // aborts are urgent stops or a wrong-model stop, already handled
    }
    // ARCH §7.1.1-3: a provider error is a run error whatever the run status says, for every
    // participant (lead and relay included); it is retried, never read as silence.
    const errored = await engine.locks.run(ref.taskId, async () => {
      let state: TaskState;
      try {
        state = engine.loadState(ref.taskId);
      } catch {
        return true;
      }
      if (state.status !== "open") {
        return true;
      }
      const reason = await runErrorOf(engine, ref.taskId, ref.role, end);
      if (reason === undefined) {
        return false;
      }
      await handleRunError(engine, state, ref.role, end, reason);
      return true;
    });
    if (errored) {
      return;
    }
    if (ref.role === RELAY_ROLE) {
      // ARCH §10a.3: the relay's own exit enforcement (re-prompt once, then BLOCKED).
      await onRelayRunEnd(engine, ref.taskId, end);
      return;
    }
    await engine.locks.run(ref.taskId, async () => {
      let state: TaskState;
      try {
        state = engine.loadState(ref.taskId);
      } catch {
        return;
      }
      if (state.status !== "open") {
        return;
      }
      // Emitted = the role logged a routed emit after the delivery that started this run
      // (a refused emit is never logged as an emit: swarm finality §1).
      const since = deliverySeqFor(state.events, end.runId) ?? 0;
      const own = state.events.filter(
        (e) => e.kind === "emit" && e.from === ref.role && e.seq > since,
      );
      if (own.length > 0) {
        await recheckMemberLane(engine, ref);
        return;
      }
      if (ref.role === TASKMASTER) {
        if (!(await handleTaskmasterSilence(engine, state))) {
          await handleLeadSilence(engine, state, end.runId);
        }
        return;
      }
      const inputSeq = lastInputSeqFor(state.events, ref.role) ?? 0;
      engine.record(ref.taskId, {
        kind: "system",
        event: "WORKER_EXIT_WITHOUT_EMIT",
        from: ref.role,
        sha: state.sha,
      });
      const events = engine.loadState(ref.taskId).events;
      const action = decideFollowUp(events, ref.role, inputSeq);
      const body =
        action === "re-prompt"
          ? `worker ${ref.role} ended without exit @ ${state.sha}. Re-prompt it once with ` +
            `swarm_emit RETRY (role: ${ref.role}).`
          : `worker ${ref.role} ended without exit @ ${state.sha} again after a re-prompt. ` +
            `Escalate now: swarm_emit BLOCKED with the reason.`;
      await engine.notify(ref.taskId, state, {
        event: "WORKER_EXIT_WITHOUT_EMIT",
        body,
      });
      await recheckMemberLane(engine, ref);
    });
  }

  /** ARCH §4.7.1: a fanned-out member's turn ended; nobody may be left waiting on nothing. */
  async function recheckMemberLane(engine: SwarmEngine, ref: { taskId: string; role: string }) {
    const lane = laneRoleOf(ref.role);
    if (ref.role === TASKMASTER || lane === ref.role) {
      return; // the lead, or a single-member lane: no join to wait on
    }
    await engine.recheckLane(ref.taskId, lane, { ending: ref.role });
  }

  /** If the taskmaster itself ends silently while an escalation is pending, escalate for it. */
  async function handleTaskmasterSilence(engine: SwarmEngine, state: TaskState): Promise<boolean> {
    const last = [...state.events]
      .toReversed()
      .find((e) => e.to === TASKMASTER && e.kind !== "send");
    if (last?.event !== "WORKER_EXIT_WITHOUT_EMIT" || !/Escalate now/.test(last.body ?? "")) {
      return false;
    }
    await engine.toUpstream(state.contract.id, state, {
      event: "BLOCKED",
      from: TASKMASTER,
      sha: state.sha,
      body: `escalated by swarm: ${last.body}`,
    });
    return true;
  }

  /**
   * Swarm finality §2: an agent lead's turn ended without a routed event while it owes an
   * answer to an input it has seen: re-prompt once at once, then escalate. An input still
   * queued for the lead gives it another turn first; nothing is decided until that ends.
   */
  async function handleLeadSilence(engine: SwarmEngine, state: TaskState, runId: string) {
    if (isMemberRole(state.holon, TASKMASTER)) {
      return; // a member lead speaks through the relay, which has its own enforcement
    }
    const sessionKey = engine.sessionKey(state.contract.id, TASKMASTER);
    if (engine.mailbox.hasPending(sessionKey) || engine.mailbox.isHeld(sessionKey)) {
      return;
    }
    const owed = leadOwes(state, leadView(engine, state));
    if (!owed) {
      return;
    }
    const delivery = state.events.findLast((e) => e.kind === "send" && e.data?.runId === runId);
    const seen = Array.isArray(delivery?.data?.seqs)
      ? Math.max(...(delivery.data.seqs as number[]), delivery.seq)
      : Number.POSITIVE_INFINITY;
    if (owed.seq > seen) {
      return; // the owed input reached the lead after this run started
    }
    await handleLeadMiss(engine, state, owed, "text-only");
  }

  async function onLlmInput(event: PluginHookLlmInputEvent, ctx: PluginHookAgentContext) {
    if (!isSwarmSessionKey(ctx.sessionKey)) {
      return;
    }
    const engine = getEngine();
    const ref = parseSwarmSessionKey(ctx.sessionKey);
    if (!engine || !ref) {
      return;
    }
    const isLead = ref.role === TASKMASTER;
    // The lead is checked when its holon names a lead model (ARCH §3.2); a v1 holon's lead
    // is the gateway default, so there is nothing to check against (§11).
    const runKey = `${ctx.sessionKey}:${event.runId}`;
    if (recordedModelRuns.has(runKey)) {
      return;
    }
    recordedModelRuns.add(runKey);
    await engine.locks.run(ref.taskId, async () => {
      let state: TaskState;
      try {
        state = engine.loadState(ref.taskId);
      } catch {
        return;
      }
      if (isLead && state.holon.v1) {
        return; // v1: the taskmaster runs the gateway default model, as before (§11)
      }
      const observed = `${event.provider}/${event.model}`;
      engine.record(ref.taskId, {
        kind: "system",
        event: "MODEL_OBSERVED",
        from: ref.role,
        data: { provider: event.provider, model: event.model, runId: event.runId },
      });
      const expectedModel = isLead
        ? state.holon.lead.model
        : ref.role === RELAY_ROLE
          ? relayModelOf(state.holon).model
          : (() => {
              const lane = state.holon.lanes.find((l) => l.role === laneRoleOf(ref.role));
              const models = lane?.models;
              return (
                (models && models.length > 0
                  ? models[
                      // The member's own model in a redundant lane's model cycle (ARCH §4.3).
                      (Number(ref.role.slice(ref.role.lastIndexOf(":") + 1)) || 1) - 1
                    ] || models[0]
                  : undefined) ?? state.contract.workers[laneRoleOf(ref.role)]?.model
              );
            })();
      if (expectedModel && expectedModel !== observed) {
        // ARCH §3: a participant must never silently run on another model. Stop the run,
        // refuse its emits (engine.emit checks MODEL_MISMATCH), and escalate.
        engine.record(ref.taskId, {
          kind: "system",
          event: "MODEL_MISMATCH",
          from: ref.role,
          data: { expected: expectedModel, observed },
        });
        await engine.runtime.subagent.abortSession?.({ sessionKey: ctx.sessionKey ?? "" });
        const who = isLead ? "lead" : "worker";
        const body = `${who} ${ref.role} ran on ${observed}, but its holon model is ${expectedModel}; run stopped`;
        await engine.toUpstream(ref.taskId, state, {
          event: "BLOCKED",
          from: ref.role,
          sha: state.sha,
          body,
        });
        await engine.notify(ref.taskId, state, { event: "MODEL_MISMATCH", body });
      }
    });
  }

  /**
   * ARCH §10a.3: the relay has no tools except swarm_emit (its reply is the emit body, which
   * the swarm posts to the group). Any other tool call from a relay session is blocked.
   */
  function onBeforeToolCall(event: PluginHookBeforeToolCallEvent, ctx: PluginHookToolContext) {
    const ref = parseSwarmSessionKey(ctx.sessionKey);
    if (ref?.role !== RELAY_ROLE || event.toolName === SWARM_EMIT_TOOL) {
      return undefined;
    }
    return {
      block: true,
      blockReason: `the swarm relay may only call ${SWARM_EMIT_TOOL} (ARCH §10a.3)`,
    };
  }

  /**
   * ARCH §3.3: a message in a channel group. When the group is a holon's group, the member's
   * reply goes to that holon's relay; any other message is none of the swarm's business.
   */
  async function onMessageReceived(
    event: PluginHookMessageReceivedEvent,
    ctx: PluginHookMessageContext,
  ) {
    const engine = getEngine();
    const conversation = ctx.conversationId ?? "";
    if (!engine || engine.memberChannels.channels.size === 0 || !conversation) {
      return;
    }
    const channel = (ctx.channelId ?? "").toLowerCase();
    if (!engine.memberChannels.channels.has(channel)) {
      return;
    }
    const groupId = conversation.replace(/^group:/i, "");
    const meta = event.metadata ?? {};
    const who = typeof meta.senderId === "string" && meta.senderId ? meta.senderId : event.from;
    await relayMemberReply(engine, { channel, groupId, who, text: event.content ?? "" });
  }

  /**
   * ARCH §3.3, §8.1: a holon's group carries only the swarm's lines (posted through the
   * channel's group API, not this path) and the members' replies. An ordinary agent reply into
   * an open holon group would bypass the relay, so it is cancelled.
   */
  function onMessageSending(event: PluginHookMessageSendingEvent, ctx: PluginHookMessageContext) {
    const engine = getEngine();
    const channel = (ctx.channelId ?? "").toLowerCase();
    if (!engine || !engine.memberChannels.channels.has(channel)) {
      return undefined;
    }
    const groupId = (event.to ?? "").replace(/^[a-z]+:(?=group:)/i, "").replace(/^group:/i, "");
    if (!groupId || !engine.memberChannels.findHolonByGroup(engine, channel, groupId)) {
      return undefined;
    }
    return { cancel: true };
  }

  return { onLlmInput, onRunEnd, attach, onBeforeToolCall, onMessageReceived, onMessageSending };
}
