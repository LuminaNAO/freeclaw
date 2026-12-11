import type { AnyAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk/llm-task";
import { createLlmTaskTool } from "./src/llm-task-tool.js";

export default function register(api: OpenClawPluginApi) {
  // A factory so the tool gets the calling run's workspace (stale-cwd design §2).
  api.registerTool(
    (ctx: { workspaceDir?: string }) =>
      createLlmTaskTool(api, { workspaceDir: ctx.workspaceDir }) as unknown as AnyAgentTool,
    { name: "llm-task", optional: true },
  );
}
