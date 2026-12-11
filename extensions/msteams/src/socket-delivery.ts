import type { MSTeamsAdapter } from "./messenger.js";
/**
 * Glue between socket mode and the existing activity pipeline.
 *
 * Each envelope's payload is run through the same CloudAdapter.process + activity handler
 * the HTTP webhook uses (same routing, allow-lists, session mapping, outbound replies via
 * the activity's serviceUrl). Only the transport differs: instead of an express request
 * we hand the adapter a request-shaped object and capture the response it writes, which
 * becomes the reply frame (invoke status + body).
 */
import type { MSTeamsActivityHandler } from "./monitor-handler.js";
import type { MSTeamsSocketActivityHandler, MSTeamsSocketEnvelope } from "./socket-mode.js";

/** Standard Bot Framework audience used to pick the outbound token scope. */
const BOT_FRAMEWORK_AUDIENCE = "https://api.botframework.com";

type CapturedResponse = {
  statusCode: number;
  body: unknown;
  headersSent: boolean;
  writableEnded: boolean;
  status: (code: number) => CapturedResponse;
  setHeader: (name: string, value: string) => CapturedResponse;
  send: (body: unknown) => CapturedResponse;
  end: () => CapturedResponse;
};

function createCapturedResponse(): CapturedResponse {
  const res: CapturedResponse = {
    statusCode: 200,
    body: undefined,
    headersSent: false,
    writableEnded: false,
    status(code) {
      res.statusCode = code;
      return res;
    },
    setHeader() {
      return res;
    },
    send(body) {
      res.body = body;
      res.headersSent = true;
      return res;
    },
    end() {
      res.headersSent = true;
      res.writableEnded = true;
      return res;
    },
  };
  return res;
}

function flattenHeaders(
  headers: MSTeamsSocketEnvelope["headers"],
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined || key.toLowerCase() === "authorization") {
      continue;
    }
    out[key.toLowerCase()] = value;
  }
  return out;
}

/**
 * Build the socket activity handler. ACS authenticated the socket, so there is no
 * per-activity JWT; the identity below mirrors what the JWT middleware yields for a
 * Bot Framework token addressed to this bot (audience = app id, no azp/appid claim),
 * so the adapter mints outbound tokens exactly as on the HTTP path.
 */
export function createMSTeamsSocketActivityHandler(params: {
  appId: string;
  adapter: MSTeamsAdapter;
  handler: MSTeamsActivityHandler;
}): MSTeamsSocketActivityHandler {
  const { appId, adapter, handler } = params;
  return async (activity, envelope) => {
    const req = {
      body: activity,
      headers: flattenHeaders(envelope.headers),
      user: { aud: appId, iss: BOT_FRAMEWORK_AUDIENCE },
    };
    const res = createCapturedResponse();
    await adapter.process(req, res, (context: unknown) => handler.run!(context));
    return { status: res.statusCode, body: res.body };
  };
}
