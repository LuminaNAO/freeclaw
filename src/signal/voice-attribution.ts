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
  const invalidate = (at: number) => {
    unsafeThrough = Math.max(unsafeThrough, at);
    spans = [];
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
  function speaker(from: number, to: number) {
    if (uncertain || from <= unsafeThrough || from >= to) {
      return undefined;
    }
    const hits = spans.filter((s) => s.start <= to && s.tail >= from);
    const s = hits[0];
    return hits.length === 1 && s && s.id !== self && s.start <= from && s.end >= to
      ? s.id
      : undefined;
  }
  return { observe, speaker };
}
