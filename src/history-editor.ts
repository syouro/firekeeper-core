import { conversationInfo, newConversationId, type ForkDeps } from "./conversations.js";
import type { ConversationHistoryEditor } from "./types.js";

// 分支只复制所选历史的原行。一次键属于父会话，新的 ID 供图片和切点重映。
function forkPrefix(
  deps: ForkDeps, from: string, id: string, through: number, ids: readonly number[],
): ReturnType<ConversationHistoryEditor["fork"]> {
  const { store, clock, summaryLifecycles } = deps;
  const selected = new Set(ids);
  const rows = store.listMessages(from).filter(row => row.id <= through && selected.has(row.id));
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

export function historyEditor(deps: ForkDeps, conversation: string, changed: () => void): ConversationHistoryEditor {
  const { store, summaryLifecycles } = deps;
  return {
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
      store.deleteMessages(conversation, ids);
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
}
