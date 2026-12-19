import OpenAI from "openai";
import { ModelRequestError } from "../model-error.js";
import type { ModelErrorDetails, ModelErrorKind } from "../types.js";

const network = new Set(["EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET"]);
const timeout = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const invalid = new Set(["ENOTFOUND", "ERR_INVALID_URL", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"]);

function causeCodes(error: unknown): string[] {
  const seen = new Set<unknown>();
  const codes: string[] = [];
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    if ("code" in error && typeof error.code === "string") codes.push(error.code);
    error = "cause" in error ? error.cause : undefined;
  }
  return codes;
}

function retryAfter(headers: Headers | undefined): number | undefined | "too-long" {
  const text = headers?.get("retry-after")?.trim();
  if (!text) return undefined;
  let ms: number;
  if (/^\d+(?:\.\d+)?$/.test(text)) ms = Math.ceil(Number(text) * 1000);
  else {
    // Date.parse 会把 "-1" 之类数字误认成日期。
    if (!/^[A-Za-z]{3}, /.test(text)) return undefined;
    const date = Date.parse(text);
    if (!Number.isFinite(date)) return undefined;
    ms = Math.max(0, date - Date.now());
  }
  return Number.isSafeInteger(ms) ? ms : "too-long";
}

export function openAIError(error: unknown): ModelRequestError {
  if (error instanceof ModelRequestError) return error;
  let kind: ModelErrorKind = "unknown";
  const codes = causeCodes(error);
  let code: string | undefined = codes[0];
  const status = error instanceof OpenAI.APIError ? error.status : undefined;
  const quota = codes.includes("insufficient_quota") || (error instanceof OpenAI.APIError && error.type === "insufficient_quota");
  if (status === 402 || quota) kind = "quota";
  else if (codes.some(value => invalid.has(value))) { kind = "request"; code = codes.find(value => invalid.has(value)); }
  else if (error instanceof OpenAI.APIConnectionTimeoutError || codes.some(value => timeout.has(value))) kind = "timeout";
  else if (codes.some(value => network.has(value))) kind = "network";
  else if (status !== undefined) {
    if ([401, 403].includes(status)) kind = "auth";
    else if ([400, 404, 422].includes(status)) kind = "request";
    else if (status === 408) kind = "timeout";
    else if (status === 429) kind = "rate-limit";
    else if ([500, 502, 503, 504].includes(status)) kind = "server";
  }
  const retryAfterMs = retryAfter(error instanceof OpenAI.APIError ? error.headers : undefined);
  const details: ModelErrorDetails = {
    kind: retryAfterMs === "too-long" ? "unknown" : kind,
    ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}),
    ...(typeof retryAfterMs === "number" ? { retryAfterMs } : {}),
  };
  return new ModelRequestError(error instanceof Error ? error.message : String(error), details, { cause: error });
}
