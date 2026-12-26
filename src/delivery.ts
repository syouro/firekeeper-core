import { report, type HookSet } from "./hooks.js";
import type { AgentPlugs, AgentStore, Clock, DeliverGuard, Delivered, DeliveredMessage, Message, MessageOrigin, Reply } from "./types.js";
import type { ModelSignatures } from "./types.js";
import type { Timeline } from "./timeline.js";

// since-wake 的快照只在 dispatch 那一刻取：排在前面的 inline 回合正是「用户回来了」。
export type GuardCheck = undefined | { since: "wake"; scope: "store" | "conversation"; latest: number }
  | { since: "time"; at: number };

export interface DeliveryDeps {
  store: AgentStore;
  timeline: Timeline;
  clock: Clock;
}

function checkGuard(guard: unknown): DeliverGuard | undefined {
  if (guard === undefined || guard === "none" || guard === "since-wake") return guard;
  if (typeof guard === "object" && guard !== null && ("since" in guard || "scope" in guard)) {
    if ("since" in guard && guard.since === "wake" && "scope" in guard && guard.scope === "conversation"
      && Object.hasOwn(guard, "scope") && Object.hasOwn(guard, "since") && Reflect.ownKeys(guard).length === 2) {
      return { since: "wake", scope: "conversation" };
    }
    throw new Error('Wake guard must contain exactly { since: "wake", scope: "conversation" }');
  }
  if (typeof guard === "object" && guard !== null && "userSpokeSince" in guard
    && typeof guard.userSpokeSince === "number" && Number.isFinite(guard.userSpokeSince)) return { userSpokeSince: guard.userSpokeSince };
  throw new Error("Invalid guard. Use none, since-wake, a conversation wake guard or a finite userSpokeSince value");
}

function checkOnceKey(onceKey: unknown): void {
  if (onceKey !== undefined && (typeof onceKey !== "string" || !onceKey.trim())) throw new Error("onceKey must not be empty");
}

// 信封来自外层，按 unknown 收窄，不信类型；deliver / record 的种类在回合入口另查。
export function checkReply(reply: unknown): Reply {
  if (typeof reply !== "object" || reply === null || !("to" in reply)) throw new Error("reply.to must be inline, caller, deliver or record");
  const to = reply.to;
  if (to === "inline" || to === "caller") return { to };
  if (to !== "deliver" && to !== "record") throw new Error("reply.to must be inline, caller, deliver or record");
  const guard = checkGuard("guard" in reply ? reply.guard : undefined);
  const onceKey = "onceKey" in reply ? reply.onceKey : undefined;
  checkOnceKey(onceKey);
  const extra = { ...(guard !== undefined ? { guard } : {}), ...(typeof onceKey === "string" ? { onceKey } : {}) };
  if (to === "deliver") return { to, ...extra };
  const kind = "kind" in reply ? reply.kind : undefined;
  if (typeof kind !== "string" || !kind) throw new Error("reply.kind must not be empty");
  return { to, kind, ...extra };
}

// dispatch 时同步调；信封不合法时不取，交给回合入口报错。
export function snapshotGuard(deps: DeliveryDeps, conversation: string, guard: unknown): GuardCheck {
  let checked: DeliverGuard | undefined;
  try { checked = checkGuard(guard); } catch { return undefined; }
  if (typeof checked === "object" && "userSpokeSince" in checked) return { since: "time", at: checked.userSpokeSince };
  if (checked === "since-wake" || typeof checked === "object") {
    const scope = checked === "since-wake" ? "store" : checked.scope;
    return { since: "wake", scope, latest: latestUserId(deps, conversation, scope) };
  }
  return undefined;
}

function latestUserId(deps: DeliveryDeps, conversation: string, scope: "store" | "conversation"): number {
  const kinds = deps.timeline.userKinds();
  return deps.store.latestMessage(scope === "store" ? { kinds } : { conversation, kinds })?.id ?? 0;
}

function stale(deps: DeliveryDeps, conversation: string, check: GuardCheck): boolean {
  if (!check) return false;
  // 按 id 比：同一毫秒的两行时间相同，id 不会。
  if (check.since === "wake") return latestUserId(deps, conversation, check.scope) > check.latest;
  const latest = deps.store.latestMessage({ conversation, kinds: deps.timeline.userKinds() });
  return latest !== undefined && latest.createdAt > check.at;
}

export interface Landing {
  conversation: string;
  kind: string;
  content: string;
  reasoning?: string;
  modelSignatures?: ModelSignatures;
  origin: MessageOrigin;
  onceKey?: string;
  check: GuardCheck;
}

// 查重、guard、写一行在同一个事务里：判完到写之间不会插进别的行。
export function land(deps: DeliveryDeps, item: Landing): { delivered: Delivered; message?: Omit<DeliveredMessage, "event"> } {
  return deps.store.sql.transaction(() => {
    if (item.onceKey !== undefined && deps.store.messageByOnceKey(item.onceKey)) return { delivered: { dropped: "duplicate" as const } };
    if (stale(deps, item.conversation, item.check)) return { delivered: { dropped: "stale" as const } };
    const payload: Message = { role: "assistant", content: item.content,
      ...(item.reasoning ? { reasoningContent: item.reasoning } : {}),
      ...(item.modelSignatures ? { modelSignatures: item.modelSignatures } : {}) };
    const at = deps.clock.now();
    const [messageId] = deps.store.insertMessages(item.conversation, [{
      kind: item.kind, payload: JSON.stringify(payload), origin: item.origin, ...(item.onceKey !== undefined ? { onceKey: item.onceKey } : {}),
    }], at);
    return {
      delivered: { messageId: messageId as number },
      message: {
        conversation: item.conversation, messageId: messageId as number, kind: item.kind, content: item.content,
        ...(item.reasoning ? { reasoning: item.reasoning } : {}), ...(item.onceKey !== undefined ? { onceKey: item.onceKey } : {}), createdAt: at,
      },
    };
  });
}

// 时间线已经是真相来源：出口出错只报告，不改结局。
export async function notify(plugs: Pick<AgentPlugs, "onDelivered" | "onHookError">, message: DeliveredMessage,
  observers: HookSet["onDelivered"]): Promise<void> {
  if (plugs.onDelivered) {
    try { await plugs.onDelivered(observers.length ? structuredClone(message) : message); }
    catch (error) { report(plugs.onHookError, { hook: "onDelivered", at: "delivery", error }); }
  }
  for (const { hook } of observers) {
    try { await hook.run(Object.freeze(structuredClone(message))); }
    catch (error) { report(plugs.onHookError, { hook: hook.id, at: hook.at, error }); }
  }
}

export function checkPost(item: unknown): asserts item is { id: string; by: MessageOrigin["by"]; source: string; conversation: string; content: string; reasoning?: string; guard?: DeliverGuard; onceKey?: string } {
  if (typeof item !== "object" || item === null) throw new Error("Invalid delivery payload");
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id) throw new Error("id must not be empty");
  if (record.by !== "user" && record.by !== "self" && record.by !== "system") throw new Error("by must be user, self or system");
  if (typeof record.source !== "string" || !record.source.trim()) throw new Error("source must not be empty");
  if (typeof record.conversation !== "string" || !record.conversation) throw new Error("conversation must not be empty");
  if (typeof record.content !== "string" || !record.content.trim()) throw new Error("content must not be empty");
  if (record.reasoning !== undefined && typeof record.reasoning !== "string") throw new Error("reasoning must be a string");
  checkGuard(record.guard);
  checkOnceKey(record.onceKey);
}
