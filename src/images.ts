import { errorText } from "./failure.js";
import { modelErrorDetails } from "./model-error.js";
import { affix } from "./slots.js";
import type { ContentPart, ImagePart, ImagePolicy, Message, MessageContent, ModelPort, PromptResolver, TextPart, UnsentImage, UnsentReason, VisionProbeResult } from "./types.js";

// 本地契约（切片 25「容量与格式」）；服务商更严时照常按模型错误处理。
const allowedMediaTypes: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
/** A snapshot of the accepted image MIME types. Mutating it cannot change validation. */
export const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set(allowedMediaTypes);
/** Default maximum base64 characters per image. */
export const MAX_IMAGE_BASE64 = 10 * 1024 * 1024;
/** Default maximum images in one user attachment list. */
export const MAX_USER_IMAGES = 4;
/** Default maximum ordinary image positions per tool receipt. Previews use the remaining turn budget. */
export const MAX_TOOL_IMAGES = 4;
/** Default maximum base64 characters across newly supplied images in a turn. */
export const MAX_TURN_BASE64 = 20 * 1024 * 1024;

// 本回合新进图片的累计量；超出之后的工具图一律按超限处理。
export interface ImageBudget { used: number; exhausted: boolean }
export const newBudget = (): ImageBudget => ({ used: 0, exhausted: false });

type Preview = { image: ImagePart & { data: string }; status: "sent" | "no-vision" | "too-large" };
type Candidate = Preview | { reason: UnsentReason };

function readPreview(part: unknown, keep: boolean, policy: Required<ImagePolicy>): Candidate {
  if (!isRecord(part) || part.type !== "image" || typeof part.mediaType !== "string"
    || part.unsent !== undefined || part.bytes !== undefined || typeof part.data !== "string"
    || !(allowedMediaTypes.has(part.mediaType) || (policy.allowGifToolPreview && !keep && part.mediaType === "image/gif"))) {
    return { reason: "invalid" };
  }
  const reason = dataProblem(part.data, policy.maxImageBase64);
  if (reason) return { reason };
  return { image: { type: "image", mediaType: part.mediaType, data: part.data }, status: "too-large" };
}

// 预览只用普通图没占的额度；每次投影与持久化分别计算。
export class TurnImagePreviews {
  private readonly byReceipt = new Map<Message, { images: Candidate[]; keep: boolean }>();

  constructor(private readonly budget: ImageBudget, private readonly policy: Required<ImagePolicy>) {}

  add(receipt: Message, candidates: readonly unknown[], keep: boolean): void {
    const images = Array.from(candidates, part => readPreview(part, keep, this.policy));
    if (images.length) this.byReceipt.set(receipt, { images, keep });
  }

  unsent(receipt: Message): UnsentImage[] {
    const result: UnsentImage[] = [];
    this.byReceipt.get(receipt)?.images.forEach((candidate, index) => {
      const reason = "reason" in candidate ? candidate.reason : candidate.status;
      if (reason !== "sent") result.push({ source: "tool", toolCallId: receipt.toolCallId, index: index + 1, reason });
    });
    return result;
  }

  // 没有请求时仅合并要保留的图片，不改变本回合的送达记录。
  merge(rows: Message[], request?: {
    selected: Preview[]; attach: boolean; originalLastReceipt?: Message;
  }): Message[] {
    if (!this.byReceipt.size || this.budget.exhausted) return rows;
    let remaining = this.policy.maxTurnBase64 - this.budget.used;
    return rows.map((message, index) => {
      // 达到工具轮上限时，最后一条回执的文字已加过提示，仍按原对象查。
      const original = index === rows.length - 1 ? request?.originalLastReceipt ?? message : message;
      const preview = this.byReceipt.get(original);
      if (!preview || (!request && !preview.keep) || typeof message.content !== "string") return message;
      const content: ContentPart[] = [{ type: "text", text: message.content }];
      for (const candidate of preview.images) {
        if ("reason" in candidate || candidate.image.data.length > remaining) continue;
        remaining -= candidate.image.data.length;
        request?.selected.push(candidate);
        if (!request || request.attach) content.push(candidate.image);
      }
      return content.length > 1 ? { ...message, content } : message;
    });
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const UNSENT_KEY: Record<UnsentReason, string> = { "no-vision": "images.noVision", invalid: "images.invalid", "too-large": "images.tooLarge" };

const defaultLimits = {
  maxUserImages: MAX_USER_IMAGES,
  maxToolImages: MAX_TOOL_IMAGES,
  maxImageBase64: MAX_IMAGE_BASE64,
  maxTurnBase64: MAX_TURN_BASE64,
};

export function checkImagePolicy(value: unknown = {}): Required<ImagePolicy> {
  if (!isRecord(value)) throw new Error("images must be an object");
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(defaultLimits, key)
      && !["user", "tool", "restoreUserNoVision", "toolImageBatch", "allowGifToolPreview"].includes(key)) {
      throw new Error(`Unknown images field: ${key}`);
    }
  }
  const limits = { ...defaultLimits };
  for (const key of Object.keys(defaultLimits) as (keyof typeof defaultLimits)[]) {
    const limit = value[key];
    if (limit === undefined) continue;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error(`images.${key} must be a positive safe integer`);
    }
    limits[key] = limit;
  }
  if (limits.maxTurnBase64 < limits.maxImageBase64) {
    throw new Error(`images.maxTurnBase64 (${limits.maxTurnBase64}) must be at least images.maxImageBase64 (${limits.maxImageBase64}). Set both limits together if needed.`);
  }
  const pick = (key: "user" | "tool", fallback: "all" | "current-turn") => {
    const mode = value[key];
    if (mode === undefined) return fallback;
    if (mode !== "all" && mode !== "current-turn") throw new Error(`images.${key} must be all or current-turn`);
    return mode;
  };
  const { restoreUserNoVision = false, toolImageBatch = "labeled", allowGifToolPreview = false } = value;
  if (typeof restoreUserNoVision !== "boolean") throw new Error("images.restoreUserNoVision must be a boolean");
  if (toolImageBatch !== "labeled" && toolImageBatch !== "images-only") throw new Error("Invalid images.toolImageBatch");
  if (typeof allowGifToolPreview !== "boolean") throw new Error("images.allowGifToolPreview must be a boolean");
  return { ...limits, user: pick("user", "all"), tool: pick("tool", "current-turn"),
    restoreUserNoVision, toolImageBatch, allowGifToolPreview };
}

// 只看字符集、填充与长度，不解码：核不处理图像本身。
function dataProblem(data: unknown, maxImageBase64: number): UnsentReason | undefined {
  if (typeof data !== "string") return "invalid";
  if (data.length > maxImageBase64) return "too-large";
  if (data.length % 4 !== 0 || !BASE64.test(data)) return "invalid";
  return undefined;
}

function readText(part: Record<string, unknown>): TextPart | undefined {
  if (typeof part.text !== "string") return undefined;
  if (part.note !== undefined && typeof part.note !== "string") return undefined;
  return { type: "text", text: part.text, ...(part.note !== undefined ? { note: part.note } : {}) };
}

// 用户附件与机制写入是调用方写错：任何一项不合法就整条拒绝；错误文字不带 data。
/**
 * Validate user blocks with the same limits as manifest.images. Omitted limits use the exported defaults.
 * Pass undefined for budget to start a fresh count. The location label appears in validation errors.
 */
export function checkUserParts(
  parts: unknown, where: string, budget: ImageBudget = newBudget(), limits?: ImagePolicy,
): ContentPart[] {
  const policy = checkImagePolicy(limits);
  if (!Array.isArray(parts)) throw new Error(`${where} must be an array`);
  const result: ContentPart[] = [];
  let images = 0;
  parts.forEach((part: unknown, index) => {
    const at = `${where} item ${index + 1}`;
    if (!isRecord(part)) throw new Error(`${at} is not a content block`);
    if (part.type === "text") {
      const text = readText(part);
      if (!text) throw new Error(`${at}: text and note must be strings`);
      if (!text.text) throw new Error(`${at}: text must not be empty`);
      result.push(text);
      return;
    }
    if (part.type !== "image") throw new Error(`${at} has an unsupported type`);
    if (part.unsent !== undefined || part.bytes !== undefined) throw new Error(`${at} cannot specify unsent or bytes. Only the kernel can set them`);
    if (typeof part.mediaType !== "string" || !allowedMediaTypes.has(part.mediaType)) throw new Error(`${at} has an unsupported media type. Expected ${[...allowedMediaTypes].join(" / ")}`);
    const problem = dataProblem(part.data, policy.maxImageBase64);
    if (problem === "invalid") throw new Error(`${at}: data is not valid base64`);
    if (problem === "too-large") throw new Error(`${at} exceeds the per-image limit of ${policy.maxImageBase64} base64 characters`);
    if (++images > policy.maxUserImages) throw new Error(`${where}: at most ${policy.maxUserImages} images are allowed`);
    const data = part.data as string;
    budget.used += data.length;
    if (budget.used > policy.maxTurnBase64) throw new Error(`Images in this turn exceed ${policy.maxTurnBase64} base64 characters`);
    result.push({ type: "image", mediaType: part.mediaType, data });
  });
  return result;
}

// 工具图不合法只标未送达、不让回合失败：截图等副作用已经发生。其余形状不对交回 undefined，按机制出错。
export function checkToolContent(content: unknown, budget: ImageBudget, policy: Required<ImagePolicy>): MessageContent | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const result: ContentPart[] = [];
  let images = 0;
  for (const part of content as unknown[]) {
    if (!isRecord(part)) return undefined;
    if (part.type === "text") {
      const text = readText(part);
      if (!text) return undefined;
      result.push(text);
      continue;
    }
    if (part.type !== "image") return undefined;
    images++;
    const mediaType = typeof part.mediaType === "string" ? part.mediaType.slice(0, 100) : "";
    const data = part.data;
    let reason = part.unsent !== undefined || part.bytes !== undefined || !allowedMediaTypes.has(mediaType) ? "invalid" as const : dataProblem(data, policy.maxImageBase64);
    if (!reason) {
      if (images > policy.maxToolImages) reason = "too-large";
      else if (budget.exhausted || budget.used + (data as string).length > policy.maxTurnBase64) { budget.exhausted = true; reason = "too-large"; }
    }
    if (reason) {
      result.push({ type: "image", mediaType, bytes: typeof data === "string" ? data.length : 0, unsent: reason });
      continue;
    }
    budget.used += (data as string).length;
    result.push({ type: "image", mediaType, data: data as string });
  }
  // 只有文字、没有 note 的数组按纯文字落库：块数组只在有图片或元数据时出现，文字形状不变。
  if (result.every(part => part.type === "text" && part.note === undefined)) return textOf(result);
  return result;
}

// 文字部分；流的 tool_result 与 tool 消息正文都用它，图片不在里面。
export function textOf(content: MessageContent): string {
  if (typeof content === "string") return content;
  return content.filter((part): part is TextPart => part.type === "text").map(part => part.text).join("\n\n");
}

export function toolImageCounts(content: MessageContent): { images?: number; droppedImages?: number } {
  if (typeof content === "string") return {};
  let images = 0;
  let droppedImages = 0;
  for (const part of content) {
    if (part.type !== "image") continue;
    if (part.unsent === "invalid" || part.unsent === "too-large") droppedImages++;
    else images++;
  }
  if (droppedImages) return { images, droppedImages };
  return images ? { images } : {};
}

export function hasParts(messages: Message[]): boolean {
  return messages.some(message => typeof message.content !== "string");
}

// 字符串照旧拼成一段，保持文字请求逐字节不变；块数组时前后缀是独立的 text 块。
export function affixContent(content: MessageContent, prefix?: string, suffix?: string): MessageContent {
  if (typeof content === "string") return affix(content, prefix, suffix);
  if (!prefix && !suffix) return content;
  return [...(prefix ? [{ type: "text" as const, text: prefix }] : []), ...content, ...(suffix ? [{ type: "text" as const, text: suffix }] : [])];
}

export function appendText(content: MessageContent, text: string): MessageContent {
  return typeof content === "string" ? `${content}\n\n${text}` : [...content, { type: "text", text }];
}

// 压缩只送文字：图片换成占位，不把 base64 当文字。
export function compressText(content: MessageContent, prompts: PromptResolver): string {
  if (typeof content === "string") return content;
  return content.map(part => part.type === "text" ? part.text : prompts.get(part.unsent ? "compress.imageUnsent" : "compress.image")).join("\n");
}

const imageKey = (message: number, ordinal: number) => `${message}:${ordinal}`;
function unsentNote(prompts: PromptResolver, part: ImagePart, index: number): string {
  if (part.unsent === "too-large") return prompts.get("images.tooLarge", { index, bytes: part.bytes ?? 0 });
  return prompts.get(UNSENT_KEY[part.unsent ?? "no-vision"], { index, mediaType: part.mediaType || "?" });
}

export interface ProjectionInput {
  messages: Message[];
  messageIds?: readonly (number | undefined)[];
  userImageOffload?: import("./types.js").UserImageOffloadConfig;
  // 本回合第一条消息的下标：inline 回合成功后才整轮落库，历史长度就是回合边界。
  start: number;
  policy: ImagePolicy & Required<Pick<ImagePolicy, "user" | "tool">>;
  prompts: PromptResolver;
}

export interface Projected {
  messages: Message[];
  // 这次请求里以原图发出的本回合图片。
  sent: string[];
  commitPreviews(): void;
}

// 每次尝试按所用端口重新投影；原数组不动，存储内容与模型所见分开。
export function project(
  input: ProjectionInput, vision: boolean, previews?: TurnImagePreviews, originalLastReceipt?: Message,
): Projected {
  const { start, policy, prompts } = input;
  const bare = policy.toolImageBatch === "images-only";
  const selected: Preview[] = [];
  const messages = previews?.merge(input.messages, { selected, attach: vision || bare, originalLastReceipt }) ?? input.messages;
  // 失败尝试不算送达。后续请求的预算变少或端口切换都不能抹去先前的成功。
  const commitPreviews = () => {
    for (const preview of selected) {
      if (preview.status !== "sent") preview.status = vision ? "sent" : "no-vision";
    }
  };
  if (!hasParts(messages)) return { messages: messages.map(withoutElided), sent: [], commitPreviews };
  let keepFrom = 0;
  if (vision && input.userImageOffload) {
    let remaining = input.userImageOffload.keepRecentUserTurns;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index].role === "user" && --remaining === 0) {
        keepFrom = index;
        break;
      }
    }
  }
  const result: Message[] = [];
  const sent: string[] = [];
  let bridge: ContentPart[] = [];
  // tool 内容只收文字：同批工具结果配齐之后，再用一条 user 消息带上它们的图片。
  const flush = () => {
    if (!bridge.length) return;
    const content: MessageContent = bare ? bridge : [{ type: "text", text: prompts.get("images.bridge") }, ...bridge];
    result.push({ role: "user", content });
    bridge = [];
  };
  messages.forEach((message, index) => {
    if (message.role !== "tool") flush();
    if (typeof message.content === "string") { result.push(message); return; }
    const tool = message.role === "tool";
    const current = index >= start;
    const kept = message.elided === false || policy[tool ? "tool" : "user"] === "all";
    const parts: ContentPart[] = [];
    let ordinal = 0;
    for (const part of message.content) {
      if (part.type === "text") { parts.push({ type: "text", text: part.text }); continue; }
      ordinal++;
      const restore = policy.restoreUserNoVision && !tool && !current && vision && part.unsent === "no-vision";
      const data = part.unsent && !restore ? undefined : part.data;
      if (data !== undefined && message.role === "user" && !current && index < keepFrom) {
        const messageId = input.messageIds?.[index];
        const text = messageId === undefined ? prompts.get("images.omitted", { index: ordinal })
          : prompts.get("images.offloaded", { messageId, index: ordinal });
        parts.push({ type: "text", text });
        continue;
      }
      // 来源：Hearth core/providers/types.ts，工具回执文字与同批图像分别投影。
      if (bare && tool && current && data !== undefined) {
        parts.push({ type: "text", text: "[图片]" });
        if (vision) {
          sent.push(imageKey(index, ordinal));
          bridge.push({ type: "image", mediaType: part.mediaType, data });
        }
        continue;
      }
      // 顺序即优先级：未送达 > 标留 / 来源策略 > 端口能力。
      const note = data === undefined ? unsentNote(prompts, part, ordinal)
        : !current && (!kept || !vision) ? prompts.get("images.omitted", { index: ordinal })
          : !vision ? prompts.get("images.noVision", { index: ordinal, mediaType: part.mediaType }) : undefined;
      if (note !== undefined || data === undefined) { parts.push({ type: "text", text: note ?? "" }); continue; }
      if (current) sent.push(imageKey(index, ordinal));
      const image: ImagePart = { type: "image", mediaType: part.mediaType, data };
      if (!tool) { parts.push(image); continue; }
      parts.push({ type: "text", text: prompts.get("images.toolAttached", { index: ordinal }) });
      if (!bare) bridge.push({ type: "text", text: `[tool_call_id=${message.toolCallId ?? ""} image=${ordinal}]` });
      bridge.push(image);
    }
    result.push({ ...message, content: tool || !parts.some(part => part.type === "image") ? textOf(parts) : parts });
  });
  flush();
  return { messages: result.map(withoutElided), sent, commitPreviews };
}

export function withoutElided(message: Message): Message {
  if (!("elided" in message)) return message;
  const { elided: _elided, ...rest } = message;
  return rest;
}

// 落库前定标：只有在出现过的所有成功请求里都没以原图发出，才记 no-vision。
export function markUnsent(rows: Message[], base: number, sent: ReadonlySet<string>, previews?: TurnImagePreviews): { rows: Message[]; unsent: UnsentImage[] } {
  const unsent: UnsentImage[] = [];
  const marked = rows.map((message, offset) => {
    if (typeof message.content === "string") {
      if (previews) for (const item of previews.unsent(message)) unsent.push(item);
      return message;
    }
    const tool = message.role === "tool";
    let ordinal = 0;
    let changed = false;
    const content = message.content.map((part): ContentPart => {
      if (part.type !== "image") return part;
      ordinal++;
      const reason = part.unsent ?? (sent.has(imageKey(base + offset, ordinal)) ? undefined : "no-vision");
      if (!reason) return part;
      unsent.push({ source: tool ? "tool" : "user", ...(tool && message.toolCallId ? { toolCallId: message.toolCallId } : {}), index: ordinal, reason });
      if (part.unsent) return part;
      changed = true;
      return { ...part, unsent: reason };
    });
    return changed ? { ...message, content } : message;
  });
  return { rows: marked, unsent };
}

// 左半蓝、右半黄的 256×128 合成 PNG；只用来试端口实际能不能看图。
export const PROBE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAQAAAACACAIAAABr1yBdAAABkklEQVR42u3TQQ0AAAjEsJOGfw14ARnwaDIJa1Kjw6ajw2JBAAAQAAAIAAAEAAACAAABAIAAAEAAACAAABAAAAgAAAQAAAIAAAEAgAAAQAAAIAAAEAAACAAABAAAAgAAAQCAAABAAAAgAAAQAAAAIAAAEAAACAAABAAAAgAAAQCAAABAAAAgAAAQAAAIAAAEAAACAAABAIAAAEAAACAAABAAAAgAAAQAAAIAAAEAgAAAQAAAIAAAAMCFAAAgAAAQAAAIAAAEAAACAAABAIAAAEAAACAAABAAAAgAAAQAAAIAAAEAgAAAQAAAIAAAEAAACAAABAAAAgAAAQCAAABAAAAAgAsBAEAAACAAABAAAAgAAAQAAAIAAAEAgAAAQAAAIAAAEAAACAAABAAAAgAAAQCAAABAAAAgAAAQAAAIAAAEAAACAAABAIAAAEAAAACAAABAAAAgAAAQAAAIAAAEAAACAAABAIAAAEAAACAAABAAAAgAAAQAAAIAAAEAgAAAQAAAIAAAEAAACAAABAAAAuBPC1Uki5vqwTpAAAAAAElFTkSuQmCC";

// 颜色词匹配是结构性判断：先蓝后黄才算答对。
export function probeAnswered(answer: string): boolean {
  const text = answer.toLowerCase();
  const first = (words: string[]) => Math.min(...words.map(word => text.indexOf(word)).map(at => at < 0 ? Infinity : at));
  const blue = first(["蓝", "blue"]);
  const yellow = first(["黄", "yellow"]);
  return blue !== Infinity && yellow !== Infinity && blue < yellow;
}

// 直接打端口：不看勾选、不经重试回退、不落库；取消原样抛给调用方。
export async function runVisionProbe(port: ModelPort, prompt: string, signal: AbortSignal): Promise<Pick<VisionProbeResult, "status" | "answer" | "model" | "error">> {
  let answer = "";
  let model: string | undefined;
  try {
    const content: ContentPart[] = [{ type: "image", mediaType: "image/png", data: PROBE_PNG }, { type: "text", text: prompt }];
    for await (const chunk of port.stream({ messages: [{ role: "user", content }], signal })) {
      signal.throwIfAborted();
      if (chunk.type === "content") answer += chunk.delta;
      else if (chunk.type === "metadata") model = chunk.model;
    }
  } catch (error) {
    signal.throwIfAborted();
    const details = modelErrorDetails(error);
    return { status: details.kind === "request" ? "rejected" : "error", error: { kind: details.kind, message: errorText(error) }, ...(answer.trim() ? { answer: answer.trim() } : {}) };
  }
  return { status: probeAnswered(answer) ? "passed" : "mismatch", answer: answer.trim(), ...(model ? { model } : {}) };
}
