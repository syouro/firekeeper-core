import { randomUUID } from "node:crypto";
import type { Slots } from "./slots.js";
import type { ConversationUsages } from "./conversation-usage.js";
import { turnRows, type Timeline } from "./timeline.js";
import type { AgentStore, Clock, ConversationInfo, ConversationRow, Message, MessageOrigin, SummaryLifecycle } from "./types.js";

export function conversationInfo(row: ConversationRow): ConversationInfo {
  return {
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.forkFrom !== undefined ? { fork: { from: row.forkFrom, ...(row.forkAt !== undefined ? { at: row.forkAt } : {}) } } : {}),
  };
}

export function newConversationId(store: AgentStore, id: unknown): string {
  if (id === undefined) return randomUUID();
  if (typeof id !== "string" || !id.trim()) throw new Error("Conversation id must not be empty");
  if (store.hasConversation(id)) throw new Error(`Conversation already exists: ${id}`);
  return id;
}

export interface ForkDeps {
  store: AgentStore;
  timeline: Timeline;
  slots: Slots;
  clock: Clock;
  usages: ConversationUsages;
  summaryLifecycles: SummaryLifecycle[];
}

// 回合中途分时还没落库的那部分：本轮的消息（第一条是用户输入原文）与本轮还没推进的增量。
export interface TurnInFlight {
  messages: Message[];
  origin: MessageOrigin;
  affixes: { prefix?: string; suffix?: string };
  seen: ReadonlyMap<string, string | undefined>;
}

// 一次性拷贝她此刻看到的视图：摘要、切点以后给模型看的行、槽状态。之后两边互不相干。
export function forkView(deps: ForkDeps, from: string, options: { id?: string } = {}, turn?: TurnInFlight): ConversationInfo {
  const { store, timeline, slots, clock, usages } = deps;
  if (typeof from !== "string" || !store.hasConversation(from)) throw new Error(`Conversation not found: ${String(from)}`);
  const id = newConversationId(store, options.id);
  const summary = store.loadSummary(from);
  const usage = usages.get(from);
  const rows = timeline.visibleRows(from, summary?.upto);
  const [last] = store.listMessages(from, { limit: 1 });
  const now = clock.now();
  const row: ConversationRow = { id, createdAt: now, updatedAt: now, forkFrom: from, ...(last ? { forkAt: last.id } : {}) };
  store.sql.transaction(() => {
    store.createConversation(row);
    // onceKey 全库唯一，照抄就和父会话撞；原时间保留，再入槽按它算间隔。
    if (rows.length) store.insertMessages(id, rows.map(item => ({ kind: item.kind, payload: item.payload, ...(item.origin ? { origin: item.origin } : {}), createdAt: item.createdAt })), now);
    if (turn?.messages.length) store.insertMessages(id, turnRows(turn.messages, turn.origin, turn.affixes), now);
    // 分支里所有的行都是窗口，摘要不覆盖其中任何一行。留痕是父会话的追查记录，不拷。
    if (summary) {
      const target = { upto: 0, content: summary.content, updatedAt: summary.updatedAt };
      store.saveSummary(id, target);
      for (const lifecycle of deps.summaryLifecycles) {
        const result: unknown = lifecycle.fork?.({ from, to: id, source: structuredClone(summary), target: structuredClone(target) });
        if (result !== undefined) throw new Error("summaryLifecycle.fork must return void synchronously");
      }
    }
  });
  slots.fork(from, id, turn?.seen);
  usages.set(id, usage);
  return conversationInfo(store.conversation(id) as ConversationRow);
}
