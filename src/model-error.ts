import { redactDiagnosticText } from "./diagnostic-text.js";
import type { ModelDiagnostic, ModelErrorDetails, ModelErrorKind } from "./types.js";

const kinds: readonly ModelErrorKind[] = [
  "network", "timeout", "rate-limit", "server", "interrupted", "auth", "quota", "request", "response", "unknown",
];
const localTypes: readonly NonNullable<ModelDiagnostic["localType"]>[] = [
  "network", "dns", "tls", "request-timeout", "first-progress-timeout", "stream-idle-timeout",
  "stream-interrupted", "invalid-response", "unknown",
];

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keep only recognized diagnostic fields and redact known secrets before forwarding. */
export function sanitizeModelDiagnostic(value: unknown, secrets: readonly string[] = []): ModelDiagnostic | undefined {
  if (!record(value)) return;
  const result: ModelDiagnostic = {};
  for (const key of ["model", "providerStatus", "providerRequestId", "finishReason", "blockReason"] as const) {
    const raw = value[key];
    if (typeof raw !== "string") continue;
    const text = redactDiagnosticText(raw, secrets, 160);
    if (text && /^[\w.:[\]/-]+$/u.test(text)) result[key] = text;
  }
  const provider = value.provider;
  if (provider === "gemini" || provider === "deepseek" || provider === "openai-compatible") result.provider = provider;
  const http = value.httpStatus;
  if (typeof http === "number" && Number.isInteger(http) && http >= 100 && http <= 599) result.httpStatus = http;
  const code = value.providerCode;
  if (typeof code === "number" && Number.isSafeInteger(code)) result.providerCode = code;
  else if (typeof code === "string") {
    const text = redactDiagnosticText(code, secrets, 160);
    if (text && /^[\w.:[\]/-]+$/u.test(text)) result.providerCode = text;
  }
  if (typeof value.message === "string") {
    const message = redactDiagnosticText(value.message, secrets);
    if (message) result.message = message;
  }
  if (value.empty === "no-candidates" || value.empty === "no-content") result.empty = value.empty;
  const localType = localTypes.find(candidate => candidate === value.localType);
  if (localType) result.localType = localType;
  if (Array.isArray(value.safety)) {
    const safety = value.safety.slice(0, 16).flatMap((item: unknown) => {
      if (!record(item) || typeof item.category !== "string") return [];
      const category = redactDiagnosticText(item.category, secrets, 80);
      if (!category || !/^\w+$/u.test(category)) return [];
      const probability = typeof item.probability === "string"
        ? redactDiagnosticText(item.probability, secrets, 80) : undefined;
      return [{ category, ...(probability && /^\w+$/u.test(probability) ? { probability } : {}),
        ...(typeof item.blocked === "boolean" ? { blocked: item.blocked } : {}) }];
    });
    if (safety.length) result.safety = safety;
  }
  return Object.keys(result).length ? result : undefined;
}

/** A classified provider or adapter failure used for model retry and fallback decisions. */
export class ModelRequestError extends Error {
  readonly details: Readonly<ModelErrorDetails>;
  constructor(message: string, details: ModelErrorDetails, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModelRequestError";
    this.details = Object.freeze({ ...details });
  }
}

export function modelErrorDetails(error: unknown): Readonly<ModelErrorDetails> {
  if (!(error instanceof ModelRequestError)) return { kind: "unknown" };
  return validateModelErrorDetails(error.details);
}

export function validateModelErrorDetails(d: Readonly<ModelErrorDetails>): Readonly<ModelErrorDetails> {
  if (!kinds.includes(d.kind)
    || (d.status !== undefined && (!Number.isInteger(d.status) || d.status < 100 || d.status > 599))
    || (d.code !== undefined && typeof d.code !== "string")
    || (d.retryAfterMs !== undefined && (!Number.isSafeInteger(d.retryAfterMs) || d.retryAfterMs < 0))) {
    return { kind: "unknown" };
  }
  const { diagnostic, ...details } = d;
  const checked = sanitizeModelDiagnostic(diagnostic);
  return { ...details, ...(checked ? { diagnostic: checked } : {}) };
}
