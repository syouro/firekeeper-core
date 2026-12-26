import type { Message, MessageContent, OffloadConfig, PromptResolver, ToolCall } from "./types.js";

export type OffloadSettings = OffloadConfig & { autoMinChars: number };

export function checkOffload(value: unknown): OffloadSettings | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("offload must be an object");
  }
  for (const key of Object.keys(value)) {
    if (key !== "autoMinChars" && key !== "turnMaxChars") throw new TypeError(`Unknown offload field: ${key}`);
  }
  const threshold = "autoMinChars" in value ? value.autoMinChars : undefined;
  if (threshold !== undefined && (typeof threshold !== "number" || !Number.isFinite(threshold))) {
    throw new TypeError("offload.autoMinChars must be a finite number");
  }
  const limit = "turnMaxChars" in value ? value.turnMaxChars : undefined;
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)) {
    throw new TypeError("offload.turnMaxChars must be a positive safe integer");
  }
  return { autoMinChars: threshold ?? 500, ...(limit !== undefined ? { turnMaxChars: limit } : {}) };
}

// 来源：Hearth core/providers/types.ts textOf；不能复用F textOf：H块间单LF且图片计4字符，F双LF且不计图。
function contentLength(content: MessageContent): number {
  if (typeof content === "string") return content.length;
  return content.reduce((size, part) => size + (part.type === "text" ? part.text.length : 4), 0)
    + Math.max(0, content.length - 1);
}

function lastUserIndex(messages: readonly Message[]): number {
  let last = -1;
  messages.forEach((message, index) => { if (message.role === "user") last = index; });
  return last;
}

// 来源：Hearth core/tool-resources.ts；边界可由历史/压缩调用方传入，不从图片桥或引用行猜测。
export function elideToolMessages(
  messages: readonly Message[],
  prompts: PromptResolver,
  policy?: OffloadSettings,
  boundary = lastUserIndex(messages),
): Message[] {
  return messages.map((message, index) => {
    if (message.role !== "tool" || message.elided === false) return message;
    const automatic = policy !== undefined && policy.autoMinChars > 0 && index < boundary
      && contentLength(message.content) > policy.autoMinChars;
    if (message.elided !== true && !automatic) return message;
    const { elided: _elided, ...rest } = message;
    return { ...rest, content: prompts.get("tools.elidedResult") };
  });
}

// 来源：Hearth tools/runner.ts；W08由调用方按原schema归属决定是否调用，业务自带keep不经过这里。
export function stripKeepParam(call: ToolCall): { call: ToolCall; keep: boolean } {
  if (!call.args || typeof call.args !== "object" || Array.isArray(call.args) || !("keep" in call.args)) {
    return { call, keep: false };
  }
  const { keep, ...args } = call.args;
  return { call: { ...call, args }, keep: keep === true };
}
