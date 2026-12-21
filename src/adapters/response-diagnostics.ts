import OpenAI from "openai";
import { diagnosticSecrets, redactDiagnosticText } from "../diagnostic-text.js";
import { sanitizeModelDiagnostic } from "../model-error.js";
import type { ModelDiagnostic, ModelErrorDetails, ModelPort } from "../types.js";

type Request = Parameters<ModelPort["stream"]>[0];
type LocalType = NonNullable<ModelDiagnostic["localType"]>;

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
}

function requestId(headers: Headers | undefined): string | undefined {
  return headers?.get("x-request-id") ?? headers?.get("x-goog-request-id") ?? undefined;
}

function localType(details: Readonly<ModelErrorDetails>, error: unknown): LocalType | undefined {
  if (details.code === "MODEL_FIRST_PROGRESS_TIMEOUT") return "first-progress-timeout";
  if (details.code === "MODEL_IDLE_TIMEOUT") return "stream-idle-timeout";
  if (details.code === "ENOTFOUND" || details.code === "EAI_AGAIN") return "dns";
  if (details.code && /CERT|TLS/.test(details.code)) return "tls";
  if (details.kind === "interrupted") return "stream-interrupted";
  if (details.kind === "timeout" && details.status === undefined) return "request-timeout";
  if (details.kind === "network" || error instanceof OpenAI.APIConnectionError) return "network";
  if (details.kind === "response") return "invalid-response";
  if (details.status === undefined) return "unknown";
}

function requestEchoes({ system, messages }: Request): string[] {
  const texts = [
    system, ...messages.flatMap(message => [
      ...(typeof message.content === "string" ? [message.content]
        : message.content.flatMap(part => part.type === "text" ? [part.text] : [])),
      message.reasoningContent,
    ]),
  ];
  return texts.flatMap(value => value?.split(/\r?\n/u).map(line => line.trim())
    .filter(line => line.length >= 8).map(line => line.slice(0, 4096)) ?? []).slice(-256);
}

export class ResponseDiagnostics {
  private readonly base: ModelDiagnostic;
  private readonly secrets: string[];
  private status?: number;
  private seenCandidate = false;

  constructor(provider: NonNullable<ModelDiagnostic["provider"]>, model: string, private readonly credentials: readonly string[]) {
    this.base = { provider, model };
    this.secrets = diagnosticSecrets(credentials);
  }

  redact(message: string): string | undefined {
    return redactDiagnosticText(message, this.secrets);
  }

  response(response: Response): void {
    this.status = response.status;
    this.base.providerRequestId = requestId(response.headers);
  }

  frame(chunk: unknown, choice: unknown): void {
    const frame = record(chunk);
    const feedback = record(frame?.promptFeedback ?? frame?.prompt_feedback);
    const candidates = frame?.candidates;
    const item = Array.isArray(candidates) ? record(candidates[0]) : undefined;
    const first = record(choice);
    if (first || item) this.seenCandidate = true;
    const finishReason = first?.finish_reason ?? item?.finishReason ?? item?.finish_reason;
    const blockReason = feedback?.blockReason ?? feedback?.block_reason ?? first?.block_reason;
    const safety = first?.safetyRatings ?? first?.safety_ratings ?? item?.safetyRatings ?? item?.safety_ratings
      ?? feedback?.safetyRatings ?? feedback?.safety_ratings;
    if (finishReason == null && blockReason == null && safety == null) return;
    const observed = sanitizeModelDiagnostic({ finishReason, blockReason, safety }, this.secrets);
    Object.assign(this.base, observed);
  }

  finish(empty: boolean): void {
    if (!empty) return;
    this.base.empty = this.seenCandidate ? "no-content" : "no-candidates";
  }

  emptyResponse(): Extract<import("../types.js").ModelChunk, { type: "metadata" }>["responseDiagnostic"] {
    if (!this.base.empty) return;
    const diagnostic = sanitizeModelDiagnostic({ ...this.base, httpStatus: this.status }, this.secrets);
    const reason = this.base.finishReason?.toUpperCase();
    const abnormal = Boolean(this.base.blockReason ||
      (reason && !["STOP", "TOOL_CALLS", "FUNCTION_CALL"].includes(reason)));
    return { details: { kind: "response", diagnostic }, ...(abnormal ? { abnormal: true } : {}) };
  }

  failure(error: unknown, details: Readonly<ModelErrorDetails>, request: Request): Readonly<ModelErrorDetails> {
    const sdk = error instanceof OpenAI.APIError ? error : undefined;
    const body = record(sdk?.error);
    const provider = record(body?.error) ?? body;
    const secrets = typeof provider?.message === "string"
      ? diagnosticSecrets([...this.credentials, ...requestEchoes(request)]) : this.secrets;
    const diagnostic = sanitizeModelDiagnostic({
      ...this.base,
      ...details.diagnostic,
      httpStatus: details.status ?? this.status ?? details.diagnostic?.httpStatus,
      providerCode: provider?.code ?? details.diagnostic?.providerCode,
      providerStatus: provider?.status ?? provider?.type ?? details.diagnostic?.providerStatus,
      message: provider?.message ?? details.diagnostic?.message,
      providerRequestId: sdk?.requestID ?? requestId(sdk?.headers) ?? this.base.providerRequestId
        ?? details.diagnostic?.providerRequestId,
      ...(provider ? {} : { localType: localType(details, error) }),
    }, secrets);
    return { ...details, ...(diagnostic ? { diagnostic } : {}) };
  }
}
