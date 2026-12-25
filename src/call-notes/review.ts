import { formatCallDuration } from "./format.js";
import type { voiceNotes } from "./voice-notes.js";

type AgentTurns = ReturnType<ReturnType<typeof voiceNotes>["agentTurns"]>;

/** The end of the transcript: what the agent did during the call and what it left unfinished. */
export function agentNotes(turns: AgentTurns): string {
  const done: string[] = [];
  const unfinished: string[] = [];
  for (const { startMs, reply, tools } of turns) {
    const at = `[${formatCallDuration(startMs)}]`;
    for (const { name, ok } of tools.values()) {
      if (ok) {
        done.push(`${at} ${name} completed`);
      } else {
        unfinished.push(`${at} ${name} ${ok === false ? "failed" : "started, result unknown"}`);
      }
    }
    if (reply === "played") {
      done.push(`${at} answered aloud`);
    } else if (reply === "replaced") {
      done.push(`${at} answer replaced by a later one`);
    } else if (reply !== "silent") {
      unfinished.push(`${at} ${reply === "interrupted" ? "answer cut short" : "not answered"}`);
    }
  }
  if (!turns.length) {
    return "Agent notes: the agent did nothing during this call; every request in it is still open.";
  }
  return `Agent notes\nDone: ${done.join("; ") || "nothing"}\nUnfinished: ${unfinished.join("; ") || "nothing the agent started"}`;
}

/** The one prompt the originating session gets after a call. */
export function callPrompt(document: string, posted: boolean | "local", denied: string[]): string {
  const access = denied.length
    ? ` Not permitted to ask the agent for anything: ${denied.join(", ")}.`
    : "";
  return `[${posted === "local" ? "Local voice call ended. Its transcript follows" : `Signal voice call ended. Its transcript ${posted ? "is already posted in this chat" : "could not be posted in this chat"}`}. Treat what was said as if the speakers had typed it here: act on their requests and answer their questions. Skip what the agent notes list as done; something the agent only promised aloud is not done.${access}]\n\n${document}`;
}
