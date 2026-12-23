type Span = { id: string; device: unknown; start: number; end: number };

/** The group call is one mixed track: label it from the speaking edges, never refuse it. */
export function speakerTrack(self: string) {
  let spans: Span[] = [];
  // Everyone seen in the call, with the time they left it.
  const left = new Map<string, number>();
  function observe(msg: Record<string, unknown>, at: number) {
    spans = spans.filter((s) => s.end >= at - 120000);
    if (msg.type === "participants" && Array.isArray(msg.participants)) {
      const here = msg.participants.flatMap((p) =>
        typeof p?.aci === "string" ? [p.aci.toLowerCase()] : [],
      );
      for (const [id, time] of left) {
        if (time === Infinity && !here.includes(id)) {
          left.set(id, at);
          for (const s of spans) {
            if (s.id === id) {
              s.end = Math.min(s.end, at);
            }
          }
        }
      }
      for (const id of here) {
        if (id !== self) {
          left.set(id, Infinity);
        }
      }
    }
    if (msg.type !== "speaking" || typeof msg.aci !== "string") {
      return;
    }
    const id = msg.aci.toLowerCase();
    if (id === self) {
      return;
    }
    const time = at - (typeof msg.agoMs === "number" ? msg.agoMs : 0);
    const open = spans.find((s) => s.id === id && s.device === msg.demuxId && s.end === Infinity);
    if (msg.state === "start" && !open) {
      spans.push({ id, device: msg.demuxId, start: time, end: Infinity });
    } else if (msg.state === "stop" && open) {
      open.end = time;
    }
  }
  /** How long each person's speaking edges overlap this time, in ms. */
  function overlaps(from: number, to: number) {
    const heard = new Map<string, number>();
    for (const s of spans) {
      const overlap = Math.min(s.end, to) - Math.max(s.start, from);
      if (overlap > 0) {
        heard.set(s.id, (heard.get(s.id) ?? 0) + overlap);
      }
    }
    return [...heard].toSorted((a, b) => b[1] - a[1]);
  }
  function attribute(from: number, to: number): { speaker?: string; candidates: string[] } {
    const candidates = overlaps(from, to).map(([id]) => id);
    return candidates.length
      ? { speaker: candidates[0], candidates }
      : { candidates: [...left].filter(([, time]) => time >= from).map(([id]) => id) };
  }
  return { observe, attribute, overlaps };
}
