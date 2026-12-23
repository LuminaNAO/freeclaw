import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { startVoiceWorker } from "./voice-worker.js";
import type { VoiceOps, VoicePort } from "./voice.js";

const session = vi.hoisted(() => ({
  heard: vi.fn(),
  endTurn: vi.fn(),
  replying: vi.fn(() => true),
  peek: vi.fn(async () => {}),
  close: vi.fn(),
  drain: vi.fn(async () => {}),
}));
vi.mock("./voice.js", () => ({ createVoiceSession: () => session }));

it("delivers every segment in spoken order and ends the turn after them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  const script = (name: string, body: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
    return file;
  };
  const captureCommand = script(
    "capture",
    "setInterval(()=>process.stdout.write(Buffer.alloc(640)),20)",
  );
  const python = script(
    "python",
    `let n=0,done=false;const say=(m)=>console.log(JSON.stringify(m));
    process.stdin.on('data',(b)=>{n+=b.length;if(done||n<8192)return;done=true;say({type:'ready'});
    say({type:'peek',start:1,first:2,last:3,pcm:Buffer.alloc(1024,9).toString('base64')});
    for(const i of [1,2,3])say({type:'segment',first:i,last:i+1,pcm:Buffer.alloc(1024,i).toString('base64')});
    say({type:'end'});});`,
  );
  const fail = vi.fn();
  const attribute = vi.fn(() => ({ candidates: ["a", "b"] }));
  const close = startVoiceWorker({
    python,
    worker: "unused",
    captureCommand,
    outputDevice: "signal_output_1",
    port: { attribute } as unknown as VoicePort,
    ops: {
      fail,
      log: vi.fn(),
      transcribe: async (pcm: Buffer) => {
        await delay(pcm[0] === 1 ? 200 : 0);
        if (pcm[0] === 2) {
          throw new Error("recogniser down");
        }
        return ` part ${pcm[0]} `;
      },
    } as unknown as VoiceOps,
  });
  try {
    await vi.waitFor(() => expect(session.endTurn).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(session.heard.mock.calls.map(([s]) => s)).toEqual(
      ["part 1", "part 3"].map((text) => ({
        text,
        candidates: ["a", "b"],
        from: expect.any(Number),
        to: expect.any(Number),
      })),
    );
    const [[first], [last]] = session.heard.mock.calls;
    // Unfinished speech carries the start of its segment, which is how the session matches the two.
    expect(session.peek).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "part 9", from: first.from }),
    );
    expect(first.to - first.from).toBeGreaterThanOrEqual(32);
    expect(last.from).toBeGreaterThan(first.from);
    expect(session.endTurn.mock.invocationCallOrder[0]).toBeGreaterThan(
      session.heard.mock.invocationCallOrder[1],
    );
    expect(fail).not.toHaveBeenCalled();
  } finally {
    await close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
