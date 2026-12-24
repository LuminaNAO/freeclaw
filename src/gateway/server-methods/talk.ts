import fs from "node:fs";
import path from "node:path";
import { readConfigFileSnapshot } from "../../config/config.js";
import { redactConfigObject } from "../../config/redact-snapshot.js";
import { buildTalkConfigResponse } from "../../config/talk.js";
import { resolveSystemdServiceName } from "../../daemon/systemd.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateTalkConfigParams,
  validateTalkModeParams,
} from "../protocol/index.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";

const ADMIN_SCOPE = "operator.admin";
const TALK_SECRETS_SCOPE = "operator.talk.secrets";

function canReadTalkSecrets(client: { connect?: { scopes?: string[] } } | null): boolean {
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE) || scopes.includes(TALK_SECRETS_SCOPE);
}

type State = { phase: "idle" | "starting" | "live" | "stopping"; error?: string };
// The panel matches the invocation against systemd, even after an unclean exit.
function publishPanelState(state: State) {
  const { XDG_RUNTIME_DIR: dir, INVOCATION_ID: invocation } = process.env;
  if (!dir || !invocation) {
    return;
  }
  const unit = resolveSystemdServiceName(process.env);
  if (unit.includes("/")) {
    return;
  }
  const file = path.join(dir, `${unit}.talk.json`);
  const temp = `${file}.${process.pid}`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ invocation, ...state }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } catch {
    // The optional panel must not interfere with Talk.
  }
}

let state: State = { phase: "idle" };
let current: ReturnType<typeof import("../local-talk.js").openTalk> | undefined;
export async function closeTalk() {
  if (!current) {
    state = { phase: "idle" };
  }
  await current?.close();
}

const control: GatewayRequestHandler = async (opts) => {
  const { req, client, respond, context, params } = opts;
  if (!client?.localDirect || Object.keys(params).length) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "Use the local gateway without parameters"),
    );
    return;
  }
  function set(next: State) {
    state = next;
    publishPanelState(state);
    context.broadcast("talk.state", state);
  }
  if (req.method === "talk.start" && state.phase === "idle") {
    const pending: State = { phase: "starting" };
    set(pending);
    try {
      const { openTalk } = await import("../local-talk.js");
      if (state === pending) {
        current = openTalk(
          opts,
          () => set({ phase: "live" }),
          (error) => {
            current = undefined;
            set({ phase: "idle", error });
          },
        );
      }
    } catch {
      if (state === pending) {
        set({ phase: "idle", error: "Check voice setup" });
      }
    }
  } else if (req.method === "talk.stop" && state.phase !== "idle") {
    if (current) {
      set({ phase: "stopping" });
      current.stop();
    } else {
      set({ phase: "idle" });
    }
  }
  respond(true, state, undefined);
};
export const talkHandlers: GatewayRequestHandlers = {
  "talk.start": control,
  "talk.stop": control,
  "talk.state": control,
  "talk.config": async ({ params, respond, client }) => {
    if (!validateTalkConfigParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid talk.config params: ${formatValidationErrors(validateTalkConfigParams.errors)}`,
        ),
      );
      return;
    }

    const includeSecrets = Boolean((params as { includeSecrets?: boolean }).includeSecrets);
    if (includeSecrets && !canReadTalkSecrets(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `missing scope: ${TALK_SECRETS_SCOPE}`),
      );
      return;
    }

    const snapshot = await readConfigFileSnapshot();
    const configPayload: Record<string, unknown> = {};

    const talkSource = includeSecrets
      ? snapshot.config.talk
      : redactConfigObject(snapshot.config.talk);
    const talk = buildTalkConfigResponse(talkSource);
    if (talk) {
      configPayload.talk = talk;
    }

    const sessionMainKey = snapshot.config.session?.mainKey;
    if (typeof sessionMainKey === "string") {
      configPayload.session = { mainKey: sessionMainKey };
    }

    const seamColor = snapshot.config.ui?.seamColor;
    if (typeof seamColor === "string") {
      configPayload.ui = { seamColor };
    }

    respond(true, { config: configPayload }, undefined);
  },
  "talk.mode": ({ params, respond, context, client, isWebchatConnect }) => {
    if (client && isWebchatConnect(client.connect) && !context.hasConnectedMobileNode()) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "talk disabled: no connected iOS/Android nodes"),
      );
      return;
    }
    if (!validateTalkModeParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid talk.mode params: ${formatValidationErrors(validateTalkModeParams.errors)}`,
        ),
      );
      return;
    }
    const payload = {
      enabled: (params as { enabled: boolean }).enabled,
      phase: (params as { phase?: string }).phase ?? null,
      ts: Date.now(),
    };
    context.broadcast("talk.mode", payload, { dropIfSlow: true });
    respond(true, payload, undefined);
  },
};
