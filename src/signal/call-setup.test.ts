import { expect, it } from "vitest";
import { failureCause, missingCallPrograms } from "./call-setup.js";

const machine = (have: string[], java = "25.0.1") => ({
  env: {},
  isRoot: false,
  which: (name: string) => (have.includes(name) ? `/usr/bin/${name}` : null),
  probe: async ([bin]: string[]) => ({
    code: bin.endsWith("java") ? 0 : 1,
    output: bin.endsWith("java") ? `openjdk version "${java}"` : "",
  }),
});
const ALL = ["pactl", "parec", "pacat", "ffmpeg", "uv", "java", "espeak-ng", "pipewire-pulse"];
const need = { localSpeech: true, installer: true };

it("lists everything that is missing with one command for the package manager", async () => {
  expect(await missingCallPrograms(need, machine(["apt-get"]))).toEqual({
    missing: [
      "pactl",
      "parec",
      "pacat",
      "ffmpeg",
      "uv",
      "espeak-ng",
      "java 25 or newer",
      "pipewire-pulse",
    ],
    install:
      "sudo apt-get install -y pulseaudio-utils ffmpeg espeak-ng openjdk-25-jre-headless pipewire-pulse && curl -LsSf https://astral.sh/uv/install.sh | sh",
  });
  const old = await missingCallPrograms(need, machine([...ALL, "pacman"], "21.0.2"));
  expect(old).toEqual({
    missing: ["java 25 or newer"],
    install: "sudo pacman -S --needed --noconfirm jre-openjdk-headless",
  });
});

it("needs no espeak-ng with a speech portal, and nothing when all is there", async () => {
  const have = ALL.filter((name) => name !== "espeak-ng");
  expect(await missingCallPrograms({ ...need, localSpeech: false }, machine(have))).toBeUndefined();
  expect((await missingCallPrograms(need, machine(have)))?.missing).toEqual(["espeak-ng"]);
});

it("shows the last lines of a failed command without secrets", () => {
  const stderr = `${"noise\n".repeat(20)}API_KEY=abcdefghijklmnopqrstuvwxyz\nERROR: disk full\n`;
  const cause = failureCause(Object.assign(new Error("Command failed: uv secret"), { stderr }));
  expect(cause.split("\n")).toHaveLength(6);
  expect(cause).toContain("ERROR: disk full");
  expect(cause).not.toContain("abcdefghijklmnopqrstuvwxyz");
});
