import { spawn } from "node:child_process";
import { isSafeAudioDeviceName } from "../call-notes/recorder.js";
import type { VoicePort } from "../call-notes/voice.js";

/** Only the tunnel's named virtual input sink, never a default audio device. */
export function directVoice(input: string, fail: () => void, command = "pacat"): VoicePort {
  if (!isSafeAudioDeviceName(input) || !/^signal_input_[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("missing private input");
  }
  function play() {
    const child = spawn(
      command,
      [
        "--playback",
        "--raw",
        `--device=${input}`,
        "--rate=48000",
        "--channels=1",
        "--format=s16le",
        "--latency-msec=20",
        // Never a volume or mute the audio server remembers from another stream.
        "--property=state.restore-props=false",
      ],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    const error = () => {
      if (player === child) {
        fail();
      }
    };
    child.stdin.on("error", error);
    child.once("error", error);
    child.once("exit", (code) => {
      if (code !== 0) {
        error();
      }
      if (player === child) {
        player = undefined;
      }
    });
    return child;
  }
  let player: ReturnType<typeof play> | undefined;
  let through = -1;
  return {
    frame: (id, pcm) => {
      if (id <= through || pcm.length !== 1920) {
        throw new Error("stale frame");
      }
      if (!player || player.stdin.writableEnded) {
        player = play();
      }
      if (!player.stdin.write(pcm)) {
        throw new Error("playback overflow");
      }
    },
    drain: () => player?.stdin.end(),
    stop: (id) => {
      through = Math.max(id, through);
      const child = player;
      player = undefined;
      child?.kill("SIGKILL");
    },
  };
}
