import { report } from "./hooks.js";
import type { Assembly } from "./mechanism.js";
import type { Timeline } from "./timeline.js";
import type {
  AcceptedInputRef, AgentStore, Clock, HookErrorInfo, InputContextItem, MessageOrigin,
  PromptResolver, TimelineEntry, TurnEventView,
} from "./types.js";

export function checkInputContext(items: Assembly["inputContext"], turnKinds: ReadonlySet<string>): void {
  const seen = new Set<string>();
  for (const { declaration, owner } of items) {
    const where = `Mechanism ${owner} inputContext ${declaration.id}`;
    if (typeof declaration.id !== "string" || !declaration.id.startsWith(`${owner}.`)
      || declaration.id.length === owner.length + 1) throw new Error(`${where}: id must start with the owner prefix`);
    if (seen.has(declaration.id)) throw new Error(`${where}: duplicate declaration`);
    seen.add(declaration.id);
    if (!Array.isArray(declaration.turnKinds) || !declaration.turnKinds.length
      || declaration.turnKinds.some(kind => !turnKinds.has(kind))) throw new Error(`${where}: turnKinds is empty or includes an unregistered kind`);
    if (typeof declaration.resolve !== "function") throw new Error(`${where}: resolve must be a function`);
    if (declaration.committed !== undefined && typeof declaration.committed !== "function") {
      throw new Error(`${where}: committed must be a function`);
    }
  }
}

interface InputContextRun {
  declarations: Assembly["inputContext"];
  enabled(owner: string): boolean;
  event: TurnEventView;
  acceptedInput: Readonly<AcceptedInputRef>;
  timeline: Timeline;
  store: AgentStore;
  prompts: PromptResolver;
  clock: Clock;
  from?: number;
  signal?: AbortSignal;
  onError?: (info: HookErrorInfo) => void;
}

function readItems(raw: unknown, owner: string, timeline: Timeline): InputContextItem[] {
  if (!Array.isArray(raw)) throw new Error("inputContext.resolve must return an array");
  return raw.map((value: unknown) => {
    if (!value || typeof value !== "object" || !("kind" in value) || typeof value.kind !== "string"
      || !("content" in value) || typeof value.content !== "string") {
      throw new Error("Each inputContext item must have a kind and string content");
    }
    if (timeline.appendReading(value.kind)?.owner !== owner) {
      throw new Error(`inputContext kind ${value.kind} must use appendToUser and belong to this owner`);
    }
    const item: InputContextItem = { kind: value.kind, content: value.content };
    if ("data" in value && value.data !== undefined) {
      const encoded = JSON.stringify(value.data);
      if (encoded === undefined) throw new Error("Cannot encode inputContext.data as JSON");
      item.data = JSON.parse(encoded) as unknown;
    }
    return item;
  });
}

function commitItems(run: InputContextRun, owner: string, items: InputContextItem[]): TimelineEntry[] {
  const { acceptedInput: accepted, timeline, store, event } = run;
  run.signal?.throwIfAborted();
  return store.sql.transaction(() => {
    if (timeline.latestUser(accepted.conversation)?.id !== accepted.messageId) {
      throw new Error(`inputContext ${owner} cannot append to the original input because the latest user message changed`);
    }
    const origin: MessageOrigin = { by: event.by, source: event.source, event: accepted.id };
    return items.map(item => {
      const result = timeline.handle(owner).append(accepted.conversation, { ...item, origin });
      if (!("id" in result)) throw new Error("Unexpected duplicate inputContext write");
      const entry = timeline.reader().get(accepted.conversation, result.id);
      if (!entry) throw new Error("Could not read back the inserted inputContext row");
      return entry;
    });
  });
}

export async function resolveInputContext(run: InputContextRun): Promise<void> {
  for (const { declaration, owner } of run.declarations) {
    if (!run.enabled(owner) || !declaration.turnKinds.includes(run.event.turnKind)) continue;
    run.signal?.throwIfAborted();
    const acceptedInput = Object.freeze({ ...run.acceptedInput });
    let items: InputContextItem[];
    try {
      const raw: unknown = await declaration.resolve({ event: run.event, acceptedInput,
        visible: structuredClone(run.timeline.visibleEntries(acceptedInput.conversation, run.from)),
        prompts: run.prompts, clock: run.clock, signal: run.signal });
      run.signal?.throwIfAborted();
      items = readItems(raw, owner, run.timeline);
      // 预渲染只检验组能否读取；真实id只在committed与历史投影中提供。
      run.timeline.validateAppended(items.map(item => ({ ...item, id: 0, conversation: acceptedInput.conversation,
        message: { role: "user", content: item.content }, createdAt: run.clock.now() })));
    } catch (error) {
      run.signal?.throwIfAborted();
      report(run.onError, { at: "inputContext", hook: declaration.id, error });
      continue;
    }
    if (!items.length) continue;
    // DB失败不能按插件解析失败跳过，否则模型会使用未提交的上下文。
    const inserted = commitItems(run, owner, items);
    try { await declaration.committed?.({ acceptedInput, inserted: structuredClone(inserted) }); }
    catch (error) {
      run.signal?.throwIfAborted();
      report(run.onError, { at: "inputContext", hook: declaration.id, error });
    }
    run.signal?.throwIfAborted();
  }
}
