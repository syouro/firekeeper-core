import { expect, it } from "vitest";
import { SystemClock } from "../src/clock.js";
import { defineMechanism, ModelRequestError, type Message, type OffloadConfig, type ToolResult } from "../src/index.js";
import { PROMPTS_EN } from "../src/prompts/en.js";
import { assemble } from "./assembly-fixture.js";

const omitted = PROMPTS_EN["tools.turnElided"];
const truncated = PROMPTS_EN["tools.turnTruncated"];
const image = (data: string) => ({ type: "image" as const, data, mediaType: "image/png" });
const receipts = (messages: Message[]) => messages.filter(m => m.role === "tool").map(m => m.content);

function setup(batches: ToolResult[][], offload: OffloadConfig, options: {
  retry?: boolean; forkAt?: number; override?: number | false; maxToolRounds?: number;
} = {}) {
  const results = batches.flat();
  const requests: Message[][] = [];
  let execution = 0;
  const feature = defineMechanism({ id: "demo", mount: () => ({
    tools: [{ name: "read", description: "Read", turnKinds: ["chat"], parameters: { type: "object" },
      async execute(_, ctx) {
        if (execution === options.forkAt) ctx.fork({ id: "branch" });
        return results[execution++];
      } }],
  }) });
  const { agent, warnings } = assemble({
    turnKinds: { chat: {} }, mechanisms: [feature], offload, maxToolRounds: options.maxToolRounds,
    modelRetry: options.retry ? { primaryAttempts: 2, fallbackAttempts: 1, retryDelayMs: 1 } : undefined,
  }, {
    clock: new SystemClock(), readOffloadAutoMinChars: () => options.override,
    model: { capabilities: { vision: true }, async *stream({ messages }) {
      requests.push(messages);
      const batch = batches.shift();
      if (batch?.length) {
        // IDs intentionally repeat in the next batch.
        for (const index of batch.keys()) yield { type: "tool_call", call: { id: String(index), name: "read", args: {} } };
      } else if (options.retry) throw new ModelRequestError("retry", { kind: "server" });
      else yield { type: "content", delta: "done" };
    } },
    fallbackModel: options.retry ? { async *stream({ messages }) {
      requests.push(messages);
      yield { type: "content", delta: "fallback" };
    } } : undefined,
  });
  let sequence = 0;
  async function send() {
    const turn = agent.dispatch({ id: String(++sequence), conversation: "c", turnKind: "chat", source: "test",
      by: "user", input: { text: "hello" }, reply: { to: "inline" } });
    const streamed: string[] = [];
    for await (const chunk of turn.stream) if (chunk.type === "tool_result") streamed.push(chunk.content);
    const result = await turn.outcome;
    expect(result.kind).toBe("spoke");
    return { result, streamed };
  }
  const stored = (conversation = "c") => agent.timeline.list(conversation, { kinds: ["tool"] }).map(e => e.message.content);
  return { send, requests, stored, warnings };
}

it.each([0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "1", null])("rejects invalid turnMaxChars %s", value => {
  expect(() => assemble({ offload: { turnMaxChars: value as number } })).toThrow(/turnMaxChars/);
});

it.each([{}, { autoMinChars: 1 }, { turnMaxChars: undefined }])("leaves two 50k receipts intact without opt-in (%j)", async config => {
  const first = "a".repeat(50_000);
  const second = "b".repeat(50_000);
  const s = setup([[{ content: first }], [{ content: second }]], config);
  await s.send();
  expect(receipts(s.requests[2])).toEqual([first, second]);
  expect(s.warnings).toEqual([]);
  await s.send();
  expect(receipts(s.requests[3])).toEqual(Array(2).fill(PROMPTS_EN["tools.elidedResult"]));
});

it.each([false, 10] as const)("elides by batch and occurrence and preserves raw fork, stream and history (override %s)", async override => {
  const text = ["a", "b", "c", "d"].map(c => c.repeat(80));
  const s = setup(text.map(content => [{ content }]), { turnMaxChars: 180 }, { forkAt: 3, override });
  expect((await s.send()).streamed).toEqual(text);
  expect(receipts(s.requests[2])).toEqual(text.slice(0, 2));
  expect(receipts(s.requests[3])).toEqual([omitted, text[1], text[2]]);
  expect(receipts(s.requests[4])).toEqual([omitted, omitted, omitted, text[3]]);
  expect(s.stored()).toEqual(text);
  expect(s.stored("branch").slice(0, 3)).toEqual(text.slice(0, 3));
  expect(s.warnings).toHaveLength(1);
  await s.send();
  expect(receipts(s.requests[5])).toEqual(override === false ? text : Array(4).fill(PROMPTS_EN["tools.elidedResult"]));
});

it("keeps protected receipts in mixed batches and shares the remaining space fairly", async () => {
  const kept = "K".repeat(24);
  const raw = "z".repeat(100);
  const s = setup([[{ content: kept, keep: true }, { content: raw }],
    [{ content: raw }, { content: "ok" }, { content: raw }]], { turnMaxChars: 120 });
  await s.send();
  const projected = receipts(s.requests[2]);
  const shortened = "z".repeat(40 - truncated.length) + truncated;
  expect(projected).toEqual([kept, omitted, shortened, "ok", shortened]);
  expect(s.stored()).toEqual([kept, raw, raw, "ok", raw]);
  expect(s.warnings).toHaveLength(1);
  expect(s.warnings[0].toolBudget).toMatchObject({ kept: 1, truncated: 1, projectedChars: 120 });
});

it("keeps reductions stable for retry and fallback, preserves final instructions and avoids splitting surrogate pairs", async () => {
  const text = "😀".repeat(80);
  const s = setup([[{ content: text }]], { turnMaxChars: truncated.length + 5 }, { retry: true, maxToolRounds: 1 });
  expect((await s.send()).result).toMatchObject({ text: "fallback", roundLimitReached: true });
  expect(s.requests).toHaveLength(4);
  for (const request of s.requests.slice(1)) {
    expect(receipts(request)).toEqual(["😀😀" + truncated + "\n\n" + PROMPTS_EN["tools.roundsExhausted"]]);
  }
  expect(s.stored()).toEqual([text]);
  expect(s.warnings).toHaveLength(1);
});

it("reports protected and marker overflow with counts alone, once per turn", async () => {
  const secret = "private receipt text";
  const s = setup([[{ content: secret, keep: true }, { content: secret }], [{ content: secret }], [],
    [{ content: secret, keep: true }]], { turnMaxChars: 1, autoMinChars: 0 });
  await s.send();
  expect(receipts(s.requests[2])).toEqual([secret, omitted, omitted]);
  expect(s.warnings).toHaveLength(1);
  expect(s.warnings[0]).toMatchObject({ code: "TURN_TOOL_BUDGET_EXCEEDED", toolBudget: {
    maxChars: 1, inputChars: 2 * secret.length, projectedChars: secret.length + omitted.length,
    overflowChars: secret.length + omitted.length - 1, kept: 1, elided: 1, truncated: 0,
  } });
  expect(JSON.stringify(s.warnings)).not.toContain(secret);
  await s.send();
  expect(s.warnings).toHaveLength(2);
  expect(s.warnings[1].toolBudget).toMatchObject({ inputChars: secret.length, kept: 1, elided: 0, truncated: 0 });
});

it("preserves current previews and ordinary image blocks through truncation, elision and forced close", async () => {
  const text = "x".repeat(100);
  const parts = [image("AAAA"), { type: "text" as const, text }, image("BBBB")];
  const s = setup([[{ content: text, currentTurnImages: [image("CCCC")] }],
    [{ content: parts }, { content: text, currentTurnImages: [image("DDDD")] }]],
    { turnMaxChars: 100 }, { maxToolRounds: 2 });
  const { result } = await s.send();
  expect(result).not.toHaveProperty("images");
  const last = s.requests[2];
  const images = last.flatMap(m => typeof m.content === "string" ? [] : m.content.filter(p => p.type === "image"));
  expect(images).toEqual(["CCCC", "AAAA", "BBBB", "DDDD"].map(image));
  expect(receipts(last)[0]).toContain(omitted);
  expect(receipts(last)[1]).toContain(truncated);
  expect(receipts(last)[2]).toContain(PROMPTS_EN["tools.roundsExhausted"]);
  expect(s.stored()).toEqual([text, parts, text]);
});
