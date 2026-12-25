import { placeholdersOf } from "./prompts/resolver.js";
import { checkDefinitionFields, checkMountedFields } from "./assembly-fields.js";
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
  checkDefinitionFields(definition);
  return {
    id: definition.id, needs: definition.needs ?? [], storage: definition.storage ?? {},
    ...(definition.switch !== undefined ? { switch: definition.switch } : {}),
    ...(definition.title !== undefined ? { title: definition.title } : {}),
    ...(definition.description !== undefined ? { description: definition.description } : {}),
    mount: definition.mount,
  };
}

export interface RegisteredTool {
  tool: ToolDefinition;
  owner: string;
  descriptionKey: string;
  actionKeys: Record<string, string>;
}

function descriptionKey(
  source: { description?: string; descriptionKey?: string }, key: string, prompts: PromptEntry[],
): string {
  const { description, descriptionKey } = source;
  if ((description === undefined) === (descriptionKey === undefined)) {
    throw new Error(`${key} requires exactly one of description or descriptionKey`);
  }
  const value = description !== undefined ? description : descriptionKey;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} requires a nonempty description or descriptionKey`);
  if (description === undefined) return value;
  prompts.push({ key, default: value, title: key, purpose: "Tool description", level: "green", placeholders: placeholdersOf(value) });
  return key;
}

export interface Assembly {
  use<E>(mech: Mechanism<E>): E;
  lifecycle: LifecycleHooks;
  modelViews: { declaration: NonNullable<Mounted<unknown>["modelViews"]>[number]; owner: string }[];
  inputContext: { declaration: NonNullable<Mounted<unknown>["inputContext"]>[number]; owner: string }[];
  summaryLifecycles: NonNullable<Mounted<unknown>["summaryLifecycle"]>[];
  tools: RegisteredTool[];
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
    if (!mechanism.id.trim()) throw new Error(`Manifest mechanism at position ${index + 1} has no id`);
    if (position.has(mechanism.id)) throw new Error(`Duplicate mechanism id: ${mechanism.id}`);
    for (const field of ["title", "description"] as const) {
      const value: unknown = mechanism[field];
      if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new Error(`Mechanism ${mechanism.id} field ${field} must be a nonempty string`);
    }
    position.set(mechanism.id, index);
  });
  mechanisms.forEach((mechanism, index) => {
    for (const need of mechanism.needs) {
      const at = position.get(need.id);
      if (at === undefined) throw new Error(`Mechanism ${mechanism.id} requires missing dependency ${need.id}`);
      if (at > index) throw new Error(`Mechanism ${mechanism.id} precedes its dependency ${need.id}. Move ${need.id} earlier in the manifest`);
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
        if (!allowed.has(target.id)) throw new Error(`Undeclared dependency in needs: ${target.id}`);
        return exported.get(target.id)?.value as E;
      },
    };
    let mounted: Mounted<unknown>;
    try { mounted = mechanism.mount(ctx); }
    catch (error) { throw new Error(`Failed to mount mechanism ${mechanism.id}: ${message(error)}`); }
    checkMountedFields(mechanism.id, mounted);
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
      if (mounted.summaryLifecycle.fork !== undefined && typeof mounted.summaryLifecycle.fork !== "function") throw new Error("summaryLifecycle.fork must be a function");
      if (mounted.summaryLifecycle.invalidate !== undefined
        && typeof mounted.summaryLifecycle.invalidate !== "function") {
        throw new Error("summaryLifecycle.invalidate must be a function");
      }
      summaryLifecycles.push(mounted.summaryLifecycle);
    }

    const inline: PromptEntry[] = [];
    for (const tool of mounted.tools ?? []) {
      if (!validToolName(tool.name)) throw new Error(`Mechanism ${mechanism.id} has an invalid tool name: ${String(tool.name)} (expected ^[a-zA-Z0-9_-]+$)`);
      const other = toolOwners.get(tool.name);
      if (other) throw new Error(`Duplicate tool name: ${tool.name} (mechanisms ${other} and ${mechanism.id})`);
      toolOwners.set(tool.name, mechanism.id);
      const key = `${mechanism.id}.tool.${tool.name}`;
      const resolved = descriptionKey(tool, key, inline);
      const actionKeys = Object.fromEntries(Object.entries(tool.actions ?? {}).map(([name, action]) =>
        [name, descriptionKey(action, `${key}.action.${name}`, inline)]));
      tools.push({ tool, owner: mechanism.id, descriptionKey: resolved, actionKeys });
    }
    for (const entry of [...(mounted.prompts ?? []), ...inline]) {
      if (!entry.key.startsWith(`${mechanism.id}.`)) throw new Error(`Mechanism ${mechanism.id} requires prompt keys prefixed with ${mechanism.id}. (received ${entry.key})`);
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
      if (!entry) throw new Error(`Mechanism ${mech.id} is not mounted`);
      if (entry.mechanism !== mech) throw new Error(`Mechanism ${mech.id} does not match the mounted object`);
      if (entry.value === undefined) throw new Error(`Mechanism ${mech.id} has no exports`);
      return entry.value as E;
    },
    tools, prompts, messageKinds, hooks, slots, timerHandlers, promptOwners, summaryLifecycles,
    inputContext, modelViews, lifecycle,
  };
}
