import { createHash } from "node:crypto";
import { TurnError } from "./failure.js";
import { checkUserParts } from "./images.js";
import type { AcceptedInputRef, AcceptedInputRow, Agent, AgentStore, TimelineEntry, TurnEvent } from "./types.js";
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

/** Compute the versioned digest used to check an accepted input on retry. */
export function inputDigest(input: TurnEvent["input"]): string {
  const parts = input.attachments === undefined ? [] : checkUserParts(input.attachments, "附件");
  const canonical = ["firekeeper.input.v1", input.text, parts.map(part => part.type === "text"
    ? ["text", part.text, part.note ?? null] : ["image", part.mediaType, part.data])];
  return `sha256-v1:${createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex")}`;
}

export function inputRef(row: AcceptedInputRow): AcceptedInputRef {
  return { id: row.id, conversation: row.conversation, messageId: row.messageId, acceptedAt: row.acceptedAt };
}

function retryStatus(
  store: AgentStore, row: AcceptedInputRow, source: string, turnKind: string, timeline: Timeline,
): ReturnType<Agent["inputRetryStatus"]> {
  if (row.source !== source || row.turnKind !== turnKind) return "retry_source_mismatch";
  if (row.toolPipelineStarted) return "retry_tool_started";
  if (row.state !== "failed" || row.failureReason !== "model") return "retry_state_changed";
  const summary = store.loadSummary(row.conversation);
  if (summary && row.messageId < summary.upto) return "retry_summarized";
  const lastUser = timeline.latestUser(row.conversation);
  const tail = timeline.entriesAfter(row.conversation, row.messageId);
  if (lastUser?.id !== row.messageId || lastUser.kind !== "user" || lastUser.origin?.event !== row.id
    || tail.some(item => !timeline.appendReading(item.kind) || item.origin?.event !== row.id
      || item.origin.by !== "user" || item.origin.source !== row.source)) return "retry_not_latest";
  return "ready";
}

export function readRetryStatus(
  store: AgentStore, timeline: Timeline, conversation: string, id: string, attemptId: string, source: string,
  turnKind: string,
): ReturnType<Agent["inputRetryStatus"]> {
  const row = store.acceptedInput(conversation, id);
  if (!row) return "retry_not_accepted";
  if (row.lastEventId !== attemptId) return "retry_state_changed";
  return retryStatus(store, row, source, turnKind, timeline);
}

export function retryInput(
  store: AgentStore, event: TurnEvent, retryOf: string, digest: string, timeline: Timeline,
): AcceptedInputRow {
  const invalid = (message: string): never => { throw new TurnError("invalid", message); };
  if (typeof retryOf !== "string" || !retryOf.trim() || event.by !== "user" || event.reply.to !== "inline") invalid("retryOf 只用于 user inline 输入");
  const row = store.acceptedInput(event.conversation, retryOf);
  if (!row) return invalid("重试输入不存在于当前会话");
  if (!/^sha256-v1:[0-9a-f]{64}$/.test(row.inputDigest)) throw new Error("已接纳输入摘要版本未知或损坏");
  if (event.id === row.id || event.id === row.lastEventId) invalid("重试必须使用新的 event.id");
  const status = retryStatus(store, row, event.source, event.turnKind, timeline);
  if (row.inputDigest !== digest || status === "retry_source_mismatch") invalid("重试输入、来源或回合种类与原输入不符");
  if (status === "retry_not_latest") invalid("只能重试时间线末尾的已接纳输入");
  if (status === "retry_summarized") invalid("输入已进入摘要，不能重试");
  if (status !== "ready") invalid("输入不具备安全重试条件");
  return row;
}
