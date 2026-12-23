import { afterEach, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { SystemClock } from "../src/clock.js";
import {
  checkUserParts, createAgent, defineMechanism, IMAGE_MEDIA_TYPES, MAX_IMAGE_BASE64, MAX_TURN_BASE64,
  MAX_USER_IMAGES, MAX_TOOL_IMAGES, ModelRequestError, type AgentManifest, type HookDeclaration, type HookErrorInfo,
  type Message, type ModelPort, type ToolDefinition, type ToolResult, type TurnChunk, type TurnEvent,
} from "../src/index.js";

const image = (data = "AAAA") => ({ type: "image" as const, mediaType: "image/png", data });
const invalid = image("!");
const preview = (data = "AAAA") => ({ content: "preview", currentTurnImages: [image(data)] });
const call = (id: string, keep = false) => ({ id, name: "show", args: keep ? { keep } : {} });
const images = (messages: Message[]) => messages.flatMap(row =>
  typeof row.content === "string" ? [] : row.content.filter(part => part.type === "image"));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function setup(results: ToolResult[], options: {
  vision?: boolean; manifest?: AgentManifest; batches?: ReturnType<typeof call>[][];
  tool?: Partial<ToolDefinition>; hooks?: HookDeclaration[]; fallback?: boolean;
} = {}) {
  const errors: HookErrorInfo[] = [];
  const requests: Message[][] = [];
  const batches = options.batches ?? [[call("first")]];
  const execute = vi.fn(async () => results.shift()!);
  const feature = defineMechanism({
    id: "demo", mount: () => ({
      hooks: options.hooks,
      prompts: [{ key: "demo.show", title: "Show", purpose: "Test", level: "green", default: "Show", placeholders: [] }],
      tools: [{ name: "show", descriptionKey: "demo.show", turnKinds: ["chat"],
        parameters: { type: "object" }, execute, ...options.tool }],
    }),
  });
  const capabilities = { vision: options.vision ?? true };
  const model: ModelPort = { capabilities, async *stream({ messages }) {
    requests.push(messages);
    const batch = batches.shift();
    if (batch?.length) for (const item of batch) yield { type: "tool_call", call: item };
    else if (options.fallback) throw new ModelRequestError("busy", { kind: "server" });
    else yield { type: "content", delta: "ok" };
  } };
  const store = new SqliteStore(":memory:");
  const agent = createAgent({
    mechanisms: [feature], turnKinds: { chat: {} }, ...options.manifest,
    modelRetry: options.fallback ? { primaryAttempts: 1, fallbackAttempts: 1, retryDelayMs: 1 } : undefined,
  }, {
    model, store, clock: new SystemClock(),
    fallbackModel: options.fallback ? { async *stream({ messages }) {
      requests.push(messages);
      yield { type: "content", delta: "fallback" };
    } } : undefined,
    onHookError(info) { errors.push(info); throw new Error("observer failed"); },
  });
  cleanup.push(async () => { try { await agent.close(); } finally { store.close(); } });
  async function send(event: Partial<TurnEvent> = {}) {
    const turn = agent.dispatch({
      id: "event", conversation: "demo", turnKind: "chat", by: "user", source: "test",
      input: { text: "hello" }, reply: { to: "inline" }, ...event,
    }, { stream: { includeToolStart: true } });
    const receipts: Extract<TurnChunk, { type: "tool_result" }>[] = [];
    for await (const chunk of turn.stream) if (chunk.type === "tool_result") receipts.push(chunk);
    const outcome = await turn.outcome;
    const history = agent.timeline.list("demo", { kinds: ["tool"] }).map(row => row.message);
    return { outcome, receipts, history };
  }
  return { agent, send, requests, errors, execute, capabilities };
}

it("exports image limits without exposing the validator's mutable allowlist", () => {
  expect([MAX_USER_IMAGES, MAX_TOOL_IMAGES, MAX_IMAGE_BASE64, MAX_TURN_BASE64])
    .toEqual([4, 4, 10 * 1024 ** 2, 20 * 1024 ** 2]);
  expect([...IMAGE_MEDIA_TYPES]).toEqual(["image/png", "image/jpeg", "image/webp"]);
  const types = IMAGE_MEDIA_TYPES as Set<string>;
  types.add("image/new");
  try { expect(() => checkUserParts([{ ...image(), mediaType: "image/new" }], "input")).toThrow(); }
  finally { types.delete("image/new"); }
});

it("counts validated content only and preserves display positions", async () => {
  const { send } = setup([
    { content: [{ type: "text", text: "six" }, ...Array.from({ length: 6 }, () => image())] },
    { content: [invalid] }, { content: [image()] }, { content: "text" },
  ], { batches: [["six", "bad", "one", "none"].map(id => call(id))], vision: false });
  const { receipts, outcome } = await send();
  expect(receipts[0]).toMatchObject({ images: 4, droppedImages: 2, displayParts: ["six", ...Array(6).fill(null)] });
  expect(receipts[1]).toMatchObject({ images: 0, droppedImages: 1, displayParts: [null] });
  expect(receipts[2]).toEqual({ type: "tool_result", call: call("one"), content: "", images: 1, displayParts: [null] });
  expect(receipts[3]).toEqual({ type: "tool_result", call: call("none"), content: "text" });
  expect(outcome).toMatchObject({ kind: "spoke", images: { unsent: expect.arrayContaining([
    { source: "tool", toolCallId: "one", index: 1, reason: "no-vision" },
  ]) } });
});

it("keeps preview indices across invalid entries and the last tool round", async () => {
  const { send, requests } = setup([{ content: "preview", currentTurnImages: [image(), invalid, image("AAAB")], keep: true }],
    { manifest: { maxToolRounds: 1 } });
  const { outcome, history, receipts } = await send();
  expect(outcome).toMatchObject({ kind: "spoke", images: { unsent: [
    { source: "tool", toolCallId: "first", index: 2, reason: "invalid" },
  ] } });
  expect(images(requests[1])).toEqual([image(), image("AAAB")]);
  expect(receipts[0]).toEqual({ type: "tool_result", content: "preview", call: call("first") });
  expect(history[0].content).toBe("preview");
});

it("retains only valid previews requested via offload, including after a text-only request", async () => {
  const s = setup([{ content: "preview", currentTurnImages: [invalid, image()] }], {
    vision: false, manifest: { offload: {} }, batches: [[call("kept", true)]],
  });
  const { outcome, history } = await s.send();
  expect(outcome).toMatchObject({ kind: "spoke", images: { unsent: [
    { source: "tool", toolCallId: "kept", index: 1, reason: "invalid" },
    { source: "tool", toolCallId: "kept", index: 2, reason: "no-vision" },
  ] } });
  expect(images(history)).toEqual([image()]);
  s.capabilities.vision = true;
  await s.send({ id: "next" });
  expect(images(s.requests[2])).toEqual([image()]);
});

it("fits a smaller preview after a skip and remembers images displaced by a later result", async () => {
  const large = image("A".repeat(MAX_IMAGE_BASE64));
  const almost = image("B".repeat(MAX_IMAGE_BASE64 - 4));
  const s = setup([
    { content: "preview", currentTurnImages: [large, almost, image("AAAAAAAA"), image()] },
    { content: [image("BBBB")] },
  ], { batches: [[call("preview")], [call("ordinary")]] });
  const { outcome, history } = await s.send();
  expect(images(s.requests[1]).map(part => part.data?.length)).toEqual([MAX_IMAGE_BASE64, MAX_IMAGE_BASE64 - 4, 4]);
  expect(images(s.requests[2]).map(part => part.data?.length)).toEqual([MAX_IMAGE_BASE64, MAX_IMAGE_BASE64 - 4, 4]);
  expect(images(s.requests[1]).at(-1)).toEqual(image());
  expect(images(s.requests[2]).at(-1)).toEqual(image("BBBB"));
  expect(outcome).toMatchObject({ kind: "spoke", images: { unsent: [
    { source: "tool", toolCallId: "preview", index: 3, reason: "too-large" },
  ] } });
  expect(images(history)).toEqual([image("BBBB")]);
}, 20_000);

it("reports the actual outcome after a failed vision request and text fallback", async () => {
  const s = setup([preview()], { fallback: true });
  const { outcome } = await s.send();
  expect(images(s.requests[1])).toEqual([image()]);
  expect(images(s.requests[2])).toEqual([]);
  expect(s.execute).toHaveBeenCalledTimes(1);
  expect(outcome).toMatchObject({ kind: "spoke", text: "fallback", images: { unsent: [
    { source: "tool", toolCallId: "first", index: 1, reason: "no-vision" },
  ] } });
});

it("excludes previews removed by silent termination and those ignored by the pipeline", async () => {
  const s = setup([
    { ...preview("!"), isError: true }, { ...preview("!"), content: [image()] },
    { ...preview("!"), content: [{ type: "text", text: "ok", note: "note" }] },
    preview("!"), { content: "", end: { kind: "silent" } },
  ], { batches: [[call("error"), call("content"), call("note")], [call("discard"), call("stop")]] });
  const { outcome, history } = await s.send();
  expect(outcome.kind).toBe("silent");
  expect(outcome).not.toHaveProperty("images");
  expect(history).toHaveLength(3);
});

it.each(["labeled", "images-only"] as const)("applies the caller preview policy for %s", async toolImageBatch => {
  const s = setup([preview("!")], { manifest: { images: { toolImageBatch } } });
  const { outcome } = await s.send({ reply: { to: "caller" } });
  expect(outcome.kind).toBe("spoke");
  if (toolImageBatch === "labeled") expect(outcome).not.toHaveProperty("images");
  else expect(outcome).toMatchObject({ images: { unsent: [{ index: 1, reason: "invalid" }] } });
});

it.each(["execute", "confirm"] as const)("reports the original %s exception once and preserves the receipt", async phase => {
  const failure = new Error("tool failure");
  const s = setup([], { tool: { [phase]: () => { throw failure; } } });
  const { outcome, receipts } = await s.send();
  expect(s.errors).toMatchObject([{ at: "tool", hook: "show" }]);
  expect(s.errors[0].error).toBe(failure);
  expect(receipts[0]).toMatchObject({ isError: true, content: failure.message });
  expect(s.requests[1].at(-1)?.content).toBe(failure.message);
  expect(outcome.kind).toBe("spoke");
});

it.each(["execute", "confirm"] as const)("does not report %s exceptions after cancellation", async phase => {
  const controller = new AbortController();
  const s = setup([], { tool: { [phase]: () => { controller.abort(); throw new Error("stopped"); } } });
  expect((await s.send({ signal: controller.signal })).outcome).toMatchObject({ kind: "failed", reason: "cancelled" });
  expect(s.errors).toEqual([]);
});

it.each([undefined, null, "plain text"])("recovers from a non-object result (%s)", async value => {
  const s = setup([value as unknown as ToolResult]);
  const { outcome, receipts } = await s.send();
  expect(outcome.kind).toBe("spoke");
  const content = "Tool show returned an invalid result";
  expect(receipts).toMatchObject([{ isError: true, content }]);
  expect(s.requests[1].at(-1)?.content).toBe(content);
  expect(s.errors).toMatchObject([{ at: "tool", hook: "show", error: expect.any(TypeError) }]);
});

it.each([{}, { content: 5 }])("keeps malformed object content a mechanism failure (%j)", async value => {
  const s = setup([value as unknown as ToolResult]);
  expect((await s.send()).outcome).toMatchObject({ kind: "failed", reason: "mechanism" });
  expect(s.errors).toEqual([]);
});

it("reports a throwing confirmation getter as a recoverable tool error", async () => {
  const failure = new Error("description unavailable");
  const s = setup([], { tool: { confirm: () => ({ get describe(): string { throw failure; } }) } });
  const { outcome, receipts } = await s.send();
  expect(outcome.kind).toBe("spoke");
  expect(receipts).toMatchObject([{ isError: true, content: failure.message }]);
  expect(s.errors).toMatchObject([{ at: "tool", hook: "show" }]);
  expect(s.errors[0].error).toBe(failure);
  expect(s.execute).not.toHaveBeenCalled();
});

it("finishes the auxiliary execution log when a tool returns no object", async () => {
  const s = setup([], {
    batches: [[], [], [call("bad")]],
    manifest: {
      turnKinds: { chat: { layout: { system: ["recap"] } } },
      compress: { automatic: false, thresholdTokens: 100, keepRecentTurns: 1 },
    },
    hooks: [{
      id: "demo.compress", at: "onCompress", kind: "gate", stage: "main",
      async run(ctx) {
        const result = await ctx.run({ turnKind: "chat", tools: ["show"],
          messages: [{ role: "user", content: "summarize" }] });
        return { content: result.content };
      },
    }],
  });
  for (const id of ["one", "two"]) expect((await s.send({ id })).outcome.kind).toBe("spoke");
  const result = await s.agent.compress.now("demo");
  expect(s.agent.compress.executions("demo")).toMatchObject([{
    state: "failed", callId: "bad", toolName: "show", result: { error: "Tool show returned an invalid result" },
  }]);
  expect(result.ok).toBe(true);
  expect(s.errors).toMatchObject([{ at: "tool", hook: "show" }]);
});
