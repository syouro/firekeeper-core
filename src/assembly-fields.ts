import type { AgentManifest, LayoutDeclaration, Mechanism, Mounted, TurnKindDeclaration } from "./types.js";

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

export function checkManifestFields(manifest: AgentManifest): void {
  check(manifest, "manifest", manifestFields, {
    tools: "Declare tools inside a mechanism and return them from mount()",
    slots: "Return slots from a mechanism's mount() and reference them in turn kind layouts",
    layout: "Set layout on each entry in manifest.turnKinds",
    model: "Pass model in createAgent's second argument (plugs)",
    promptOverrides: "Pass promptOverrides in createAgent's second argument (plugs)",
  });
  for (const [id, kind] of Object.entries(manifest.turnKinds ?? {})) {
    const where = `manifest.turnKinds[${JSON.stringify(id)}]`;
    check(kind, where, turnFields, {
      system: "Place system slots in layout.system", prefix: "Use layout.prefix", suffix: "Use layout.suffix",
    });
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
  check(mounted, `mechanism ${id} mount() result`, mountFields,
    Object.fromEntries(Object.keys(definitionFields).map(key => [key, `Set ${key} in defineMechanism()`])));
}
