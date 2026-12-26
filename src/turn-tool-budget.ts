import type { ContentPart, Message, MessageContent, PromptResolver } from "./types.js";
import type { Warn } from "./warnings.js";

function textLength(content: MessageContent): number {
  if (typeof content === "string") return content.length;
  return content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
}

// Only shorten text. Preserve the image sequence and the position of the retained text.
function shorten(content: MessageContent, remaining: number, marker: string): MessageContent {
  function prefix(text: string) {
    const end = remaining > 0 && /[\uD800-\uDBFF]/.test(text[remaining - 1]) ? remaining - 1 : remaining;
    return text.slice(0, end) + marker;
  }
  if (typeof content === "string") return prefix(content);
  const result: ContentPart[] = [];
  for (const part of content) {
    if (part.type === "image") result.push(part);
    else if (remaining >= part.text.length) {
      result.push(part);
      remaining -= part.text.length;
    } else if (remaining >= 0) {
      result.push({ ...part, text: prefix(part.text) });
      remaining = -1;
    }
  }
  return result;
}

interface Receipt { original: Message; chars: number }

/** One instance per main loop. A receipt object identifies one call even when later batches reuse IDs. */
export class TurnToolBudget {
  private readonly reduced = new Map<Message, Message>();
  private readonly omitted: string;
  private readonly truncated: string;
  private warned = false;

  constructor(private readonly maxChars: number, prompts: PromptResolver, private readonly warn: Warn) {
    this.omitted = prompts.get("tools.turnElided") || "[…]";
    this.truncated = prompts.get("tools.turnTruncated") || "[…]";
  }

  project(messages: Message[], start: number): Message[] {
    const older: Receipt[][] = [];
    let latest: Receipt[] = [];
    let total = 0;
    let kept = 0;
    for (let i = start; i < messages.length; i++) {
      const original = messages[i];
      if (original.role === "assistant") {
        if (latest.length) older.push(latest);
        latest = [];
      }
      if (original.role !== "tool") continue;
      const chars = textLength((this.reduced.get(original) ?? original).content);
      total += chars;
      if (original.elided === false) kept++;
      else if (chars) latest.push({ original, chars });
    }
    if (total > this.maxChars) {
      const inputChars = total;
      let elided = 0;
      let truncated = 0;
      const reduce = ({ original, chars }: Receipt, allowance: number): number => {
        if (chars <= allowance) return chars;
        const partial = allowance > this.truncated.length;
        const marker = partial ? this.truncated : this.omitted;
        if (marker.length >= chars) return chars;
        const content = shorten(original.content, partial ? allowance - marker.length : 0, marker);
        this.reduced.set(original, { ...original, content });
        const projected = textLength(content);
        total -= chars - projected;
        if (partial) truncated++;
        else elided++;
        return projected;
      };

      for (const batch of older) {
        if (total <= this.maxChars) break;
        for (const receipt of batch) reduce(receipt, 0);
      }
      if (total > this.maxChars) {
        // Give small receipts their full share first and divide the remainder among larger ones.
        let available = this.maxChars - total + latest.reduce((sum, row) => sum + row.chars, 0);
        latest.sort((a, b) => a.chars - b.chars);
        for (const [index, receipt] of latest.entries()) {
          const share = Math.floor(available / (latest.length - index));
          available -= reduce(receipt, share);
        }
      }
      if (!this.warned) {
        this.warned = true;
        const overflowChars = Math.max(0, total - this.maxChars);
        this.warn({ code: "TURN_TOOL_BUDGET_EXCEEDED",
          toolBudget: { maxChars: this.maxChars, inputChars, projectedChars: total, overflowChars, elided, truncated, kept },
          message: `Tool result text budget ${this.maxChars} chars. Projected ${total} of ${inputChars} chars. `
            + `Omitted ${elided}, truncated ${truncated}, kept ${kept}, overflow ${overflowChars} chars.` });
      }
    }
    return this.reduced.size ? messages.map(message => this.reduced.get(message) ?? message) : messages;
  }
}
