import { createHash } from "node:crypto";
import { hasSingleLocalAgent } from "./adapters/sqlite-agents.js";
import { TurnError } from "./failure.js";
import { checkUserParts } from "./images.js";
import type { AcceptedInputRef, AcceptedInputRow, Agent, AgentStore, ImageLimits, ImagePolicy, TimelineEntry, TurnEvent } from "./types.js";
import type { Timeline } from "./timeline.js";

// 引用由调用方从核或已保存的证据取得；这里只比对现读身份，不替代来源可信性或访问权限判断。
/** Check a timeline entry against a trusted accepted-input reference and conversation. */
export function matchesAcceptedInput(
  entry: TimelineEntry | undefined,
  reference: Readonly<AcceptedInputRef>,
  conversation: string,
): entry is TimelineEntry {
  return reference.conversation === conversation && !!entry
    && entry.conversation === reference.conversation && entry.id === reference.messageId
    && entry.createdAt === reference.acceptedAt && entry.kind === "user" && entry.message.role === "user"
    && entry.origin?.by === "user" && entry.origin.event === reference.id;
}

/** Compute a retry digest with agent.images.settings() for the current limits. Limits do not enter the digest. */
export function inputDigest(input: TurnEvent["input"], limits?: ImagePolicy): string {
  const parts = input.attachments === undefined ? [] : checkUserParts(input.attachments, "Attachments", undefined, limits);
  const canonical = ["firekeeper.input.v1", input.text, parts.map(part => part.type === "text"
    ? ["text", part.text, part.note ?? null] : ["image", part.mediaType, part.data])];
  return `sha256-v1:${createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex")}`;
}

export function inputRef(row: AcceptedInputRow): AcceptedInputRef {
  return { id: row.id, conversation: row.conversation, messageId: row.messageId, acceptedAt: row.acceptedAt };
}

// Only the latest accepted input can be retried. Keep one marker per conversation.
const marker = (conversation: string) => ({ owner: "kernel", key: "preToolRetry", conversation });

export function markRetryReady(store: AgentStore, row: AcceptedInputRow, instance: string, now: number): void {
  store.writeKv("session", marker(row.conversation), JSON.stringify({
    version: 1, acceptedId: row.id, messageId: row.messageId, lastEventId: row.lastEventId, instance,
  }), now);
}

export function clearRetryMarker(store: AgentStore, conversation: string): void {
  store.deleteKv("session", marker(conversation));
}

function readMarker(store: AgentStore, conversation: string): Record<string, unknown> | undefined {
  const raw = store.readKv("session", marker(conversation));
  if (!raw) return;
  let saved: unknown;
  try { saved = JSON.parse(raw); } catch { return; }
  if (saved && typeof saved === "object") return saved as Record<string, unknown>;
}

// Editing the accepted row or its appended context invalidates the assembled snapshot.
export function invalidateEditedRetry(store: AgentStore, conversation: string, ids?: Iterable<number>): void {
  const messageId = readMarker(store, conversation)?.messageId;
  if (typeof messageId !== "number" || (ids && !Array.from(ids).some(id => id >= messageId))) return;
  clearRetryMarker(store, conversation);
}

function interruptedBeforeTools(store: AgentStore, row: AcceptedInputRow, instance: string): boolean {
  if (!hasSingleLocalAgent(store)) return false;
  const value = readMarker(store, row.conversation);
  return value?.version === 1 && value.acceptedId === row.id && value.messageId === row.messageId
    && value.lastEventId === row.lastEventId && typeof value.instance === "string" && value.instance !== instance
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.instance);
}

function retryStatus(
  store: AgentStore, row: AcceptedInputRow, source: string, turnKind: string, timeline: Timeline,
  policy: ImageLimits, instance: string,
): ReturnType<Agent["inputRetryStatus"]> {
  if (row.source !== source || row.turnKind !== turnKind) return "retry_source_mismatch";
  if (row.toolPipelineStarted) return "retry_tool_started";
  if (row.state === "active") {
    if (!interruptedBeforeTools(store, row, instance)) return "retry_state_changed";
  } else if (row.state !== "failed" || row.failureReason !== "model") return "retry_state_changed";
  const summary = store.loadSummary(row.conversation);
  if (summary && row.messageId < summary.upto) return "retry_summarized";
  const lastUser = timeline.latestUser(row.conversation);
  const tail = timeline.entriesAfter(row.conversation, row.messageId);
  if (lastUser?.id !== row.messageId || lastUser.kind !== "user" || lastUser.origin?.event !== row.id
    || tail.some(item => !timeline.appendReading(item.kind) || item.origin?.event !== row.id
      || item.origin.by !== "user" || item.origin.source !== row.source)) return "retry_not_latest";
  // 接纳后上限可能已收紧。已接纳图片可带内核写入的 no-vision，只复核大小和数量。
  if (Array.isArray(lastUser.message.content)) {
    let count = 0;
    let used = 0;
    for (const part of lastUser.message.content) {
      if (part.type !== "image") continue;
      const size = part.data?.length ?? 0;
      used += size;
      if (++count > policy.maxUserImages || size > policy.maxImageBase64 || used > policy.maxTurnBase64) {
        return "retry_state_changed";
      }
    }
  }
  return "ready";
}

export function readRetryStatus(
  store: AgentStore, timeline: Timeline, conversation: string, id: string, attemptId: string, source: string,
  turnKind: string, policy: ImageLimits, instance: string,
): ReturnType<Agent["inputRetryStatus"]> {
  const row = store.acceptedInput(conversation, id);
  if (!row) return "retry_not_accepted";
  if (row.lastEventId !== attemptId) return "retry_state_changed";
  return retryStatus(store, row, source, turnKind, timeline, policy, instance);
}

export function retryInput(
  store: AgentStore, event: TurnEvent, retryOf: string, digest: string, timeline: Timeline,
  policy: ImageLimits, instance: string,
): AcceptedInputRow {
  const invalid = (message: string): never => { throw new TurnError("invalid", message); };
  if (typeof retryOf !== "string" || !retryOf.trim() || event.by !== "user" || event.reply.to !== "inline") invalid("retryOf requires a user input with an inline reply");
  const row = store.acceptedInput(event.conversation, retryOf);
  if (!row) return invalid("The input to retry does not exist in this conversation");
  if (!/^sha256-v1:[0-9a-f]{64}$/.test(row.inputDigest)) throw new Error("The accepted input digest is corrupt or has an unknown version");
  if (event.id === row.id || event.id === row.lastEventId) invalid("Retry requires a new event.id");
  const status = retryStatus(store, row, event.source, event.turnKind, timeline, policy, instance);
  if (row.inputDigest !== digest || status === "retry_source_mismatch") invalid("Retry input, source or turn kind differs from the original");
  if (status === "retry_not_latest") invalid("Only the latest accepted input at the end of the timeline can be retried");
  if (status === "retry_summarized") invalid("Cannot retry an input already included in the summary");
  if (status !== "ready") invalid("This input is not eligible for a safe retry");
  return row;
}
