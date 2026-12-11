// Route table: data, not code (ARCH §5).

export const TASKMASTER = "taskmaster";
export const UPSTREAM = "upstream";
/** Placeholder target for RETRY: resolved to the `role` argument of the emit. */
export const ROLE_PLACEHOLDER = "{{role}}";
export const ANY = "*";

export type RouteRow = {
  on: string;
  from: string;
  to: string;
  message: string;
  /** Reserved for fan-out (ARCH §6); must be 1 or absent in the MVP. */
  count?: number;
  /** Reserved for join (ARCH §6); must be absent in the MVP. */
  join?: string;
};

/** ARCH §5 default build template, as data. */
export const DEFAULT_BUILD_ROUTES: readonly RouteRow[] = Object.freeze([
  { on: "BUILD_DONE", from: "build", to: "audit", message: "review {{sha}}" },
  // Fan-out (§4.5): a settled lane reaches the lead, which drives the next hop itself.
  { on: "BUILD_DONE", from: TASKMASTER, to: "audit", message: "review {{sha}}" },
  { on: "AUDIT_FAIL", from: "audit", to: "build", message: "audit findings" },
  { on: "AUDIT_FAIL", from: TASKMASTER, to: "build", message: "audit findings" },
  { on: "AUDIT_PASS", from: "audit", to: "test", message: "test {{sha}}" },
  { on: "AUDIT_PASS", from: TASKMASTER, to: "test", message: "test {{sha}}" },
  { on: "TEST_FAIL", from: "test", to: "build", message: "repro + failing test" },
  { on: "TEST_FAIL", from: TASKMASTER, to: "build", message: "repro + failing test" },
  { on: "TEST_PASS", from: "test", to: TASKMASTER, message: "gate passed {{sha}}" },
  { on: "DONE", from: TASKMASTER, to: UPSTREAM, message: "done" },
  { on: "BLOCKED", from: TASKMASTER, to: UPSTREAM, message: "help needed" },
  { on: "BLOCKED", from: ANY, to: TASKMASTER, message: "blocked" },
  { on: "FAILED", from: TASKMASTER, to: UPSTREAM, message: "failed" },
  { on: "RETRY", from: TASKMASTER, to: ROLE_PLACEHOLDER, message: "re-prompt" },
  // ARCH §3.3, §10a.3: a plan goes to the lead for a yes; the lead's APPROVED (an agent's, or a
  // member's through the relay) goes back to the role that asked.
  { on: "PLAN", from: ANY, to: TASKMASTER, message: "plan for approval" },
  { on: "APPROVED", from: TASKMASTER, to: ROLE_PLACEHOLDER, message: "approved: go on" },
]);

export const TEMPLATES: Readonly<Record<string, readonly RouteRow[]>> = Object.freeze({
  build: DEFAULT_BUILD_ROUTES,
});

/** Events that close a task when routed upstream. */
export const TERMINAL_EVENTS: ReadonlySet<string> = new Set(["DONE", "FAILED", "CANCELLED"]);

/** Exact `from` beats the `*` wildcard; first matching row wins. */
export function resolveRoute(
  routes: readonly RouteRow[],
  query: { event: string; from: string },
): RouteRow | null {
  const exact = routes.find((r) => r.on === query.event && r.from === query.from);
  if (exact) {
    return exact;
  }
  return routes.find((r) => r.on === query.event && r.from === ANY) ?? null;
}

/**
 * Swarm finality §1/§4: every event a role (its lane role, or the taskmaster) can emit and
 * have routed, with the arguments it needs, e.g. `APPROVED (role: build)`. A lead's events
 * that route back to the lead itself are left out (they reach nobody). `roleFor` fills the
 * `role` argument of an event when it is known (the PLAN being answered), else `<role>`.
 */
export function emittableEvents(
  routes: readonly RouteRow[],
  from: string,
  roleFor: (event: string) => string | undefined = () => undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of routes) {
    if ((row.from !== from && row.from !== ANY) || seen.has(row.on)) {
      continue;
    }
    seen.add(row.on);
    const route = resolveRoute(routes, { event: row.on, from });
    if (!route || (from === TASKMASTER && route.to === TASKMASTER)) {
      continue;
    }
    out.push(
      route.to === ROLE_PLACEHOLDER ? `${row.on} (role: ${roleFor(row.on) ?? "<role>"})` : row.on,
    );
  }
  return out;
}

export function renderRouteMessage(template: string, vars: { sha: string }): string {
  return template.replace(/\{\{sha\}\}|\{sha\}/g, vars.sha);
}
