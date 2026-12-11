/**
 * gateway-plain-errors §1: the structured "model not allowed" reason. Model selection records it
 * when the configured allowlist rejects a model, so a failed run can say so without anyone
 * re-reading error prose.
 */
export const MODEL_NOT_ALLOWED_REASON = "model_not_allowed" as const;

export type ModelNotAllowed = {
  reason: typeof MODEL_NOT_ALLOWED_REASON;
  provider: string;
  model: string;
};

/** A run failure caused by a model the configuration does not allow. */
export class ModelNotAllowedError extends Error {
  readonly reason = MODEL_NOT_ALLOWED_REASON;
  readonly provider: string;
  readonly model: string;

  constructor(params: { provider: string; model: string; message?: string }) {
    super(params.message ?? `model not allowed: ${params.provider}/${params.model}`);
    this.name = "ModelNotAllowedError";
    this.provider = params.provider;
    this.model = params.model;
  }
}

/** Read by shape (name + reason), so it holds across module instances. */
export function isModelNotAllowedError(err: unknown): err is ModelNotAllowedError {
  return (
    err instanceof Error &&
    err.name === "ModelNotAllowedError" &&
    (err as { reason?: unknown }).reason === MODEL_NOT_ALLOWED_REASON &&
    typeof (err as { provider?: unknown }).provider === "string" &&
    typeof (err as { model?: unknown }).model === "string"
  );
}
