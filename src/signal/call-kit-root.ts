import os from "node:os";
import path from "node:path";
/** `${XDG_DATA_HOME:-~/.local/share}/freeclaw/signal-call-kit` */
export function callKitUserRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  const dataHome =
    xdg && path.isAbsolute(xdg)
      ? xdg
      : path.join(env.HOME?.trim() || os.homedir(), ".local", "share");
  return path.join(dataHome, "freeclaw", "signal-call-kit");
}
