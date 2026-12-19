#!/usr/bin/env node
// Group call notes: closed live loop test (no human). See scripts/group-call-loop-test.sh.
//
// One run: the caller accounts' test signal-cli daemons (the fork, on test sockets) and the test
// caller binary start a real Signal group call in the test group, post the group call update,
// each speaker says its sentences in turn, everyone leaves; then the agent's cleaned transcript is
// read from the group (as an attachment received by the first caller's daemon) and compared.
//
// PASS (every run): the note-taker joins within 15 s; it reports each speaker's media key and
// first decrypt (its log, when readable); the agent posts a cleaned text file with a one-line caption;
// each sentence is found (>= 80% of its words, fuzzy) on a line labelled with the right speaker.
//
// Never prints keys, payloads or message text other than the test sentences.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const env = (k, d) => process.env[k] ?? d;
const GROUP = env("LOOP_GROUP_ID");
const CALLER_BIN = env("LOOP_CALLER_BIN");
const NOTE_TAKER = env("LOOP_NOTE_TAKER_ACI", "").toLowerCase();
const NOTE_TAKER_LOG = env("LOOP_NOTE_TAKER_LOG", "");
const JOIN_LIMIT_MS = Number(env("LOOP_JOIN_LIMIT_MS", "15000"));
// Optional second mode: keep speaker 0 joined until the configured hard cap.
const MAX_MINUTES = Number(env("LOOP_MAX_MINUTES", "0"));
// Interactive calls post a raw document instead of replaying the call to the agent.
const RAW_NOTES = env("LOOP_RAW_NOTES") === "1";
const TRANSCRIPT_WAIT_MS = Number(env("LOOP_TRANSCRIPT_WAIT_MS", "240000"));
let OUT_DIR = process.env.LOOP_OUT_DIR;
// LOOP_SPEAKERS: JSON [{ "label": "Flux", "socket": "/run/.../test.sock", "account": "+61...",
//   "aci": "...", "lines": ["..."] }, ...] in speaking order; speaker 0 starts the call.
const SPEAKERS = JSON.parse(env("LOOP_SPEAKERS", "[]"));

const t0 = Date.now();
const log = (m) => {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${m}`;
  console.log(line);
  fs.appendFileSync(path.join(OUT_DIR, "run.log"), `${line}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());

function need(cond, what) {
  if (!cond) {
    console.error(`group-call-loop: ${what}`);
    process.exit(2);
  }
}

/** One JSON-RPC connection to a signal-cli daemon socket, with notifications. */
function rpcClient(socket) {
  const conn = net.createConnection(socket);
  const pending = new Map();
  const listeners = [];
  let id = 0;
  readline.createInterface({ input: conn }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error.message ?? "rpc error"));
      } else {
        resolve(msg.result);
      }
    } else if (msg.method === "receive") {
      for (const l of listeners) {
        l(msg.params);
      }
    }
  });
  const ready = new Promise((resolve, reject) => {
    conn.once("connect", resolve);
    conn.once("error", reject);
  });
  return {
    ready,
    call: async (method, params) => {
      await ready;
      const myId = ++id;
      conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: myId, method, params })}\n`);
      return await new Promise((resolve, reject) => {
        pending.set(myId, { resolve, reject });
        setTimeout(() => {
          if (pending.delete(myId)) {
            reject(new Error(`${method} timed out`));
          }
        }, 60_000).unref();
      });
    },
    onReceive: (fn) => listeners.push(fn),
    close: () => conn.destroy(),
  };
}

function wavFor(text, file, voice) {
  // espeak-ng writes 22.05 kHz; the caller's microphone is 48 kHz s16 (paplay resamples).
  execFileSync("espeak-ng", ["-v", voice, "-s", "150", "-w", file, text]);
  return file;
}

/** A running caller: its process, its daemon, its events. */
async function startCaller(sp, index) {
  const rpc = rpcClient(sp.socket);
  await rpc.ready;
  const auth = await rpc.call("getGroupCallAuth", { groupId: GROUP });
  const proc = spawn(CALLER_BIN, ["--test-caller"], { stdio: ["pipe", "pipe", "pipe"] });
  const events = [];
  const waiters = [];
  const errLog = fs.createWriteStream(path.join(OUT_DIR, `caller-${index}.stderr.log`));
  proc.stderr.pipe(errLog);
  proc.stdin.on("error", () => {});
  let sent = 0;
  readline.createInterface({ input: proc.stdout }).on("line", (line) => {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.type === "sendCallMessage") {
      sent += 1;
      rpc
        .call("sendCallMessage", {
          recipient: ev.recipients,
          opaque: ev.opaque,
          urgent: Boolean(ev.urgent),
        })
        .catch((err) => log(`${sp.label}: sendCallMessage failed: ${err.message}`));
      return;
    }
    ev.at = Date.now();
    events.push(ev);
    if (ev.type !== "participants") {
      log(`${sp.label}: ${ev.type}${ev.eraId ? "" : ev.count != null ? ` ${ev.count}` : ""}`);
    }
    // Resolve and drop the matching waiters (a copy: the list changes while we go).
    const matched = waiters.filter((w) => w.test(ev));
    for (const w of matched) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(ev);
    }
  });
  // Incoming opaque call messages from the group (other members' media keys) go to the caller.
  rpc.onReceive((params) => {
    const env = params?.envelope;
    const opaque = env?.callMessage?.opaqueMessage?.opaque;
    if (opaque && env.sourceUuid && proc.stdin.writable) {
      const age = typeof env.timestamp === "number" ? Math.max(0, Date.now() - env.timestamp) : 0;
      proc.stdin.write(
        `${JSON.stringify({ type: "callMessage", senderAci: env.sourceUuid, senderDeviceId: env.sourceDevice ?? 1, opaque, ageMs: age })}\n`,
      );
    }
  });
  // The test daemons run with --receive-mode on-start: every connection gets receive events.
  proc.stdin.write(
    `${JSON.stringify({ ...auth, sfuUrl: "https://sfu.voip.signal.org", hkdfExtraInfo: "", selfAci: sp.aci })}\n`,
  );
  const waitFor = (test, ms, what) =>
    new Promise((resolve, reject) => {
      const hit = events.find(test);
      if (hit) {
        return resolve(hit);
      }
      const w = { test, resolve };
      waiters.push(w);
      setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) {
          waiters.splice(i, 1);
          reject(new Error(`${sp.label}: no ${what} within ${ms} ms`));
        }
      }, ms).unref();
    });
  const exited = new Promise((r) => proc.once("exit", r));
  return { sp, rpc, proc, events, waitFor, exited, sentCount: () => sent };
}

/** Fuzzy word match: share of the sentence's words found in `text` (edit distance <= 1 for words > 3). */
export function wordMatch(sentence, text) {
  const words = (s) =>
    s
      .toLowerCase()
      .replace(/(\d)\s*\+\s*(?=\d)/g, "$1 plus ")
      .replace(
        /\b[0-9]\b/g,
        (digit) => "zero one two three four five six seven eight nine".split(" ")[Number(digit)],
      )
      .replace(/[^a-z0-9' ]+/g, " ")
      .split(/\s+/)
      .filter(Boolean);
  const want = words(sentence);
  const have = words(text);
  const close = (a, b) => {
    if (a === b) {
      return true;
    }
    if (a.length <= 3 || Math.abs(a.length - b.length) > 1) {
      return false;
    }
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        i++;
        j++;
        continue;
      }
      if (++edits > 1) {
        return false;
      }
      if (a.length > b.length) {
        i++;
      } else if (b.length > a.length) {
        j++;
      } else {
        i++;
        j++;
      }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
  };
  const found = want.filter((w) => {
    const i = have.findIndex((h) => close(w, h));
    if (i < 0) {
      return false;
    }
    have.splice(i, 1);
    return true;
  }).length;
  return want.length ? found / want.length : 0;
}

// Keep ordinary cleaned-file checks strict unless explicitly testing interactive notes.
export function agentTranscriptFile(dm, leftAt, raw = false) {
  const caption = dm.message?.trim();
  if (
    !leftAt ||
    !(dm.timestamp >= leftAt) ||
    !caption ||
    /[\r\n]/.test(caption) ||
    /^Call notes \(.*\): transcript attached\.$/.test(caption) !== raw
  ) {
    return undefined;
  }
  return dm.attachments?.find(
    (a) =>
      a.id &&
      (/\.(txt|md)$/i.test(a.filename ?? "") ||
        /^text\/(plain|markdown)\b/i.test(a.contentType ?? "")),
  );
}

/** Transcript lines: [{ speaker, text }] from "[m:ss] Name: text" lines. */
export function parseTranscript(body) {
  const lines = [];
  let current;
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^\[\d+:\d{2}\] ([^:]+): (.*)$/);
    if (match) {
      current = { speaker: match[1].trim(), text: match[2] };
      lines.push(current);
    } else if (!line.trim() || line.startsWith("[")) {
      current = undefined;
    } else if (current) {
      current.text += ` ${line.trim()}`;
    }
  }
  return lines;
}

/** Every sentence must be found (>= 80%) in the concatenated lines of its speaker. */
export function checkTranscript(body, speakers) {
  const lines = parseTranscript(body);
  const results = [];
  for (const sp of speakers) {
    const mine = lines
      .filter((l) => l.speaker === sp.label)
      .map((l) => l.text)
      .join(" ");
    const others = lines
      .filter((l) => l.speaker !== sp.label)
      .map((l) => l.text)
      .join(" ");
    for (const sentence of sp.lines) {
      const score = wordMatch(sentence, mine);
      results.push({
        speaker: sp.label,
        sentence,
        score,
        elsewhere: wordMatch(sentence, others),
        pass: score >= 0.8,
      });
    }
  }
  // Speaking order is round-robin, NOT the speaker-major order of results.
  const last = speakers
    .filter((s) => s.lines.length > 0)
    .toSorted((a, b) => a.lines.length - b.lines.length)
    .at(-1);
  const tail = [];
  for (let i = lines.length - 1; i >= 0 && lines[i].speaker === last?.label; i--) {
    tail.unshift(lines[i].text);
  }
  const lastScore = last ? wordMatch(last.lines.at(-1), tail.join(" ")) : 0;
  // Positive recall alone also passes a transcript containing invented lines.
  const unexpected = lines.filter((line) => {
    const speaker = speakers.find((sp) => sp.label === line.speaker);
    return !speaker || wordMatch(line.text, speaker.lines.join(" ")) < 0.8;
  });
  const noise =
    unexpected.length > 0 ||
    /detecting language using|detected language\s*:|\d{1,3}%\s*\||whisper_\w+:|\bprogress\s*[:=]|\S+\.py:\d+: \w*Warning:/i.test(
      body,
    );
  return {
    lines,
    results,
    lastScore,
    noise,
    pass: !noise && lastScore >= 0.8 && results.every((r) => r.pass),
  };
}

export function verifiedGone(peeked, noteTaker, departureAt, remaining) {
  return (
    peeked.at >= departureAt &&
    peeked.at - departureAt <= 5000 &&
    Array.isArray(peeked.acis) &&
    !peeked.acis.includes(noteTaker) &&
    (!remaining || peeked.acis.includes(remaining))
  );
}

async function peek(c, timeout) {
  const start = c.events.length;
  c.proc.stdin.write('{"type":"peek"}\n');
  return await c.waitFor(
    (e) => e.type === "peeked" && c.events.indexOf(e) >= start,
    timeout,
    "fresh SFU peek",
  );
}

async function main() {
  OUT_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "group-call-loop-"));
  need(GROUP, "LOOP_GROUP_ID is required");
  need(
    CALLER_BIN && fs.existsSync(CALLER_BIN),
    "LOOP_CALLER_BIN must point at signal-group-call-caller",
  );
  need(Array.isArray(SPEAKERS) && SPEAKERS.length >= 1, "LOOP_SPEAKERS needs at least one speaker");
  need(/^[0-9a-f-]{36}$/.test(NOTE_TAKER), "LOOP_NOTE_TAKER_ACI is required");
  log(
    `run in ${OUT_DIR}; ${SPEAKERS.length} speaker(s): ${SPEAKERS.map((s) => s.label).join(", ")}`,
  );
  need(
    SPEAKERS.every((s) => s.aci.toLowerCase() !== NOTE_TAKER),
    "use a different participant account",
  );
  need(
    Number.isInteger(MAX_MINUTES) && MAX_MINUTES >= 0 && MAX_MINUTES <= 1440,
    "invalid LOOP_MAX_MINUTES",
  );
  const checks = {};
  let departure;
  const departureWaiter = new Promise((resolve) => {
    departure = resolve;
  });
  const wavs = SPEAKERS.map((sp, i) =>
    sp.lines.map((text, j) =>
      wavFor(text, path.join(OUT_DIR, `say-${i}-${j}.wav`), i % 2 === 0 ? "en-us" : "en-gb"),
    ),
  );
  const logStart =
    NOTE_TAKER_LOG && fs.existsSync(NOTE_TAKER_LOG) ? fs.statSync(NOTE_TAKER_LOG).size : 0;
  const callers = [];
  let transcript;
  const transcriptWaiter = new Promise((resolve) => {
    transcript = resolve;
  });
  try {
    for (const [i, sp] of SPEAKERS.entries()) {
      const c = await startCaller(sp, i);
      callers.push(c);
      // The first caller's daemon also watches the group for the note-taker's transcript.
      if (i === 0) {
        c.rpc.onReceive(async (params) => {
          const env = params?.envelope;
          const dm = env?.dataMessage;
          if (env?.sourceUuid?.toLowerCase() !== NOTE_TAKER || dm?.groupInfo?.groupId !== GROUP) {
            return;
          }
          if (
            checks.leftAt &&
            dm.groupCallUpdate?.eraId &&
            dm.groupCallUpdate.eraId === c.events.find((e) => e.type === "era")?.eraId
          ) {
            departure(dm.timestamp ?? env.timestamp);
          }
          const att = agentTranscriptFile(
            { ...dm, timestamp: dm.timestamp ?? env.timestamp },
            checks.leftAt,
            RAW_NOTES,
          );
          if (!att) {
            return;
          }
          try {
            const got = await c.rpc.call("getAttachment", { id: att.id, groupId: GROUP });
            const b64 = typeof got === "string" ? got : got?.data;
            transcript({
              at: Date.now(),
              body: Buffer.from(b64, "base64").toString("utf8"),
            });
          } catch (err) {
            log(`could not fetch the transcript attachment: ${err.message}`);
          }
        });
      }
      const joined = await c.waitFor((e) => e.type === "joined", 60_000, "join");
      if (i === 0) {
        const era = await c.waitFor((e) => e.type === "era", 20_000, "era id");
        await c.rpc.call("sendGroupCallUpdate", { groupId: GROUP, eraId: era.eraId });
        checks.updateSentAt = Date.now();
        log(`${sp.label}: group call update posted`);
      }
      void joined;
    }
    // Note-taker joined = the first caller sees one more participant than the other callers.
    const want = SPEAKERS.length; // everyone but the first caller itself: other callers + note-taker
    const seen = await callers[0]
      .waitFor(
        (e) => e.type === "participants" && e.count >= want,
        JOIN_LIMIT_MS + 30_000,
        "note-taker in the call",
      )
      .catch(() => undefined);
    checks.noteTakerJoinMs = seen ? seen.at - checks.updateSentAt : undefined;
    log(`note-taker in the call after ${checks.noteTakerJoinMs ?? "never"} ms`);
    // Let every key reach everyone.
    await sleep(4_000);
    for (const c of callers) {
      await c
        .waitFor((e) => e.type === "mediaKey", 10_000, "a media key")
        .catch((e) => log(e.message));
    }
    const observer = callers[0];
    const beforeLeave = await peek(observer, 5000);
    checks.presentBeforeLeave = beforeLeave.acis?.includes(NOTE_TAKER) === true;
    // Speak in turns: each sentence, a pause between speakers.
    const rounds = Math.max(...SPEAKERS.map((s) => s.lines.length));
    for (let r = 0; r < rounds; r += 1) {
      for (const [i, c] of callers.entries()) {
        const wav = wavs[i][r];
        if (!wav) {
          continue;
        }
        const before = c.events.filter((e) => e.type === "spoken").length;
        c.proc.stdin.write(`${JSON.stringify({ type: "speak", wav })}\n`);
        await c
          .waitFor(
            () => c.events.filter((e) => e.type === "spoken").length > before,
            60_000,
            "end of speech",
          )
          .catch((err) => log(err.message));
        await sleep(1_500);
      }
    }
    await sleep(1_000);
    checks.leftAt = Date.now();
    for (const c of callers.slice(1)) {
      c.proc.stdin.write('{"type":"leave"}\n');
    }
    if (!MAX_MINUTES) {
      // Empty-call scenario: release the final media leg, but keep that same
      // account and its authenticated CallManager alive as an SFU observer.
      observer.proc.stdin.write('{"type":"observe"}\n');
      await observer.waitFor((e) => e.type === "observing", 5000, "observer disconnect");
      await observer.rpc.call("sendGroupCallUpdate", {
        groupId: GROUP,
        eraId: observer.events.find((e) => e.type === "era")?.eraId,
      });
    }
    // Departure update is sent right after RingRTC disconnect. Use its send
    // timestamp, not receipt, so delivery latency cannot extend the deadline.
    const departureAt = await Promise.race([
      departureWaiter,
      sleep(MAX_MINUTES * 60000 + 12000).then(() => undefined),
    ]);
    if (Number.isFinite(departureAt) && departureAt >= checks.leftAt && departureAt <= Date.now()) {
      checks.departureAt = departureAt;
      while (Date.now() < departureAt + 5000) {
        const result = await peek(observer, departureAt + 5000 - Date.now()).catch(() => undefined);
        if (!result) {
          break;
        }
        if (
          verifiedGone(result, NOTE_TAKER, departureAt, MAX_MINUTES ? observer.sp.aci : undefined)
        ) {
          checks.goneAfterMs = result.at - departureAt;
          break;
        }
        await sleep(200);
      }
    }
    observer.proc.stdin.write('{"type":"leave"}\n');
    await Promise.all(callers.map((c) => Promise.race([c.exited, sleep(10_000)])));
    log(
      `other account SFU removal: ${checks.goneAfterMs ?? "not confirmed"} ms; waiting for the ${RAW_NOTES ? "raw" : "cleaned"} transcript`,
    );
    const got = await Promise.race([
      transcriptWaiter,
      sleep(TRANSCRIPT_WAIT_MS).then(() => undefined),
    ]);
    if (!got) {
      log("FAIL: no transcript file with a one-line caption within the wait");
    } else {
      fs.writeFileSync(path.join(OUT_DIR, "transcript.txt"), got.body);
      checks.transcriptAfterLeaveMs = got.at - checks.leftAt;
      log(`transcript posted ${checks.transcriptAfterLeaveMs} ms after the callers left`);
    }
    const verdict = got
      ? checkTranscript(got.body, SPEAKERS)
      : { results: [], pass: false, lines: [] };
    for (const r of verdict.results) {
      log(
        `${r.pass ? "ok  " : "FAIL"} ${r.speaker}: ${(r.score * 100).toFixed(0)}% "${r.sentence}"${r.pass ? "" : ` (elsewhere ${(r.elsewhere * 100).toFixed(0)}%)`}`,
      );
    }
    // Note-taker log (when readable): keys and first decrypt per speaker, no late decrypt failures, left.
    let logChecks = { readable: false };
    if (NOTE_TAKER_LOG && fs.existsSync(NOTE_TAKER_LOG)) {
      const text = fs.readFileSync(NOTE_TAKER_LOG, "utf8").slice(logStart);
      logChecks = {
        readable: true,
        keys: (text.match(/media key received for member#/g) ?? []).length,
        firstAudio: (text.match(/first decrypted audio for member#/g) ?? []).length,
        decryptFailures: (text.match(/decryption failed/g) ?? []).length,
        left: /ended \((empty|leave)\)/.test(text),
      };
    }
    checks.log = logChecks;
    checks.lastSentenceScore = verdict.lastScore;
    const pass = {
      leave: checks.presentBeforeLeave && checks.goneAfterMs != null,
      lastSentence: verdict.lastScore >= 0.8,
      noTranscriberNoise: verdict.noise === false,
      join: checks.noteTakerJoinMs != null && checks.noteTakerJoinMs <= JOIN_LIMIT_MS,
      keys:
        !logChecks.readable ||
        (logChecks.keys >= SPEAKERS.length && logChecks.firstAudio >= SPEAKERS.length),
      transcript: Boolean(
        got &&
        got.at >= checks.leftAt &&
        !got.body.includes("You were the note-taker on this call."),
      ),
      words: verdict.pass,
    };
    const ok = Object.values(pass).every(Boolean);
    fs.writeFileSync(
      path.join(OUT_DIR, "result.json"),
      JSON.stringify(
        { pass: ok, checks: pass, details: checks, results: verdict.results },
        null,
        2,
      ),
    );
    log(`${ok ? "PASS" : "FAIL"} ${JSON.stringify(pass)} log=${JSON.stringify(logChecks)}`);
    process.exitCode = ok ? 0 : 1;
  } catch (err) {
    log(`FAIL: ${err.message}`);
    process.exitCode = 1;
  } finally {
    for (const c of callers) {
      if (c.proc.exitCode === null) {
        c.proc.kill("SIGTERM");
      }
      c.rpc.close();
    }
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
