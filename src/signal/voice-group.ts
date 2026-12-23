import type { VoicePort } from "../call-notes/voice.js";
import type { CallRpc } from "./call-notes-rpc.js";
import { speakerTrack } from "./voice-attribution.js";

const clock = (at: number) => new Date(at).toISOString().slice(11, 23);

export function groupVoice(params: {
  members: Set<string>;
  self: string;
  rpc: CallRpc;
  send: (line: Record<string, unknown>) => boolean;
  error: (message: string) => void;
  log: (message: string) => void;
  /** Log-safe tag of a member id. */
  tag: (id: string) => string;
}) {
  const track = speakerTrack(params.self);
  let ready = false,
    failed = false,
    pending = 0,
    through = -1;
  const disable = () => {
    if (!failed) {
      params.error(
        "group voice unavailable: check kit voiceReady and signalling; continuing notes",
      );
    }
    failed = true;
  };
  const port: VoicePort = {
    attribute: track.attribute,
    named: (from, to, speaker) => {
      const edges = track.overlaps(from, to).map(([id, ms]) => `member#${params.tag(id)} ${ms} ms`);
      params.log(
        `segment ${clock(from)} to ${clock(to)} named ${speaker ? `member#${params.tag(speaker)}` : "unknown"}; speaking edges: ${edges.join(", ") || "none"}`,
      );
    },
    frame: (generation, pcm) => {
      if (
        !ready ||
        failed ||
        generation <= through ||
        pcm.length !== 1920 ||
        !params.send({ type: "voiceAudio", generation, pcm: pcm.toString("base64") })
      ) {
        throw new Error("group voice unavailable");
      }
    },
    stop: (generation) => {
      through = Math.max(through, generation);
      if (ready && !params.send({ type: "voiceStop", generation })) {
        disable();
      }
    },
  };
  const timer = setTimeout(() => {
    if (!ready) {
      disable();
    }
  }, 30000);
  timer.unref();
  function observe(msg: Record<string, unknown>, at: number) {
    // Listening goes on when playback is unavailable.
    track.observe(msg, at);
    if (failed) {
      return;
    }
    if (msg.type === "voiceReady") {
      ready = true;
      clearTimeout(timer);
      return;
    }
    if (msg.type !== "sendCallMessage") {
      return;
    }
    const recipients = Array.isArray(msg.recipients) ? msg.recipients : [];
    const recipient = [
      ...new Set(
        recipients.filter(
          (id): id is string =>
            typeof id === "string" && id !== params.self && params.members.has(id),
        ),
      ),
    ];
    if (
      !recipient.length ||
      typeof msg.opaque !== "string" ||
      !/^([A-Za-z0-9+/]+)={0,2}$/.test(msg.opaque) ||
      pending >= 16
    ) {
      disable();
      return;
    }
    pending++;
    void params
      .rpc("sendCallMessage", { recipient, opaque: msg.opaque, urgent: msg.urgent === true })
      .catch(disable)
      .finally(() => pending--);
  }
  return {
    observe,
    disable,
    port,
    close: () => {
      clearTimeout(timer);
      ready = false;
      failed = true;
    },
  };
}
