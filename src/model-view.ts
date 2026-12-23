import { isDeepStrictEqual } from "node:util";
import type { Assembly } from "./mechanism.js";
import type { Message, MessageContent, ModelViewItem, PromptResolver, TurnKindDeclaration } from "./types.js";
import { errorText, TurnError } from "./failure.js";
import { omitTextSignature } from "./model-signatures.js";

type RegisteredView = Assembly["modelViews"][number];

export function planModelViews(
  declarations: RegisteredView[], turnKinds: Record<string, TurnKindDeclaration>,
): Map<string, RegisteredView> {
  const views = new Map<string, RegisteredView>();
  for (const item of declarations) {
    const { declaration, owner } = item;
    if (!declaration || typeof declaration.id !== "string" || !declaration.id.startsWith(`${owner}.`)
      || !declaration.id.slice(owner.length + 1).trim()) throw new Error(`Mechanism ${owner} has an invalid model view id`);
    if (views.has(declaration.id)) throw new Error(`Duplicate model view: ${declaration.id}`);
    if (typeof declaration.project !== "function") throw new Error(`Model view ${declaration.id} requires a project function`);
    views.set(declaration.id, item);
  }
  for (const [kind, declaration] of Object.entries(turnKinds)) {
    if (declaration.modelView !== undefined && !views.has(declaration.modelView)) {
      throw new Error(`Turn kind ${kind} references an unregistered model view: ${String(declaration.modelView)}`);
    }
  }
  return views;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function images(content: MessageContent): unknown[] {
  return typeof content === "string" ? [] : content.filter(part => part.type === "image");
}

function contentPatch(value: unknown, original: MessageContent): MessageContent {
  if (typeof value !== "string" && !Array.isArray(value)) throw new Error("content must be a string or an array of content blocks");
  if (Array.isArray(value)) {
    for (const part of value as unknown[]) {
      if (!object(part)) throw new Error("content contains an invalid content block");
      if (part.type === "image") continue; // 图片只能原样保留，下面与原序列作深比较。
      if (part.type !== "text" || typeof part.text !== "string"
        || (part.note !== undefined && typeof part.note !== "string")
        || Reflect.ownKeys(part).some(key => !["type", "text", "note"].includes(String(key)))) {
        throw new Error("content contains an invalid text block");
      }
    }
  }
  const content = value as MessageContent;
  if (!isDeepStrictEqual(images(content), images(original))) throw new Error("Model views cannot change the image sequence");
  return structuredClone(content);
}

export function applyModelView(
  view: RegisteredView | undefined, items: readonly ModelViewItem[], prompts: PromptResolver,
): Message[] {
  if (!view) return items.map(item => item.message);
  const { declaration, owner } = view;
  try {
    const patches: unknown = declaration.project({ messages: structuredClone(items), prompts });
    if (patches instanceof Promise) {
      // 已经启动的非法异步插件仍须收掉拒绝，避免一次机制失败升级为进程未处理异常。
      void patches.catch(() => {});
      throw new Error("project cannot return a Promise");
    }
    if (typeof patches === "object" && patches !== null && "then" in patches) {
      throw new Error("project cannot return a thenable");
    }
    if (!Array.isArray(patches) || patches.length !== items.length) {
      throw new Error("project must synchronously return one patch per message");
    }
    return items.map(({ message }, index) => {
      const patch: unknown = patches[index];
      if (!object(patch) || Reflect.ownKeys(patch).some(key => key !== "content" && key !== "omitReasoning")) {
        throw new Error("Patches can contain only content and omitReasoning");
      }
      if (patch.omitReasoning !== undefined && patch.omitReasoning !== true) {
        throw new Error("omitReasoning must be true when specified");
      }
      const result = structuredClone(message);
      if ("content" in patch) {
        result.content = contentPatch(patch.content, message.content);
        if (!isDeepStrictEqual(result.content, message.content)) omitTextSignature(result);
      }
      if (patch.omitReasoning === true) delete result.reasoningContent;
      return result;
    });
  } catch (error) {
    throw new TurnError("mechanism", `Model view ${declaration.id} failed: ${errorText(error)}`,
      { id: declaration.id, mechanism: owner });
  }
}
