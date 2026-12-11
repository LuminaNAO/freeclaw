# Swarm: every turn ends in a routed event (operator, 7 Dec 2026)

Enforces `extensions/swarm/ARCH.md` §5.4, §6.2 and §6.3 ("every emit is routed"; "a participant turn that ends
without a routed event is invalid; the lead is told, re-prompts once, then escalates; applies to agent leads as
well"). Found live: a holon stalled 42 minutes because the engine broke both rules.

## 1. An unrouted emit is refused, never "logged only"

- Today `engine.ts` returns `{ ok: true, routedTo: null, notice: "no route ... logged only" }` for an emit with no
  route, and notifies only when the emitter is a worker. A lead that emitted `PLAN_APPROVED` (the table has
  `APPROVED`) was told it succeeded; the builder waiting on the approval never heard.
- New: an emit with no route returns `{ ok: false, error: "no route for <EVENT> from <role>", valid: [<events this
role can emit, with required args, e.g. "APPROVED (role: build)">] }` and does **not** count as the turn's exit.
  The emitter can emit again in the same turn. Same for a worker (no UNROUTED notify needed any more; keep the record).
- `PLAN_APPROVED` is accepted as an alias of `APPROVED` (the role taken from the PLAN being answered when `role` is
  absent). No other aliases.

## 2. A lead's turn without a routed event is invalid too

- Today a worker turn without an emit is reported to the lead; an agent lead's turn that ends with only text is not
  caught (the idle sweep re-delivers the input instead, with growing backoff).
- New: when an agent lead (taskmaster) turn ends without a routed emit while it has an unanswered input, the engine
  re-prompts it once at once with: "Your turn ended without a routed event. Answer <EVENT from role> by calling
  swarm_emit; valid: <list>." A second miss escalates: a child holon's lead goes to its parent lead (§5.4); a root
  lead emits BLOCKED upstream automatically with the reason "lead turn ended without a routed event twice".
- Text a lead writes is never delivered to anyone; the re-prompt says so.

## 3. A worker waiting on a plan is never forgotten

- When a worker's last emit is `PLAN` and no `APPROVED`/`RETRY` for it has been routed after the lead's next turn,
  the idle sweep treats the lead as owing an answer (as in 2), not the worker as idle.

## 4. Briefs

- The lead brief lists every event it may emit with its arguments, including `APPROVED (role: <role>)` for a PLAN and
  `RETRY (role: <role>)`, and says: "End every turn with swarm_emit; plain text reaches nobody."
- The worker brief says: "Write a plan if useful, then start; emit PLAN only when the contract has `approve: [plan]`."
  `PLAN` from a worker without `approve: [plan]` in the contract is routed to the lead as information only and the
  worker continues (no wait).

## 5. Tests

- Unrouted emit from lead and from worker returns ok:false with the valid list, and the turn is not exited.
- `PLAN_APPROVED` alias reaches the planning role as `approved: go on`.
- Lead text-only turn: re-prompted once at once; second miss -> BLOCKED upstream (root) / to parent (child).
- Replay of the live stall (fixture of its event log): with the fix the builder receives the approval and the holon
  goes on without operator help.
- PLAN without `approve: [plan]` does not stop the worker.
- All existing swarm tests stay green.
