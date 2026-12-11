// Publication policy: when the engine may write a target's avatar to the provider.
//
// The reconciler keeps computing every target's desired state on every trigger (model
// change, catalogue change, input change, periodic pass); this policy decides whether
// that desired state is *published*. It gates AUTOMATIC publication only:
//
// - An explicit human request always publishes, without any opt-in: `/badge repaint`,
//   `/badge regenerate`, `/badge restore`, `picture yes` and the matching tool actions,
//   from an operator or a permitted group member (ARCH §2c.14 permissions are checked by
//   the action dispatcher before the request reaches the engine, and are not changed
//   here). The request is a grant for that one target, consumed once it is applied.
// - Background events (a model switch, a catalogue change, the periodic pass, a style or
//   badge rule change) record the desired state and status but never write, unless the
//   operator opted that target in with `targets.<id>.publish: "auto"`.
// - A target that shows no picture at all may be painted automatically (a repair).
//
// One rule overrides all of the above, explicit requests included: the unknown "?" mark
// is never published over a picture a target already shows. A model that cannot be
// resolved keeps the current picture, and the condition is recorded in status.

export type PublishMode = "auto" | "request";

export type PublishInput = {
  // An explicit human request for this target is pending.
  requested: boolean;
  // `targets.<id>.publish` for this target ("request" when unset).
  mode: PublishMode;
  // The target shows a picture now: one of ours, or its own artwork. Unknown counts as
  // showing one, so a target is never assumed bare.
  showsPicture: boolean;
  // The desired mark is the unknown "?" mark.
  unknownMark: boolean;
};

export type PublishDecision =
  | { publish: true; why: "requested" | "opt-in" | "repair" }
  | { publish: false; why: "unknown-model" | "awaiting-request" };

export function publicationDecision(i: PublishInput): PublishDecision {
  if (i.unknownMark && i.showsPicture) {
    return { publish: false, why: "unknown-model" };
  }
  if (i.requested) {
    return { publish: true, why: "requested" };
  }
  if (i.mode === "auto") {
    return { publish: true, why: "opt-in" };
  }
  if (!i.showsPicture) {
    return { publish: true, why: "repair" };
  }
  return { publish: false, why: "awaiting-request" };
}

// Why a target's desired state was not published, as status shows it.
export const WITHHELD_TEXT: Record<Extract<PublishDecision, { publish: false }>["why"], string> = {
  "unknown-model":
    "the model cannot be resolved to a mark; keeping the current picture (the '?' mark is only painted on a target with no picture)",
  "awaiting-request":
    'not published automatically; run /badge repaint, or set targets.<id>.publish: "auto"',
};
