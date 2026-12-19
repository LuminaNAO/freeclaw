/** Mixed-track fallback, NOT speaker-separated audio. Wait out the debounce before
 * deciding. A single continuous edge must cover all audio sent to STT. Other
 * devices' stop debounce tails still count as overlap. Never stitch gaps. */
export const EDGE_SETTLE_MS = 1100;
type Span = { id: string; start: number; end: number; tail: number };
export function mixedTrack(members: Set<string>, self: string) {
  let spans: Span[] = [];
  let roster = new Map<string, number>();
  let uncertain = true;
  let unsafeThrough = 0;
  let soleAudio: { id: string; since: number } | undefined;
  const invalidate = (at: number) => {
    unsafeThrough = Math.max(unsafeThrough, at);
    spans = [];
    soleAudio = undefined;
  };
  function observe(msg: Record<string, unknown>, at: number) {
    spans = spans.filter((s) => s.tail >= at - 30000);
    if (msg.type === "participants") {
      const list = Array.isArray(msg.participants) ? msg.participants : [];
      const next = new Map<string, number>();
      const devices = new Set<number>();
      uncertain = !list.length;
      for (const p of list) {
        const id = typeof p?.aci === "string" ? p.aci.toLowerCase() : "";
        if (
          (!members.has(id) && id !== self) ||
          next.has(id) ||
          !Number.isSafeInteger(p?.demuxId) ||
          devices.has(p.demuxId)
        ) {
          uncertain = true;
        }
        next.set(id, p?.demuxId);
        devices.add(p?.demuxId);
      }
      if (
        uncertain ||
        next.size !== roster.size ||
        [...next].some(([id, device]) => roster.get(id) !== device)
      ) {
        invalidate(at);
      }
      roster = next;
      return;
    }
    if (msg.type === "audio" || msg.type === "mediaKey") {
      const id = typeof msg.aci === "string" ? msg.aci.toLowerCase() : "";
      if (!id || id === self || !roster.has(id) || roster.get(id) !== msg.demuxId) {
        invalidate(at);
        uncertain = true;
      } else if (
        !uncertain &&
        msg.type === "audio" &&
        roster.size - Number(roster.has(self)) === 1
      ) {
        soleAudio = { id, since: at };
      }
      return;
    }
    if (msg.type !== "speaking") {
      return;
    }
    const id = typeof msg.aci === "string" ? msg.aci.toLowerCase() : "";
    const ago = msg.agoMs ?? 0;
    if (
      uncertain ||
      !roster.has(id) ||
      (msg.demuxId !== undefined && roster.get(id) !== msg.demuxId) ||
      typeof ago !== "number" ||
      !Number.isFinite(ago) ||
      ago < 0 ||
      ago > 1000 ||
      spans.length >= 512
    ) {
      uncertain = true;
      invalidate(at);
      return;
    }
    const open = spans.find((s) => s.id === id && s.end === Infinity);
    if (msg.state === "start" && !open) {
      spans.push({ id, start: at - ago, end: Infinity, tail: Infinity });
    } else if (msg.state === "stop" && open && at - ago >= open.start) {
      open.end = at - ago;
      open.tail = at;
    } else {
      invalidate(at);
    }
  }
  function attribute(
    from: number,
    to: number,
    pcm?: Buffer,
  ): { reason: string; speaker?: string; pcm?: Buffer; gapMs?: number } {
    if (uncertain) {
      return { reason: "unknown-roster-or-device" };
    }
    if (from <= unsafeThrough || !(from < to)) {
      return { reason: "unsafe-window" };
    }
    const hits = spans.filter((s) => s.start <= to && s.tail >= from);
    const s = hits[0];
    if (!s) {
      return { reason: "no-edge" };
    }
    if (hits.length !== 1) {
      return { reason: "multiple-spans" };
    }
    if (s.id === self) {
      return { reason: "self" };
    }
    if (s.start <= from && s.end >= to) {
      return { reason: "full", speaker: s.id };
    }
    if (
      soleAudio?.id === s.id &&
      soleAudio.since < from &&
      s.end > from &&
      s.start < to &&
      roster.size - Number(roster.has(self)) === 1 &&
      roster.has(s.id)
    ) {
      return { reason: "sole-decrypted-remote", speaker: s.id };
    }
    // Only after checking the ORIGINAL interval for unknowns and overlap.
    // Remove exactly digital silence outside the edge, never low-energy speech.
    // Round outward to whole s16 samples (16 samples/ms), retaining clock slack.
    const head = Math.ceil(Math.max(0, s.start - from) * 16) * 2;
    const tail = Math.ceil(Math.max(0, to - s.end) * 16) * 2;
    if (!pcm || pcm.length % 2 || head + tail >= pcm.length || to - from < pcm.length / 32) {
      return { reason: "insufficient-coverage" };
    }
    const end = pcm.length - tail;
    if (pcm.subarray(0, head).some(Boolean)) {
      return { reason: "uncovered-start-nonzero", gapMs: Math.ceil(head / 32) };
    }
    if (pcm.subarray(end).some(Boolean)) {
      return { reason: "uncovered-end-nonzero", gapMs: Math.ceil(tail / 32) };
    }
    const covered = pcm.subarray(head, end);
    if (!covered.some(Boolean)) {
      return { reason: "silence" };
    }
    return { reason: "zero-padding-trimmed", speaker: s.id, pcm: covered };
  }
  return { observe, attribute, speaker: (from: number, to: number) => attribute(from, to).speaker };
}
