import { describe, expect, it } from "vitest";
import {
  DESKTOP_CANVAS_MAX_TABLE_ROWS,
  desktopCanvasKindForMime,
  parseDesktopCsv,
  validateDesktopCanvasTable,
} from "./canvas.js";

describe("desktop canvas kinds (desktop-link §6)", () => {
  it("maps each mime type to its kind", () => {
    expect(desktopCanvasKindForMime("image/png")).toBe("image");
    expect(desktopCanvasKindForMime("image/svg+xml")).toBe("image");
    expect(desktopCanvasKindForMime("application/pdf")).toBe("pdf");
    expect(desktopCanvasKindForMime("text/markdown")).toBe("markdown");
    expect(desktopCanvasKindForMime("text/markdown; charset=utf-8")).toBe("markdown");
    expect(desktopCanvasKindForMime("text/csv")).toBe("table");
    expect(desktopCanvasKindForMime("text/plain")).toBe("text");
    expect(desktopCanvasKindForMime("text/javascript")).toBe("text");
    expect(desktopCanvasKindForMime("application/zip")).toBe("file");
    expect(desktopCanvasKindForMime("application/octet-stream")).toBe("file");
    expect(desktopCanvasKindForMime(undefined)).toBe("file");
  });

  it("parses csv with quotes, doubled quotes, CRLF and a BOM", () => {
    const table = parseDesktopCsv('\uFEFFname,note\r\n"a, b","say ""hi"""\r\nc,\n');
    expect(table).toEqual({
      columns: ["name", "note"],
      rows: [
        ["a, b", 'say "hi"'],
        ["c", ""],
      ],
    });
    expect(parseDesktopCsv('a,"unterminated')).toBeNull();
    expect(parseDesktopCsv("")).toBeNull();
  });

  it("refuses a csv over the row limit", () => {
    const ok = ["h", ...Array.from({ length: DESKTOP_CANVAS_MAX_TABLE_ROWS }, (_, i) => `${i}`)];
    expect(parseDesktopCsv(ok.join("\n"))?.rows).toHaveLength(DESKTOP_CANVAS_MAX_TABLE_ROWS);
    expect(parseDesktopCsv([...ok, "x"].join("\n"))).toBeNull();
  });

  it("validates an inline table: shape, cells and 5,000 rows", () => {
    expect(
      validateDesktopCanvasTable({ columns: ["a"], rows: [[1], ["x"], [null], [true]] }),
    ).toEqual({ ok: true, table: { columns: ["a"], rows: [[1], ["x"], [null], [true]] } });
    expect(validateDesktopCanvasTable({ columns: ["a"] }).ok).toBe(false);
    expect(validateDesktopCanvasTable({ columns: ["a"], rows: [[{}]] }).ok).toBe(false);
    expect(validateDesktopCanvasTable({ columns: ["a"], rows: [[Number.NaN]] }).ok).toBe(false);
    const rows = Array.from({ length: DESKTOP_CANVAS_MAX_TABLE_ROWS + 1 }, () => [1]);
    expect(validateDesktopCanvasTable({ columns: ["a"], rows }).ok).toBe(false);
    expect(validateDesktopCanvasTable({ columns: ["a"], rows: rows.slice(1) }).ok).toBe(true);
  });
});
