import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DefaultResourceLoader } from "@mariozechner/pi-coding-agent";
import { afterAll, describe, expect, it } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { normalizeEnv } from "./env.js";

// pi-coding-agent bundles its own jiti and calls createJiti without fsCache, so unless
// startup disables jiti's fs cache it transpiles pi extensions into the shared
// <TMPDIR>/jiti (created 0755 by whichever user gets there first).

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-jiti-env-"));
let caseIndex = 0;

afterAll(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function makeCase() {
  const root = path.join(fixtureRoot, `case-${caseIndex++}`);
  const tmpDir = path.join(root, "tmp");
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  const extensionDir = path.join(workspace, ".pi", "extensions");
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(extensionDir, { recursive: true });
  fs.writeFileSync(
    path.join(extensionDir, `probe${caseIndex}.ts`),
    "const marker: number = 1;\nexport default function (_api: unknown): void {\n  void marker;\n}\n",
    "utf-8",
  );
  return { tmpDir, workspace, agentDir };
}

async function loadPiExtensions(params: { workspace: string; agentDir: string }) {
  const loader = new DefaultResourceLoader({ cwd: params.workspace, agentDir: params.agentDir });
  await loader.reload();
  return loader.getExtensions();
}

function listSharedJitiCache(tmpDir: string): string[] {
  try {
    return fs.readdirSync(path.join(tmpDir, "jiti"));
  } catch {
    return [];
  }
}

describe("startup env: jiti shared fs cache", () => {
  it("sets JITI_FS_CACHE=false so a real pi extension load writes nothing under <TMPDIR>/jiti", async () => {
    const { tmpDir, workspace, agentDir } = makeCase();
    await withEnvAsync(
      { TMPDIR: tmpDir, JITI_FS_CACHE: undefined, JITI_CACHE: undefined },
      async () => {
        normalizeEnv();

        const result = await loadPiExtensions({ workspace, agentDir });

        expect(result.errors).toEqual([]);
        expect(result.extensions).toHaveLength(1);
        expect(listSharedJitiCache(tmpDir)).toEqual([]);
        expect(process.env.JITI_FS_CACHE).toBe("false");
      },
    );
  });

  it("overrides an inherited JITI_FS_CACHE=true", async () => {
    await withEnvAsync({ JITI_FS_CACHE: "true" }, async () => {
      normalizeEnv();
      expect(process.env.JITI_FS_CACHE).toBe("false");
    });
  });

  it("control: without the startup setting the same load does write the shared cache", async () => {
    const { tmpDir, workspace, agentDir } = makeCase();
    await withEnvAsync(
      { TMPDIR: tmpDir, JITI_FS_CACHE: undefined, JITI_CACHE: undefined },
      async () => {
        const result = await loadPiExtensions({ workspace, agentDir });

        expect(result.extensions).toHaveLength(1);
        expect(listSharedJitiCache(tmpDir).length).toBeGreaterThan(0);
      },
    );
  });
});
