import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  peekDesktopUploads,
  queueDesktopUpload,
  resetDesktopUploadsForTest,
  type DesktopUpload,
} from "../../infra/desktop-uploads.js";
import { buildInboundMediaNote } from "../media-note.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import { applyDesktopUploadsToTurn, DESKTOP_UPLOAD_NOTE_PREFIX } from "./desktop-uploads.js";
import { registerGetReplyCommonMocks } from "./get-reply.test-mocks.js";

/** docs/design/desktop-link.md §6: an upload arrives on the session's next turn. */

const A_DM = "agent:main:signal:direct:uuid:00000000-0000-4000-8000-00000000000a";
const B_DM = "agent:main:signal:direct:uuid:00000000-0000-4000-8000-00000000000b";

const mocks = vi.hoisted(() => ({
  initSessionState: vi.fn(),
}));

registerGetReplyCommonMocks();
vi.mock("./get-reply-directives.js", () => ({
  resolveReplyDirectives: vi.fn(async () => ({
    kind: "continue",
    result: { directives: {}, modelState: {}, command: { isAuthorizedSender: true } },
  })),
}));
vi.mock("./get-reply-inline-actions.js", () => ({
  handleInlineActions: vi.fn(async () => ({ kind: "continue", directives: {} })),
}));
vi.mock("./session.js", () => ({ initSessionState: mocks.initSessionState }));

const { getReplyFromConfig } = await import("./get-reply.js");
const { runPreparedReply } = await import("./get-reply-run.js");
const runMock = vi.mocked(runPreparedReply);

function upload(name: string, mime: string): DesktopUpload {
  return {
    path: `/state/media/inbound/desktop/0000/${name}`,
    mime,
    name,
    size: 3,
    sha256: "0".repeat(64),
    deviceId: "a".repeat(64),
    receivedAtMs: 1,
  };
}

function sessionStateFor(sessionKey: string, sessionCtx: TemplateContext) {
  return {
    sessionCtx,
    sessionEntry: {},
    previousSessionEntry: {},
    sessionStore: {},
    sessionKey,
    sessionId: "session-1",
    isNewSession: false,
    resetTriggered: false,
    systemSent: false,
    abortedLastRun: false,
    storePath: "/tmp/sessions.json",
    sessionScope: "per-sender",
    groupResolution: undefined,
    isGroup: false,
    triggerBodyNormalized: "",
    bodyStripped: "",
  };
}

beforeEach(() => {
  process.env.OPENCLAW_TEST_FAST = "1";
  resetDesktopUploadsForTest();
  mocks.initSessionState.mockReset();
  runMock.mockClear();
});

describe("desktop uploads on the next turn (desktop-link §6)", () => {
  it("an upload arrives on the next turn of its session as a normal attachment, once", async () => {
    queueDesktopUpload(A_DM, upload("plan.pdf", "application/pdf"));
    queueDesktopUpload(B_DM, upload("other.txt", "text/plain"));
    const sessionCtx = { Body: "what do you think?", BodyStripped: "what do you think?" };
    mocks.initSessionState.mockResolvedValue(sessionStateFor(A_DM, sessionCtx));
    const ctx: MsgContext = {
      Provider: "signal",
      Body: "what do you think?",
      SessionKey: A_DM,
      MediaPaths: ["/state/media/inbound/photo.jpg"],
      MediaTypes: ["image/jpeg"],
    };

    await getReplyFromConfig(ctx, undefined, {});

    const runArgs = runMock.mock.calls[0]?.[0] as {
      ctx: MsgContext;
      sessionCtx: TemplateContext;
    };
    expect(runArgs.ctx.MediaPaths).toEqual([
      "/state/media/inbound/photo.jpg",
      "/state/media/inbound/desktop/0000/plan.pdf",
    ]);
    expect(runArgs.ctx.MediaTypes).toEqual(["image/jpeg", "application/pdf"]);
    expect(runArgs.sessionCtx.MediaPaths).toEqual(runArgs.ctx.MediaPaths);
    expect(runArgs.sessionCtx.BodyStripped).toBe(
      `${DESKTOP_UPLOAD_NOTE_PREFIX} 1 file: plan.pdf]\nwhat do you think?`,
    );
    // The normal media note lists it like any other inbound attachment.
    expect(buildInboundMediaNote(runArgs.ctx)).toContain(
      "/state/media/inbound/desktop/0000/plan.pdf (application/pdf)",
    );
    // Taken once; another session's upload stays for that session.
    expect(peekDesktopUploads(A_DM)).toEqual([]);
    expect(peekDesktopUploads(B_DM)).toHaveLength(1);

    runMock.mockClear();
    const next: MsgContext = { Provider: "signal", Body: "again", SessionKey: A_DM };
    mocks.initSessionState.mockResolvedValue(
      sessionStateFor(A_DM, { Body: "again", BodyStripped: "again" }),
    );
    await getReplyFromConfig(next, undefined, {});
    const again = runMock.mock.calls[0]?.[0] as { ctx: MsgContext };
    expect(again.ctx.MediaPaths).toBeUndefined();
  });

  it("a heartbeat turn leaves uploads for the human's next message", () => {
    queueDesktopUpload(A_DM, upload("a.txt", "text/plain"));
    const ctx: MsgContext = { Body: "hb" };
    const sessionCtx: TemplateContext = { Body: "hb" };
    expect(
      applyDesktopUploadsToTurn({ ctx, sessionCtx, sessionKey: A_DM, isHeartbeat: true }),
    ).toEqual([]);
    expect(peekDesktopUploads(A_DM)).toHaveLength(1);
  });

  it("an upload alone (empty message) still makes a prompt; names cannot fake markers", () => {
    queueDesktopUpload(A_DM, upload("x].txt", "text/plain"));
    queueDesktopUpload(A_DM, upload("y.png", "image/png"));
    const ctx: MsgContext = { Body: "", MediaUrls: [] };
    const sessionCtx: TemplateContext = { Body: "" };
    const taken = applyDesktopUploadsToTurn({ ctx, sessionCtx, sessionKey: A_DM });
    expect(taken).toHaveLength(2);
    expect(sessionCtx.BodyStripped).toBe(`${DESKTOP_UPLOAD_NOTE_PREFIX} 2 files: x_.txt, y.png]`);
    expect(ctx.MediaPath).toBe("/state/media/inbound/desktop/0000/x].txt");
    expect(ctx.MediaUrls).toEqual(["", ""]);
  });
});
