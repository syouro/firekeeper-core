import { conversationInfo, newConversationId, type ForkDeps } from "./conversations.js";
import type { ConversationHistoryEditor, TimelineEntry } from "./types.js";

// 分支只复制所选历史的原行。一次键属于父会话，新的 ID 供图片和切点重映。
function forkPrefix(
  deps: ForkDeps, from: string, id: string, through: number, ids: readonly number[],
): ReturnType<ConversationHistoryEditor["fork"]> {
  const { store, clock, summaryLifecycles } = deps;
  const selected = new Set(ids);
  const rows = deps.timeline.forkRows(from, undefined, selected, through);
  if (!rows.some(row => row.id === through)) throw new Error("The fork anchor is outside the selected history");
  const target = newConversationId(store, id);
  const now = clock.now();
  const conversation = { id: target, createdAt: now, updatedAt: now, forkFrom: from, forkAt: through };
  store.createConversation(conversation);
  const newIds = store.insertMessages(target, rows.map(({ kind, payload, origin, createdAt }) =>
    ({ kind, payload, origin, createdAt })), now);
  const sourceToTarget = new Map(rows.map((row, index) => [row.id, newIds[index]]));
  const summary = store.loadSummary(from);
  // 已覆盖的后续消息可能已真删，切点越过锚点时仍须重建新分支摘要。
  const rebuild = summary !== undefined && summary.upto > through + 1;
  if (summary && !rebuild) {
    const firstVisible = rows.findIndex(row => row.id >= summary.upto);
    const upto = firstVisible < 0 ? newIds[newIds.length - 1] + 1 : newIds[firstVisible];
    const copy = { ...summary, upto };
    store.saveSummary(target, copy);
    for (const lifecycle of summaryLifecycles) {
      const result: unknown = lifecycle.fork?.({ from, to: target, source: structuredClone(summary), target: copy });
      if (result !== undefined) throw new Error("summaryLifecycle.fork must return void synchronously");
    }
  }
  return { conversation: conversationInfo(conversation), sourceToTarget, rebuild };
}

// IDs are local to one assistant tool batch. Never match a later round's receipt.
function checkToolRounds(entries: readonly TimelineEntry[]): void {
  const pending = new Set<string>();
  let event: string | undefined;
  for (const { id, message, origin } of entries) {
    if (message.role === "tool") {
      if (!message.toolCallId || !pending.delete(message.toolCallId)
        || (event !== undefined && origin?.event !== undefined && origin.event !== event)) {
        throw new Error(`Orphan tool result at row ${id}. Delete the entire tool round together`);
      }
      continue;
    }
    if (pending.size) break;
    if (message.role === "assistant" && message.toolCalls?.length) {
      event = origin?.event;
      for (const call of message.toolCalls) {
        if (pending.has(call.id)) throw new Error(`Duplicate tool call in tool round at row ${id}`);
        pending.add(call.id);
      }
    }
  }
  if (pending.size) throw new Error("Split tool round. Delete the assistant calls and all their results together");
}

export function historyEditor(deps: ForkDeps, conversation: string, changed: () => void) {
  const { store, summaryLifecycles, timeline } = deps;
  let deleted = false;
  let links: Map<number, number[]> | undefined;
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
      changed();
    },
    deleteMessages(ids) {
      if (ids && !ids.length) return;
      if (ids) {
        if (!links) {
          links = new Map();
          for (const { item, anchorId } of timeline.resolveAnchors(timeline.reader().list(conversation))) {
            if (anchorId === undefined) continue;
            const group = links.get(anchorId) ?? [];
            group.push(item.id);
            links.set(anchorId, group);
          }
        }
        const expanded = new Set(ids);
        for (const id of ids) for (const linked of links.get(id) ?? []) expanded.add(linked);
        store.deleteMessages(conversation, [...expanded]);
      } else store.deleteMessages(conversation);
      deleted = true;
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
      if (deleted && store.hasConversation(conversation)) checkToolRounds(timeline.reader().list(conversation));
    },
  };
}
