import { normalizeMimeType } from "../../media/mime.js";

/**
 * docs/design/desktop-link.md §6: the agent canvas. Limits, the kind of an item (from its mime
 * type) and the small CSV reader used to show a csv file as a table.
 */

export const DESKTOP_CANVAS_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DESKTOP_CANVAS_MAX_MARKDOWN_BYTES = 200 * 1024;
export const DESKTOP_CANVAS_MAX_TABLE_ROWS = 5000;
/** Sane caps of our own for an inline table (not in the design): columns and serialized size. */
export const DESKTOP_CANVAS_MAX_TABLE_COLUMNS = 500;
export const DESKTOP_CANVAS_MAX_TABLE_BYTES = 10 * 1024 * 1024;
/** Text, markdown and csv files up to this size are sent inline as well as by blob. */
export const DESKTOP_CANVAS_MAX_INLINE_BYTES = DESKTOP_CANVAS_MAX_MARKDOWN_BYTES;

export type DesktopCanvasKind = "image" | "pdf" | "text" | "markdown" | "table" | "file";

export type DesktopCanvasCell = string | number | boolean | null;

export type DesktopCanvasTable = {
  columns: string[];
  rows: DesktopCanvasCell[][];
};

export type DesktopCanvasItem = {
  id: string;
  kind: DesktopCanvasKind;
  title: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  text?: string;
  table?: DesktopCanvasTable;
};

/** §6: image, pdf, text or markdown, csv as a table, anything else a file. */
export function desktopCanvasKindForMime(mime: string | null | undefined): DesktopCanvasKind {
  const normalized = normalizeMimeType(mime) ?? "";
  if (normalized.startsWith("image/")) {
    return "image";
  }
  if (normalized === "application/pdf") {
    return "pdf";
  }
  if (normalized === "text/markdown" || normalized === "text/x-markdown") {
    return "markdown";
  }
  if (normalized === "text/csv") {
    return "table";
  }
  if (normalized.startsWith("text/")) {
    return "text";
  }
  return "file";
}

/**
 * Parse RFC 4180 CSV (quoted fields, doubled quotes, CRLF or LF). The first row is the header.
 * Returns null when the text is not well formed or exceeds the table limits.
 */
export function parseDesktopCsv(text: string): DesktopCanvasTable | null {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  let i = 0;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const pushRecord = () => {
    record.push(field);
    field = "";
    records.push(record);
    record = [];
  };
  while (i < source.length) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (field.length > 0) {
        return null;
      }
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      record.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      pushRecord();
      i += ch === "\r" && source[i + 1] === "\n" ? 2 : 1;
      if (records.length > DESKTOP_CANVAS_MAX_TABLE_ROWS + 1) {
        return null;
      }
      continue;
    }
    field += ch;
    i += 1;
  }
  if (inQuotes) {
    return null;
  }
  if (field.length > 0 || record.length > 0) {
    pushRecord();
  }
  if (records.length === 0) {
    return null;
  }
  const [columns, ...rows] = records;
  if (
    rows.length > DESKTOP_CANVAS_MAX_TABLE_ROWS ||
    columns.length > DESKTOP_CANVAS_MAX_TABLE_COLUMNS
  ) {
    return null;
  }
  return { columns, rows };
}

/** Validate a `table` tool argument; returns the table or a reason. */
export function validateDesktopCanvasTable(
  input: unknown,
): { ok: true; table: DesktopCanvasTable } | { ok: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "table must be { columns: [...], rows: [[...]] }" };
  }
  const { columns, rows } = input as { columns?: unknown; rows?: unknown };
  if (!Array.isArray(columns) || !Array.isArray(rows)) {
    return { ok: false, reason: "table must be { columns: [...], rows: [[...]] }" };
  }
  if (columns.length > DESKTOP_CANVAS_MAX_TABLE_COLUMNS) {
    return { ok: false, reason: `at most ${DESKTOP_CANVAS_MAX_TABLE_COLUMNS} columns` };
  }
  if (rows.length > DESKTOP_CANVAS_MAX_TABLE_ROWS) {
    return { ok: false, reason: `at most ${DESKTOP_CANVAS_MAX_TABLE_ROWS} rows` };
  }
  const isCell = (v: unknown): v is DesktopCanvasCell =>
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v));
  const cols = columns.map((c) => (typeof c === "string" ? c : String(c)));
  const out: DesktopCanvasCell[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || !row.every(isCell)) {
      return { ok: false, reason: "each row is a list of strings, numbers, booleans or null" };
    }
    out.push(row.slice());
  }
  const table = { columns: cols, rows: out };
  if (Buffer.byteLength(JSON.stringify(table), "utf8") > DESKTOP_CANVAS_MAX_TABLE_BYTES) {
    return { ok: false, reason: "table is too large" };
  }
  return { ok: true, table };
}
