import { z } from "zod";
import { listDesktopLinkConfigIssues } from "./desktop-link.js";

/** gateway.desktopLink (docs/design/desktop-link.md §1). Off by default. */
export const GatewayDesktopLinkSchema = z
  .object({
    statusMinMs: z.number().int().positive().max(2147483647).optional(),
    enabled: z.boolean().optional(),
    bind: z.string().optional(),
    port: z.number().int().positive().max(65535).optional(),
    tls: z
      .object({
        certFile: z.string().optional(),
        keyFile: z.string().optional(),
      })
      .strict()
      .optional(),
    deskHosts: z.array(z.string()).max(64).optional(),
    deskPorts: z
      .tuple([z.number().int().min(1).max(65535), z.number().int().min(1).max(65535)])
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const issue of listDesktopLinkConfigIssues(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issue.path.split("."),
        message: issue.message,
      });
    }
  })
  .optional();
