/**
 * collaboration-mode §1: a compact line diff of visible text for the wake message.
 * Common head and tail lines are trimmed, the middle is diffed by LCS when it is small enough,
 * otherwise shown as removed and added blocks. The output is capped at `maxChars`.
 */

export const COLLABORATION_DIFF_MAX_CHARS = 4000;
/** Above this many middle lines on both sides (product), skip LCS and show blocks. */
const LCS_MAX_CELLS = 250_000;
const TRUNCATED_MARK = "… (diff truncated)";

function splitLines(text: string): string[] {
  if (!text) {
    return [];
  }
  return text.replace(/\r\n?/g, "\n").split("\n");
}

type Op = { kind: "same" | "del" | "add"; line: string };

function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = LCS length of a[i:], b[j:]
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "same", line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "del", line: a[i] });
      i++;
    } else {
      ops.push({ kind: "add", line: b[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", line: a[i++] });
  }
  while (j < m) {
    ops.push({ kind: "add", line: b[j++] });
  }
  return ops;
}

/**
 * Lines of the form `@@ line N`, `- old`, `+ new`. Empty string when the texts are equal.
 */
export function compactTextDiff(
  before: string | null | undefined,
  after: string | null | undefined,
  maxChars = COLLABORATION_DIFF_MAX_CHARS,
): string {
  const a = splitLines(before ?? "");
  const b = splitLines(after ?? "");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head++;
  }
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  if (midA.length === 0 && midB.length === 0) {
    return "";
  }
  const ops =
    midA.length * midB.length <= LCS_MAX_CELLS
      ? lcsOps(midA, midB)
      : [
          ...midA.map((line) => ({ kind: "del" as const, line })),
          ...midB.map((line) => ({ kind: "add" as const, line })),
        ];
  const out: string[] = [];
  let lineNo = head + 1; // 1-based line in the new text
  let inHunk = false;
  for (const op of ops) {
    if (op.kind === "same") {
      inHunk = false;
      lineNo++;
      continue;
    }
    if (!inHunk) {
      out.push(`@@ line ${lineNo}`);
      inHunk = true;
    }
    if (op.kind === "del") {
      out.push(`- ${op.line}`);
    } else {
      out.push(`+ ${op.line}`);
      lineNo++;
    }
  }
  return capText(out.join("\n"), maxChars);
}

export function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const room = Math.max(0, maxChars - TRUNCATED_MARK.length - 1);
  const cut = text.slice(0, room);
  const lastBreak = cut.lastIndexOf("\n");
  return `${lastBreak > room / 2 ? cut.slice(0, lastBreak) : cut}\n${TRUNCATED_MARK}`;
}
