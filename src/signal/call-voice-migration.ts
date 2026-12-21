import type { OpenClawConfig } from "../config/config.js";

// Raw snapshots retain source keys even after schema validation. Never rewrite
// the rest of the snapshot from parsed config (which includes runtime defaults).
export function migrateCallVoice(cfg: OpenClawConfig) {
  const signal = cfg.channels?.signal;
  if (!signal) {
    return cfg;
  }
  const accounts = [signal, ...Object.values(signal.accounts ?? {})];
  if (
    !accounts.some((a) => {
      const voice = a?.callNotes?.interactive;
      return voice && "enabled" in voice && typeof voice.enabled === "boolean";
    })
  ) {
    return cfg;
  }
  const next = structuredClone(signal);
  for (const account of [next, ...Object.values(next.accounts ?? {})]) {
    const voice = account?.callNotes?.interactive;
    if (voice && "enabled" in voice && typeof voice.enabled === "boolean") {
      Reflect.deleteProperty(voice, "enabled");
    }
  }
  return { ...cfg, channels: { ...cfg.channels, signal: next } };
}
