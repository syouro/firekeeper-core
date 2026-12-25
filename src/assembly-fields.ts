import type { AgentManifest, CompressConfig, LayoutDeclaration, Mechanism, Mounted, SlotDeclaration, ToolAction, ToolDefinition, ToolGrant, TurnKindDeclaration } from "./types.js";

// Keep runtime allowlists exhaustive when the public declarations change.
type Fields<T> = Record<keyof T, true>;
const manifestFields: Fields<AgentManifest> = {
  locale: true, system: true, unregisteredMessageKind: true, offload: true, modelRetry: true, mechanisms: true, turnKinds: true,
  gateOrder: true, maxToolRounds: true, compress: true, timezone: true, images: true,
};
const turnFields: Fields<TurnKindDeclaration> = {
  allowSpokeCommit: true, allowDynamicFallback: true, allowEmptyReply: true, modelView: true,
  tools: true, maxToolRounds: true, layout: true,
};
const grantFields: Fields<ToolGrant> = { tool: true, actions: true, limit: true };
const compressFields: Fields<CompressConfig> = {
  automatic: true, thresholdTokens: true, keepRecentTurns: true, maxSummaryChars: true,
};
const toolFields: Fields<ToolDefinition> = {
  name: true, disableKeepParameter: true, description: true, descriptionKey: true,
  descriptionVariables: true, parameters: true, turnKinds: true, available: true,
  actions: true, confirm: true, execute: true,
};
const actionFields: Fields<ToolAction> = { description: true, descriptionKey: true, params: true };
const slotFields: Fields<SlotDeclaration> = { id: true, refresh: true, switchLevel: true, provide: true };
const layoutFields: Fields<LayoutDeclaration> = { extends: true, system: true, prefix: true, suffix: true };
const definitionFields: Fields<Mechanism<unknown>> = {
  id: true, needs: true, storage: true, switch: true, title: true, description: true, mount: true,
};
const mountFields: Fields<Mounted<unknown>> = {
  onClose: true, beforeConversationRemove: true, afterConversationRemove: true, modelViews: true,
  inputContext: true, summaryLifecycle: true, tools: true, prompts: true, messageKinds: true, hooks: true,
  slots: true, timerHandlers: true, exports: true,
};

function check(value: object, where: string, fields: object, hints: Record<string, string> = {}): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} must be an object`);
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(fields, key)) continue;
    const hint = Object.hasOwn(hints, key) ? hints[key] : `Allowed fields are ${Object.keys(fields).join(", ")}`;
    throw new Error(`Unknown field "${key}" in ${where}. ${hint}`);
  }
}

export function checkGrantFields(grants: readonly ToolGrant[], where: string): void {
  if (!Array.isArray(grants)) throw new Error(`${where} must be an array of tool grants`);
  grants.forEach((grant, index) => check(grant, `${where}[${index}]`, grantFields, {
    limits: "Use limit for a per-turn call limit", name: "Use tool for the registered name",
  }));
}

export function checkManifestFields(manifest: AgentManifest): void {
  check(manifest, "manifest", manifestFields, {
    tools: "Declare tools inside a mechanism and return them from mount()",
    slots: "Return slots from a mechanism's mount() and reference them in turn kind layouts",
    layout: "Set layout on each entry in manifest.turnKinds",
    model: "Pass model in createAgent's second argument (plugs)",
    promptOverrides: "Pass promptOverrides in createAgent's second argument (plugs)",
  });
  if (manifest.compress !== undefined) check(manifest.compress, "manifest.compress", compressFields, {
    keepRecentTurn: "Use keepRecentTurns for the number of user turns to retain",
  });
  for (const [id, kind] of Object.entries(manifest.turnKinds ?? {})) {
    const where = `manifest.turnKinds[${JSON.stringify(id)}]`;
    check(kind, where, turnFields, {
      system: "Place system slots in layout.system", prefix: "Use layout.prefix", suffix: "Use layout.suffix",
    });
    if (kind.tools !== undefined) checkGrantFields(kind.tools, `${where}.tools`);
    if (kind.layout !== undefined) check(kind.layout, `${where}.layout`, layoutFields, {
      tools: "Set tools on the turn kind outside its layout",
    });
  }
}

export function checkDefinitionFields(definition: { id: string }): void {
  check(definition, `defineMechanism(${definition.id})`, definitionFields,
    Object.fromEntries(Object.keys(mountFields).map(key => [key, `Return ${key} from mount()`])));
}

export function checkMountedFields(id: string, mounted: Mounted<unknown>): void {
  if (mounted && typeof (mounted as { then?: unknown }).then === "function") {
    if (mounted instanceof Promise) void mounted.catch(() => {});
    throw new Error(`Mechanism ${id} mount() must return synchronously. Remove async and return registrations directly instead of a Promise or thenable`);
  }
  check(mounted, `mechanism ${id} mount() result`, mountFields,
    Object.fromEntries(Object.keys(definitionFields).map(key => [key, `Set ${key} in defineMechanism()`])));
  for (const [index, tool] of (mounted.tools ?? []).entries()) {
    const where = `mechanism ${id} tools[${index}] (${tool?.name ?? "unnamed"})`;
    check(tool, where, toolFields, { confirms: "Use confirm for the approval check" });
    for (const [name, action] of Object.entries(tool.actions ?? {})) {
      check(action, `${where}.actions[${JSON.stringify(name)}]`, actionFields, {
        parameters: "Use params to list action-specific parameter names",
      });
    }
  }
  for (const [index, slot] of (mounted.slots ?? []).entries()) {
    check(slot, `mechanism ${id} slots[${index}] (${slot?.id ?? "unnamed"})`, slotFields, {
      provider: "Use provide for the slot callback",
    });
  }
}
