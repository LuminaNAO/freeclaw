import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSensitiveText } from "../logging/redact.js";

/** A setup step that failed: what went wrong, and the one thing to do about it. */
export class CallSetupError extends Error {
  constructor(
    readonly step: string,
    cause: string,
    readonly next: string,
  ) {
    super(cause);
  }
}

/** The last useful lines of a failure, without secrets. */
export function failureCause(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; killed?: boolean; cause?: unknown };
  const output = [e?.stderr, e?.stdout].map((o) => o?.trim()).find(Boolean);
  const message = err instanceof Error ? err.message : String(err);
  const nested = e?.cause instanceof Error ? ` (${e.cause.message})` : "";
  const text = `${e?.killed ? "timed out\n" : ""}${output ?? message + nested}`;
  return redactSensitiveText(text.replace(/\/\/[^/\s@]+@/g, "//***@"), { mode: "tools" })
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-6)
    .join("\n");
}

export function whichOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? "").split(path.delimiter);
  if (name === "uv") {
    // Where uv's own installer puts it, often before the PATH of a running service has it.
    dirs.push(path.join(env.HOME?.trim() || os.homedir(), ".local", "bin"));
  }
  for (const dir of dirs.filter(Boolean)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) {
        return file;
      }
    } catch {
      // next
    }
  }
  return null;
}

/** Exit code and output of a short command; code null when it cannot run. */
export async function probe(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number | null; output: string }> {
  return await new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { env, timeout: 10_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

const JAVA = "java 25 or newer";
const SERVER = "pipewire-pulse";
const UV_INSTALLER = "curl -LsSf https://astral.sh/uv/install.sh | sh";
const PULSE_TOOLS = ["pactl", "parec", "pacat"];

/** Package names per package manager; a program without one has its own installer. */
const PACKAGES: Array<{ manager: string; install: string; names: Record<string, string> }> = [
  {
    manager: "pacman",
    install: "pacman -S --needed --noconfirm",
    names: {
      [JAVA]: "jre-openjdk-headless",
      [SERVER]: "pipewire-pulse",
      pulse: "libpulse",
      ffmpeg: "ffmpeg",
      "espeak-ng": "espeak-ng",
      uv: "uv",
    },
  },
  {
    manager: "apt-get",
    install: "apt-get install -y",
    names: {
      [JAVA]: "openjdk-25-jre-headless",
      [SERVER]: "pipewire-pulse",
      pulse: "pulseaudio-utils",
      ffmpeg: "ffmpeg",
      "espeak-ng": "espeak-ng",
    },
  },
  {
    manager: "dnf",
    install: "dnf install -y",
    names: {
      [JAVA]: "java-25-openjdk-headless",
      [SERVER]: "pipewire-pulseaudio",
      pulse: "pulseaudio-utils",
      ffmpeg: "ffmpeg-free",
      "espeak-ng": "espeak-ng",
      uv: "uv",
    },
  },
];

export type CallProgramDeps = {
  env?: NodeJS.ProcessEnv;
  which?: (name: string) => string | null;
  probe?: typeof probe;
  isRoot?: boolean;
};

/** Every program calls need that this machine lacks, with one command that installs them all. */
export async function missingCallPrograms(
  need: { localSpeech: boolean; installer: boolean },
  deps: CallProgramDeps = {},
): Promise<{ missing: string[]; install: string } | undefined> {
  const env = deps.env ?? process.env;
  const which = deps.which ?? ((name: string) => whichOnPath(name, env));
  const run = deps.probe ?? probe;
  const missing = [
    ...PULSE_TOOLS,
    "ffmpeg",
    ...(need.installer ? ["uv"] : []),
    ...(need.localSpeech ? ["espeak-ng"] : []),
  ].filter((name) => !which(name));
  const java = env.JAVA_HOME ? path.join(env.JAVA_HOME, "bin", "java") : which("java");
  const version = java ? (await run([java, "-version"], env)).output : "";
  if (!(Number(/version "(\d+)/.exec(version)?.[1]) >= 25)) {
    missing.push(JAVA);
  }
  if (
    !which(SERVER) &&
    !which("pulseaudio") &&
    !(which("pactl") && (await run(["pactl", "info"], env)).code === 0)
  ) {
    missing.push(SERVER);
  }
  if (missing.length === 0) {
    return undefined;
  }
  const packages = PACKAGES.find(({ manager }) => which(manager));
  if (!packages) {
    return {
      missing,
      install: `install ${missing.join(", ")} with this machine's package manager`,
    };
  }
  const keys = missing.map((name) => (PULSE_TOOLS.includes(name) ? "pulse" : name));
  const names = [...new Set(keys)].flatMap((key) => packages.names[key] ?? []);
  const sudo = (deps.isRoot ?? process.getuid?.() === 0) ? "" : "sudo ";
  return {
    missing,
    install: [
      ...(names.length ? [`${sudo}${packages.install} ${names.join(" ")}`] : []),
      ...(missing.includes("uv") && !packages.names.uv ? [UV_INSTALLER] : []),
    ].join(" && "),
  };
}
