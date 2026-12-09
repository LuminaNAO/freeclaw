import { describe, expect, it, vi } from "vitest";
import { sendMSTeamsDispatchFailure } from "./message-handler.js";

// docs/design/gateway-plain-errors-and-stale-cwd.md §1: a failed Teams dispatch posts one plain
// line, never the raw error.
describe("msteams dispatch failure", () => {
  it("a thrown dispatch error produces the one plain line with no path", async () => {
    const send = vi.fn(async () => undefined);
    const err = new Error(
      "EACCES: permission denied, mkdir '/home/someone/.openclaw/workspace-removed'",
    );
    await sendMSTeamsDispatchFailure({ error: err, sessionKey: "agent:main:msteams:dm:x", send });
    expect(send).toHaveBeenCalledTimes(1);
    const text = (send.mock.calls[0] as unknown as [string])[0];
    expect(text).toBe(
      "Sorry, something went wrong on my side and I couldn't answer. Please try again in a moment.",
    );
    expect(text).not.toMatch(/\/home\/|EACCES|mkdir|Agent failed|\n/);
  });

  it("a failing send is swallowed (best effort)", async () => {
    const send = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(
      sendMSTeamsDispatchFailure({ error: new Error("boom"), send }),
    ).resolves.toBeUndefined();
  });
});
