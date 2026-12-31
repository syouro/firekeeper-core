import { conversationInfo, newConversationId, type ForkDeps } from "./conversations.js";
import { invalidateEditedRetry } from "./accepted-input.js";
import { hasInheritedRecap } from "./summary.js";
import type { ConversationHistoryEditor, TimelineEntry } from "./types.js";

// 分支只复制所选历史的原行。一次键属于父会话，新的 ID 供图片和切点重映。
function forkPrefix(
  deps: ForkDeps, from: string, id: string, through: number, ids: readonly number[],
): ReturnType<ConversationHistoryEditor["fork"]> {
  const { store, clock, summaryLifecycles } = deps;
  const summary = store.loadSummary(from);
  const { rows, hasUncopiedSummarized } = deps.timeline.forkRows(from, summary?.upto, { ids: new Set(ids), through });
  if (!rows.some(row => row.id === through)) throw new Error("The fork anchor is outside the selected history");
  const target = newConversationId(store, id);
  const now = clock.now();
  const conversation = { id: target, createdAt: now, updatedAt: now, forkFrom: from, forkAt: through };
  store.createConversation(conversation);
  const newIds = store.insertMessages(target, rows.map(({ kind, payload, origin, createdAt }) =>
    ({ kind, payload, origin, createdAt })), now);
  const sourceToTarget = new Map(rows.map((row, index) => [row.id, newIds[index]]));
  // 已覆盖的后续消息可能已真删，切点越过锚点时仍须重建新分支摘要。
  const rebuild = summary !== undefined && (summary.upto > through + 1 || hasUncopiedSummarized);
  if (summary && !rebuild) {
    const firstVisible = rows.findIndex(row => row.id >= summary.upto);
    const upto = firstVisible < 0 ? newIds[newIds.length - 1] + 1 : newIds[firstVisible];
    const copy = { ...summary, upto };
    if (hasInheritedRecap(summary)) copy.inherited = true;
    store.saveSummary(target, copy);
    for (const lifecycle of summaryLifecycles) {
      const result: unknown = lifecycle.fork?.({ from, to: target, source: structuredClone(summary), target: copy });
      if (result !== undefined) throw new Error("summaryLifecycle.fork must return void synchronously");
    }
  }
  return { conversation: conversationInfo(conversation), sourceToTarget, rebuild };
}

// IDs are local to one assistant tool batch. Never match a later round's receipt.
function brokenToolRows(entries: readonly TimelineEntry[]): Set<number> {
  const broken = new Set<number>();
  const pending = new Set<string>();
  let assistant: TimelineEntry | undefined;
  for (const item of entries) {
    const { id, message, origin } = item;
    if (message.role === "tool") {
      const event = assistant?.origin?.event;
      if (!message.toolCallId || (event !== undefined && origin?.event !== undefined && origin.event !== event)
        || !pending.delete(message.toolCallId)) broken.add(id);
      continue;
    }
    if (assistant && pending.size) broken.add(assistant.id);
    pending.clear();
    assistant = undefined;
    if (message.role === "assistant" && message.toolCalls?.length) {
      assistant = item;
      for (const call of message.toolCalls) {
        if (pending.has(call.id)) broken.add(id);
        pending.add(call.id);
      }
    }
  }
  if (assistant && pending.size) broken.add(assistant.id);
  return broken;
}

export function historyEditor(deps: ForkDeps, conversation: string, changed: () => void) {
  const { store, summaryLifecycles, timeline } = deps;
  let previousBreaks: Set<number> | undefined;
  const links = new Map<number, number[]>();
  const editor: ConversationHistoryEditor = {
    replaceText(id, content) {
      const [row] = store.messagesByIds(conversation, [id]);
      if (!row) throw new Error("Message to edit not found");
      const body: unknown = JSON.parse(row.payload);
      if (typeof body !== "object" || body === null || !("content" in body) || typeof body.content !== "string"
        || !("role" in body) || (body.role !== "user" && body.role !== "assistant")
        || ("toolCalls" in body && (!Array.isArray(body.toolCalls) || body.toolCalls.length > 0))) {
        throw new Error("The selected message is not plain text");
      }
      const updated = { ...body, content };
      if (body.role === "assistant" && content !== body.content && "modelSignatures" in updated) {
        delete updated.modelSignatures;
      }
      store.updateMessagePayload(conversation, id, JSON.stringify(updated));
      store.expireRetryForMessage(conversation, id);
      invalidateEditedRetry(store, conversation, [id]);
      changed();
    },
    deleteMessages(ids) {
      if (ids && !ids.length) return;
      if (!previousBreaks) {
        const entries = timeline.reader().list(conversation);
        previousBreaks = brokenToolRows(entries);
        if (ids) {
          for (const { item, anchorId } of timeline.resolveAnchors(entries, "delete")) {
            if (anchorId === undefined) continue;
            const group = links.get(anchorId) ?? [];
            group.push(item.id);
            links.set(anchorId, group);
          }
        }
      }
      if (ids) {
        const expanded = new Set(ids);
        for (const id of ids) for (const linked of links.get(id) ?? []) expanded.add(linked);
        invalidateEditedRetry(store, conversation, expanded);
        store.deleteMessages(conversation, [...expanded]);
      } else {
        invalidateEditedRetry(store, conversation);
        store.deleteMessages(conversation);
      }
      changed();
    },
    invalidateSummary(revisions) {
      store.deleteSummary(conversation, revisions);
      for (const lifecycle of summaryLifecycles) {
        const result: unknown = lifecycle.invalidate?.(conversation, revisions);
        if (result !== undefined) throw new Error("summaryLifecycle.invalidate must return void synchronously");
      }
      changed();
    },
    remove() {
      store.deleteConversation(conversation);
      changed();
    },
    fork(id, through, ids) { return forkPrefix(deps, conversation, id, through, ids); },
  };
  return {
    editor,
    validate() {
      if (!previousBreaks || !store.hasConversation(conversation)) return;
      const broken = brokenToolRows(timeline.reader().list(conversation));
      for (const id of previousBreaks) broken.delete(id);
      if (broken.size) {
        throw new Error(`Split tool round at row(s) ${[...broken].join(", ")}. Delete the assistant calls and all results together`);
      }
    },
  };
}
