import type { HookDeclaration, Mechanism, MechanismStorage, MechanismSwitch, MechanismStorageHandle, MessageKindDeclaration, MountContext, Mounted, PromptEntry, SlotDeclaration, TimerHandlerDeclaration, TimelineHandle, ToolDefinition } from "./types.js";
import { validToolName } from "./tool-name.js";
import type { LifecycleHookAt } from "./agent-lifecycle.js";

type LifecycleHooks = {
  [At in LifecycleHookAt]: { owner: string; run: NonNullable<Mounted<unknown>[At]> }[];
};

/** Declare a mechanism with typed exports. Register dependencies before consumers in the manifest. */
export function defineMechanism<E = undefined>(definition: {
  id: string;
  needs?: Mechanism<unknown>[];
  storage?: MechanismStorage;
  switch?: MechanismSwitch;
  title?: string;
  description?: string;
  mount(ctx: MountContext): Mounted<E>;
}): Mechanism<E> {
  return {
    id: definition.id, needs: definition.needs ?? [], storage: definition.storage ?? {},
    ...(definition.switch !== undefined ? { switch: definition.switch } : {}),
    ...(definition.title !== undefined ? { title: definition.title } : {}),
    ...(definition.description !== undefined ? { description: definition.description } : {}),
    mount: definition.mount,
  };
}

export interface Assembly {
  use<E>(mech: Mechanism<E>): E;
  lifecycle: LifecycleHooks;
  modelViews: { declaration: NonNullable<Mounted<unknown>["modelViews"]>[number]; owner: string }[];
  inputContext: { declaration: NonNullable<Mounted<unknown>["inputContext"]>[number]; owner: string }[];
  summaryLifecycles: NonNullable<Mounted<unknown>["summaryLifecycle"]>[];
  tools: { tool: ToolDefinition; owner: string }[];
  prompts: PromptEntry[];
  messageKinds: { kind: MessageKindDeclaration; owner: string }[];
  hooks: { hook: HookDeclaration; owner: string }[];
  slots: { slot: SlotDeclaration; owner: string }[];
  timerHandlers: { handler: TimerHandlerDeclaration; owner: string }[];
  // 文案 key → 登记它的机制；核的文案不在里面。
  promptOwners: Map<string, string>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 顺序以清单为准、不自动排序：依赖必须排在前面，这样装配顺序一眼可读，也不可能成环。
export function checkManifest(mechanisms: Mechanism<unknown>[]): void {
  const position = new Map<string, number>();
  mechanisms.forEach((mechanism, index) => {
    if (!mechanism.id.trim()) throw new Error(`清单第 ${index + 1} 个机制没有 id`);
    if (position.has(mechanism.id)) throw new Error(`机制 id 重复：${mechanism.id}`);
    for (const field of ["title", "description"] as const) {
      const value: unknown = mechanism[field];
      if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new Error(`机制 ${mechanism.id} 的 ${field} 必须是非空字符串`);
    }
    position.set(mechanism.id, index);
  });
  mechanisms.forEach((mechanism, index) => {
    for (const need of mechanism.needs) {
      const at = position.get(need.id);
      if (at === undefined) throw new Error(`机制 ${mechanism.id} 依赖的 ${need.id} 没有装配`);
      if (at > index) throw new Error(`机制 ${mechanism.id} 依赖的 ${need.id} 排在它后面，请在清单里把 ${need.id} 挪到前面`);
    }
  });
}

export function mountMechanisms(
  mechanisms: Mechanism<unknown>[],
  base: Pick<MountContext, "agentId" | "clock" | "time" | "prompts" | "summaries">,
  handlesFor: (mechanism: Mechanism<unknown>) => { storage: MechanismStorageHandle; timeline: TimelineHandle; slots: MountContext["slots"]; timers: MountContext["timers"] },
): Assembly {
  const exported = new Map<string, { mechanism: Mechanism<unknown>; value: unknown }>();
  const summaryLifecycles: Assembly["summaryLifecycles"] = [];
  const inputContext: Assembly["inputContext"] = [];
  const modelViews: Assembly["modelViews"] = [];
  const tools: Assembly["tools"] = [];
  const prompts: PromptEntry[] = [];
  const messageKinds: Assembly["messageKinds"] = [];
  const hooks: Assembly["hooks"] = [];
  const slots: Assembly["slots"] = [];
  const timerHandlers: Assembly["timerHandlers"] = [];
  const toolOwners = new Map<string, string>();
  const promptOwners = new Map<string, string>();
  const lifecycle: LifecycleHooks = { onClose: [], beforeConversationRemove: [], afterConversationRemove: [] };
  for (const mechanism of mechanisms) {
    const allowed = new Set(mechanism.needs.map(need => need.id));
    const ctx: MountContext = {
      ...base,
      ...handlesFor(mechanism),
      use<E>(target: Mechanism<E>): E {
        if (!allowed.has(target.id)) throw new Error(`没有在 needs 里声明 ${target.id}`);
        return exported.get(target.id)?.value as E;
      },
    };
    let mounted: Mounted<unknown>;
    try { mounted = mechanism.mount(ctx); }
    catch (error) { throw new Error(`机制 ${mechanism.id} 装配失败：${message(error)}`); }
    exported.set(mechanism.id, { mechanism, value: mounted.exports });
    const { onClose, beforeConversationRemove, afterConversationRemove } = mounted;
    if (onClose) lifecycle.onClose.unshift({ owner: mechanism.id, run: () => onClose.call(mounted) });
    if (beforeConversationRemove) {
      lifecycle.beforeConversationRemove.unshift({
        owner: mechanism.id, run: id => beforeConversationRemove.call(mounted, id),
      });
    }
    if (afterConversationRemove) {
      lifecycle.afterConversationRemove.unshift({
        owner: mechanism.id, run: id => afterConversationRemove.call(mounted, id),
      });
    }
    for (const declaration of mounted.modelViews ?? []) modelViews.push({ declaration, owner: mechanism.id });
    for (const declaration of mounted.inputContext ?? []) inputContext.push({ declaration, owner: mechanism.id });
    if (mounted.summaryLifecycle) {
      if (mounted.summaryLifecycle.fork !== undefined && typeof mounted.summaryLifecycle.fork !== "function") throw new Error("summaryLifecycle.fork 必须是函数");
      if (mounted.summaryLifecycle.invalidate !== undefined
        && typeof mounted.summaryLifecycle.invalidate !== "function") {
        throw new Error("summaryLifecycle.invalidate 必须是函数");
      }
      summaryLifecycles.push(mounted.summaryLifecycle);
    }

    for (const tool of mounted.tools ?? []) {
      if (!validToolName(tool.name)) throw new Error(`机制 ${mechanism.id} 的工具名不合法：${String(tool.name)}（须匹配 ^[a-zA-Z0-9_-]+$）`);
      const other = toolOwners.get(tool.name);
      if (other) throw new Error(`工具名重复：${tool.name}（机制 ${other} 与 ${mechanism.id}）`);
      toolOwners.set(tool.name, mechanism.id);
      tools.push({ tool, owner: mechanism.id });
    }
    for (const entry of mounted.prompts ?? []) {
      if (!entry.key.startsWith(`${mechanism.id}.`)) throw new Error(`机制 ${mechanism.id} 的文案 key 必须以 ${mechanism.id}. 开头：${entry.key}`);
      prompts.push(entry);
      promptOwners.set(entry.key, mechanism.id);
    }
    for (const kind of mounted.messageKinds ?? []) messageKinds.push({ kind, owner: mechanism.id });
    for (const hook of mounted.hooks ?? []) hooks.push({ hook, owner: mechanism.id });
    for (const slot of mounted.slots ?? []) slots.push({ slot, owner: mechanism.id });
    for (const handler of mounted.timerHandlers ?? []) timerHandlers.push({ handler, owner: mechanism.id });
  }
  return {
    use<E>(mech: Mechanism<E>): E {
      const entry = exported.get(mech.id);
      if (!entry) throw new Error(`机制 ${mech.id} 未装配`);
      if (entry.mechanism !== mech) throw new Error(`机制 ${mech.id} 与装配时的对象不一致`);
      if (entry.value === undefined) throw new Error(`机制 ${mech.id} 没有 exports`);
      return entry.value as E;
    },
    tools, prompts, messageKinds, hooks, slots, timerHandlers, promptOwners, summaryLifecycles,
    inputContext, modelViews, lifecycle,
  };
}
