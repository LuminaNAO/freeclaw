import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { startVoiceWorker } from "./voice-worker.js";
import type { VoiceOps, VoicePort } from "./voice.js";

const session = vi.hoisted(() => ({
  heard: vi.fn(),
  endTurn: vi.fn((_stream: number) => {}),
  replying: vi.fn(() => true),
  pause: vi.fn((stream: number) => (stream === 64 ? 800 : 1500)),
  peek: vi.fn(async (_segment: { speaker?: string }) => {}),
  close: vi.fn(),
  drain: vi.fn(async () => {}),
}));
let silent = () => {};
vi.mock("./voice.js", () => ({
  createVoiceSession: (_port: VoicePort, ops: VoiceOps) => {
    silent = ops.silent!;
    return session;
  },
}));

function fixture(worker: string) {
  vi.clearAllMocks();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  const script = (name: string, body: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
    return file;
  };
  return {
    script,
    python: script("python", `const say=(m)=>console.log(JSON.stringify(m));${worker}`),
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

it("delivers every segment in spoken order and ends the turn after them", async () => {
  const f = fixture(`let n=0,done=false;
    process.stdin.on('data',(b)=>{n+=b.length;if(done||n<8240)return;done=true;say({type:'ready'});
    say({type:'peek',stream:0,start:1,first:2,last:3,pcm:Buffer.alloc(1024,9).toString('base64')});
    for(const i of [1,2,3])say({type:'segment',stream:0,first:i,last:i+1,pcm:Buffer.alloc(1024,i).toString('base64')});
    say({type:'end',stream:0});});`);
  const fail = vi.fn();
  const listener = startVoiceWorker({
    python: f.python,
    worker: "unused",
    monitor: {
      outputDevice: "signal_output_1",
      speaker: "peer",
      command: f.script("capture", "setInterval(()=>process.stdout.write(Buffer.alloc(640)),20)"),
    },
    port: {} as VoicePort,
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
        stream: 0,
        speaker: "peer",
        text,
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
    await listener.close();
    f.remove();
  }
});

it("keeps speakers apart in one worker: names, times, order, and one early check at a time", async () => {
  // The recognised words also carry the pause the worker was told. Answers each stream's 3rd frame with a peek and its 4th with a segment.
  const f = fixture(`let b=Buffer.alloc(0);const n={};say({type:'ready'});
    process.stdin.on('data',(d)=>{b=Buffer.concat([b,d]);while(b.length>=1030){
    const stream=b.readUInt32LE(0),pause=b.readUInt16LE(4),pcm=Buffer.concat([b.subarray(6,1029),Buffer.of(pause)]).toString('base64');b=b.subarray(1030);
    n[stream]=(n[stream]??0)+1;
    if(n[stream]<=3)say({type:'peek',stream,start:0,first:0,last:n[stream],pcm});
    if(n[stream]===4){say({type:'segment',stream,first:0,last:4,pcm});say({type:'end',stream});}}});`);
  const fail = vi.fn();
  let checks = 0,
    most = 0,
    checking = true;
  const listener = startVoiceWorker({
    python: f.python,
    worker: "unused",
    port: {} as VoicePort,
    ops: {
      fail,
      log: vi.fn(),
      transcribe: async (pcm: Buffer) => {
        if (checking) {
          most = Math.max(most, ++checks);
          await delay(60);
          checks--;
        } else {
          await delay(pcm[0] === 32 ? 300 : 0); // the first speaker's recognition is slow
        }
        return `said ${pcm[0]} ${pcm.at(-1)}`;
      },
    } as unknown as VoiceOps,
  });
  const at = 1_700_000_000_000;
  const speak = (id: number, who: string, frames: number, from: number) => {
    // 20 ms pieces, as the tunnel sends them.
    const audio = Buffer.alloc(frames * 1024, id);
    for (let i = 0; i < audio.length; i += 640) {
      listener.hear(id, who, from + i / 32, audio.subarray(i, i + 640));
    }
  };
  try {
    speak(32, "ann", 3, at);
    speak(64, "bob", 3, at + 500);
    await vi.waitFor(
      () =>
        expect(new Set(session.peek.mock.calls.map(([s]) => s.speaker))).toEqual(
          new Set(["ann", "bob"]),
        ),
      { timeout: 5000 },
    );
    await delay(200);
    expect(most).toBe(1);
    checking = false;
    speak(32, "ann", 1, at + 96);
    speak(64, "bob", 1, at + 596);
    await vi.waitFor(() => expect(session.endTurn).toHaveBeenCalledTimes(2), { timeout: 5000 });
    // Bob does not wait for the slow recognition of what Ann said.
    expect(session.heard.mock.calls.map(([s]) => s)).toEqual([
      { stream: 64, speaker: "bob", text: "said 64 25", from: at + 500, to: at + 628 },
      { stream: 32, speaker: "ann", text: "said 32 47", from: at, to: at + 128 },
    ]);
    expect(session.endTurn.mock.calls).toEqual([[64], [32]]);
    expect(fail).not.toHaveBeenCalled();
  } finally {
    await listener.close();
    f.remove();
  }
});

it("ends early checks when nothing is left to cut, and drops those of a speaker who left", async () => {
  // A peek per frame and speaker, for as long as they are talking.
  const f = fixture(`let b=Buffer.alloc(0);const n={};say({type:'ready'});
    process.stdin.on('data',(d)=>{b=Buffer.concat([b,d]);while(b.length>=1030){
    const stream=b.readUInt32LE(0),pcm=b.subarray(6,1030).toString('base64');b=b.subarray(1030);
    n[stream]=(n[stream]??0)+1;
    say({type:'peek',stream,start:0,first:0,last:n[stream],pcm});}});`);
  const checks: { who: number; signal: AbortSignal }[] = [];
  const listener = startVoiceWorker({
    python: f.python,
    worker: "unused",
    port: {} as VoicePort,
    ops: {
      fail: vi.fn(),
      log: vi.fn(),
      transcribe: (pcm: Buffer, signal: AbortSignal) => {
        checks.push({ who: pcm[0], signal });
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    } as unknown as VoiceOps,
  });
  const speak = (id: number) => listener.hear(id, "who", Date.now(), Buffer.alloc(1024, id));
  try {
    speak(1);
    await vi.waitFor(() => expect(checks).toHaveLength(1), { timeout: 5000 });
    speak(2);
    speak(3);
    await delay(100);
    listener.gone(2);
    silent();
    expect(checks[0].signal.aborted).toBe(true);
    await delay(100);
    // Neither the waiting checks nor the silence after a departure start a new one.
    expect(checks).toHaveLength(1);
    speak(3);
    await vi.waitFor(() => expect(checks).toHaveLength(2));
    expect(checks[1].who).toBe(3);
    expect(checks[1].signal.aborted).toBe(false);
    listener.gone(3);
    expect(checks[1].signal.aborted).toBe(true);
    speak(4);
    await vi.waitFor(() => expect(checks).toHaveLength(3));
    expect(checks[2].signal.aborted).toBe(false);
    await listener.close();
    expect(checks[2].signal.aborted).toBe(true);
  } finally {
    await listener.close();
    f.remove();
  }
});
