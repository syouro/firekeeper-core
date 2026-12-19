import type { FailureReason } from "./types.js";

// 抛错点打上分类，最外层的 catch 据此填结局的 reason；没打标签的一律 internal。
export class TurnError extends Error {
  constructor(readonly reason: Exclude<FailureReason, "cancelled" | "internal">, message: string, readonly by?: { id: string; mechanism: string }) {
    super(message);
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 中止常常表现为下游随便什么错：signal 触发了就记取消，优先于其他分类。
export function failureOf(error: unknown, signal?: AbortSignal): { kind: "failed"; reason: FailureReason; error: string; by?: { id: string; mechanism: string } } {
  const text = errorText(error);
  if (signal?.aborted) return { kind: "failed", reason: "cancelled", error: text };
  if (error instanceof TurnError) return { kind: "failed", reason: error.reason, error: text, ...(error.by ? { by: error.by } : {}) };
  return { kind: "failed", reason: "internal", error: text };
}
