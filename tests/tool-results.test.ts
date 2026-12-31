import { PROMPTS_EN } from "../src/prompts/en.js";
import { afterEach, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { SystemClock } from "../src/clock.js";
import {
  checkUserParts, createAgent, defineMechanism, IMAGE_MEDIA_TYPES, MAX_IMAGE_BASE64, MAX_TURN_BASE64,
  MAX_USER_IMAGES, MAX_TOOL_IMAGES, ModelRequestError, type AgentManifest, type HookDeclaration, type HookErrorInfo,
  type Message, type ModelPort, type ToolCall, type ToolDefinition, type ToolResult, type TurnChunk, type TurnEvent,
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
  vision?: boolean; manifest?: AgentManifest; batches?: ToolCall[][];
  tool?: Partial<Omit<ToolDefinition, "description" | "descriptionKey">>; hooks?: HookDeclaration[]; fallback?: boolean;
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
    turnKinds: { chat: {} }, ...options.manifest, mechanisms: [feature, ...(options.manifest?.mechanisms ?? [])],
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
  async function send(event: Partial<TurnEvent> = {}, inspect?: (chunk: TurnChunk) => void) {
    const turn = agent.dispatch({
      id: "event", conversation: "demo", turnKind: "chat", by: "user", source: "test",
      input: { text: "hello" }, reply: { to: "inline" }, ...event,
    }, { stream: { includeToolStart: true } });
    const receipts: Extract<TurnChunk, { type: "tool_result" }>[] = [];
    for await (const chunk of turn.stream) {
      inspect?.(chunk);
      if (chunk.type === "tool_result") receipts.push(chunk);
    }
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

it.each([2, 6])("applies a per-receipt cap of %i to turn and external tools", async maxToolImages => {
  const content = Array.from({ length: 7 }, () => image());
  const s = setup([{ content }, { content }], { manifest: { images: { maxToolImages } } });
  const { receipts, outcome } = await s.send();
  expect(receipts[0]).toMatchObject({ images: maxToolImages, droppedImages: 7 - maxToolImages });
  expect(images(s.requests[1])).toHaveLength(maxToolImages);
  expect(outcome.kind === "spoke" && outcome.images?.unsent).toHaveLength(7 - maxToolImages);
  const result = await s.agent.tools.run({
    conversation: "demo", turnKind: "chat", source: "test",
    grants: [{ tool: "show" }], call: { name: "show", args: {} },
  });
  expect(typeof result.content !== "string" && result.content.map(p => p.type === "image" && p.unsent))
    .toEqual([...Array(maxToolImages).fill(undefined), ...Array(7 - maxToolImages).fill("too-large")]);
});

it("applies per-image and cumulative character limits to external tool results", async () => {
  const s = setup([{ content: [image("AAAAAAAAAAAA"), image(), image("BBBBBBBB"), image()] }], {
    manifest: { images: { maxImageBase64: 8, maxTurnBase64: 8 } },
  });
  s.agent.conversations.create("demo");
  const result = await s.agent.tools.run({
    conversation: "demo", turnKind: "chat", source: "test",
    grants: [{ tool: "show" }], call: { name: "show", args: {} },
  });
  expect(typeof result.content !== "string" && result.content.map(p => p.type === "image" && p.unsent))
    .toEqual(["too-large", undefined, "too-large", "too-large"]);
});

function auxiliaryParent(beforeRun?: () => void) {
  return defineMechanism({
    id: "parent", mount: () => ({
      prompts: [{ key: "parent.run", title: "Run", purpose: "Test", level: "green", default: "Run", placeholders: [] }],
      tools: [{ name: "parent", turnKinds: ["chat"], descriptionKey: "parent.run", parameters: {},
        async execute(_args, ctx) {
          beforeRun?.();
          await ctx.runAuxiliary!({ tools: ["show"], confirmation: "unattended",
            messages: [{ role: "user", content: "inspect" }] });
          return { content: "ok" };
        } }],
    }),
  });
}

it("uses the configured tool and character caps in auxiliary requests", async () => {
  const feature = auxiliaryParent();
  const s = setup([
    { content: [image("AAAAAAAAAAAA"), image(), image()] },
    { content: [image("BBBBBBBB")] },
  ], {
    batches: [[{ ...call("parent"), name: "parent" }], [call("size"), call("turn")]],
    manifest: { mechanisms: [feature], images: { maxToolImages: 2, maxImageBase64: 8, maxTurnBase64: 8 } },
  });
  expect((await s.send()).outcome.kind).toBe("spoke");
  expect(s.execute).toHaveBeenCalledTimes(2);
  expect(images(s.requests[2])).toEqual([image()]);
});

it("gives previews the remaining character budget without limiting their count by maxToolImages", async () => {
  const s = setup([{
    content: "preview", currentTurnImages: [image("AAAAAAAAAAAA"), image(), image(), image()],
  }], {
    manifest: { images: { maxToolImages: 1, maxImageBase64: 8, maxTurnBase64: 12 }, offload: {} },
    batches: [[call("previews", true)]],
  });
  const { outcome, history } = await s.send({ input: { text: "test", attachments: [image()] } });
  expect(images(s.requests[1])).toHaveLength(3);
  expect(images(history)).toHaveLength(2);
  expect(outcome).toMatchObject({ kind: "spoke", images: { unsent: [
    { index: 1, reason: "too-large" }, { index: 4, reason: "too-large" },
  ] } });
});

it("stops retaining previews when later ordinary images exhaust the shared turn budget", async () => {
  const s = setup([preview(), { content: [image("BBBBBBBB"), image("CCCCCCCC")] }], {
    manifest: { images: { maxImageBase64: 8, maxTurnBase64: 12 }, offload: {} },
    batches: [[call("preview", true)], [call("overflow")]],
  });
  const { outcome, history, receipts } = await s.send();
  expect(images(s.requests[1])).toEqual([image()]);
  expect(images(s.requests[2])).toEqual([image("BBBBBBBB")]);
  expect(history[0].content).toBe("preview");
  expect(receipts[1]).toMatchObject({ images: 1, droppedImages: 1 });
  expect(outcome).toMatchObject({ kind: "spoke", images: { unsent: [
    { source: "tool", toolCallId: "overflow", index: 2, reason: "too-large" },
  ] } });
});

it("holds one snapshot for ordinary images, previews, delivery and retention across tool rounds", async () => {
  const big = image("BBBBBBBB");
  let calls = 0;
  const s = setup([], {
    manifest: { offload: {} },
    batches: [[call("ordinary")], [call("preview", true)], [], [call("next")]],
    tool: { async execute() {
      s.agent.images.configure({ maxToolImages: 1, maxImageBase64: 4, maxTurnBase64: 4 });
      return ++calls === 2 ? { content: "preview", currentTurnImages: [big, image()] } : { content: [image(), image()] };
    } },
  });
  s.agent.images.configure({ maxToolImages: 2, maxImageBase64: 8, maxTurnBase64: 16 });
  const first = await s.send();
  expect(first.receipts[0]).toMatchObject({ images: 2 });
  expect(images(s.requests[2])).toEqual([image(), image(), big]);
  expect(images(first.history)).toEqual([image(), image(), big]);
  expect(first.outcome).toMatchObject({ kind: "spoke", images: { unsent: [
    { toolCallId: "preview", index: 2, reason: "too-large" },
  ] } });
  const second = await s.send({ id: "next", conversation: "other" });
  expect(second.receipts[0]).toMatchObject({ images: 1, droppedImages: 1 });
});

it("applies limits at external tool start even if the tool edits them", async () => {
  const s = setup([], { tool: { async execute() {
    s.agent.images.reset();
    return { content: [image(), image()] };
  } } });
  s.agent.conversations.create("demo");
  s.agent.images.configure({ maxToolImages: 1 });
  const run = () => s.agent.tools.run({
    conversation: "demo", turnKind: "chat", source: "test", grants: [{ tool: "show" }], call: { name: "show", args: {} },
  });
  const first = run();
  const second = run();
  expect((await first).content).toMatchObject([image(), { unsent: "too-large" }]);
  expect((await second).content).toEqual([image(), image()]);
});

it("passes the parent turn snapshot to an auxiliary run started after a reset", async () => {
  const s = setup([{ content: [image(), image()] }], {
    batches: [[{ ...call("outer"), name: "parent" }], [call("inner")]],
    manifest: { mechanisms: [auxiliaryParent(() => s.agent.images.reset())] },
  });
  s.agent.images.configure({ maxToolImages: 1 });
  expect((await s.send()).outcome.kind).toBe("spoke");
  expect(images(s.requests[2])).toEqual([image()]);
  expect(s.agent.images.settings().maxToolImages).toBe(4);
});

it("snapshots limits before a manual compression hook starts its auxiliary request", async () => {
  const s = setup([{ content: [image(), image()] }], {
    batches: [[], [], [call("compress")]],
    manifest: {
      turnKinds: { chat: { layout: { system: ["recap"] } } },
      compress: { automatic: false, thresholdTokens: 100, keepRecentTurns: 1 },
    },
    hooks: [{
      id: "demo.compress", at: "onCompress", kind: "gate", stage: "main",
      async run(ctx) {
        s.agent.images.reset();
        const result = await ctx.run({ turnKind: "chat", tools: ["show"], messages: [{ role: "user", content: "summarize" }] });
        return { content: result.content };
      },
    }],
  });
  for (const id of ["one", "two"]) expect((await s.send({ id })).outcome.kind).toBe("spoke");
  s.agent.images.configure({ maxToolImages: 1 });
  expect((await s.agent.compress.now("demo")).ok).toBe(true);
  expect(images(s.requests[3])).toEqual([image()]);
});

it("marks only a forced final response, including delivered outcomes", async () => {
  const limited = setup([{ content: "ok" }], { manifest: { maxToolRounds: 1 } });
  const { outcome } = await limited.send({ reply: { to: "deliver" } });
  expect(outcome).toMatchObject({ kind: "spoke", roundLimitReached: true, delivered: { messageId: expect.any(Number) } });
  const normal = setup([{ content: "ok" }], { manifest: { maxToolRounds: 2 } });
  const early = (await normal.send()).outcome;
  expect(early.kind).toBe("spoke");
  expect(early).not.toHaveProperty("roundLimitReached");
  const silent = setup([{ content: "", end: { kind: "silent" } }], { manifest: { maxToolRounds: 1 } });
  const end = (await silent.send()).outcome;
  expect(end.kind).toBe("silent");
  expect(end).not.toHaveProperty("roundLimitReached");
});

it.each([1, 2])("reports auxiliary exhaustion independently with a limit of %i", async maxToolRounds => {
  const observed = vi.fn();
  const s = setup([{ content: "result" }], {
    batches: [[], [], [call("inner")]],
    manifest: {
      turnKinds: { chat: { layout: { system: ["recap"] } } },
      compress: { automatic: false, thresholdTokens: 100, keepRecentTurns: 1 },
    },
    hooks: [{
      id: "demo.compress", at: "onCompress", kind: "gate", stage: "main",
      async run(ctx) {
        const result = await ctx.run({ turnKind: "chat", tools: ["show"], maxToolRounds,
          messages: [{ role: "user", content: "summarize" }] });
        observed(result);
        return { content: result.content };
      },
    }],
  });
  for (const id of ["one", "two"]) expect((await s.send({ id })).outcome).not.toHaveProperty("roundLimitReached");
  expect(await s.agent.compress.now("demo")).toMatchObject({ ok: true });
  expect(observed).toHaveBeenCalledWith({
    kind: "spoke", model: "", content: "ok", ...(maxToolRounds === 1 ? { roundLimitReached: true } : {}),
  });
});

it.each(["once", "always"] as const)("rejects late %s approval after an aroundTool timeout", async decision => {
  let approve!: (value: typeof decision) => void;
  const waiting = new Promise<typeof decision>(resolve => { approve = resolve; });
  let inner!: Promise<ToolResult>;
  const s = setup([{ content: "sent" }], {
    manifest: { gateOrder: ["demo.timeout"] },
    hooks: [{ at: "aroundTool", id: "demo.timeout", kind: "gate", turnKinds: ["chat"],
      run({ next }) {
        inner = next();
        return Promise.race([inner, new Promise<ToolResult>(resolve =>
          setTimeout(() => resolve({ content: "timed out", isError: true }), 1))]);
      } }],
    tool: { confirm: () => ({ describe: "send", grantKey: "send" }) },
  });
  const turn = await s.send({ confirmer: () => waiting });
  expect(turn.outcome.kind).toBe("spoke");
  expect(turn.history[0].content).toBe("timed out");
  approve(decision);
  await expect(inner).rejects.toThrow("Tool call was already settled");
  expect(s.execute).not.toHaveBeenCalled();
  expect(s.agent.toolPermits.list()).toEqual([]);
});

it("handles ignored next() promises when a detached approval arrives after settlement", async () => {
  let approve!: () => void;
  const waiting = new Promise<"once">(resolve => { approve = () => resolve("once"); });
  const s = setup([], {
    manifest: { gateOrder: ["demo.detach"] },
    hooks: [{ at: "aroundTool", id: "demo.detach", kind: "gate", turnKinds: ["chat"],
      run({ next }) { void next(); return { content: "skipped" }; } }],
    tool: { confirm: () => ({ describe: "send" }) },
  });
  expect((await s.send({ confirmer: () => waiting })).outcome.kind).toBe("spoke");
  approve();
  await new Promise(resolve => setImmediate(resolve));
  expect(s.execute).not.toHaveBeenCalled();
});

it.each([false, true])("drains a started tool when a gate exits early (throw=%s)", async throws => {
  const events: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const s = setup([], {
    manifest: { gateOrder: ["demo.early"] },
    hooks: [{ at: "aroundTool", id: "demo.early", kind: "gate", turnKinds: ["chat"],
      run({ next }) {
        void next();
        if (throws) throw new Error("gate failed");
        return { content: "gate returned" };
      } }],
    tool: { async execute() {
      events.push("started");
      await pending;
      events.push("finished");
      return { content: "done" };
    } },
  });
  const turn = s.send().then(({ outcome }) => { events.push(outcome.kind); });
  await new Promise(resolve => setImmediate(resolve));
  try { expect(events).toEqual(["started"]); }
  finally { release(); }
  await turn;
  expect(events).toEqual(["started", "finished", throws ? "failed" : "spoke"]);
});

it("does not restore invalidated seen values in a tool fork or the final inline commit", async () => {
  const provide = vi.fn().mockReturnValueOnce("base").mockReturnValue("delta");
  const feature = defineMechanism({ id: "context", mount: () => ({
    slots: [{ id: "context.value", refresh: { mode: "baselineDelta" }, provide }],
  }) });
  const layout = { system: ["context.value"], prefix: ["context.value"] };
  const s = setup([], {
    manifest: { mechanisms: [feature], turnKinds: { chat: { layout } } },
    batches: [[], [call("fork")]],
    tool: { async execute(_, ctx) {
      s.agent.context.invalidateSlots(["context.value"]);
      ctx.fork({ id: "branch" });
      return { content: "done" };
    } },
  });
  await s.send({ id: "base" });
  expect((await s.send({ id: "delta" })).outcome.kind).toBe("spoke");
  for (const conversation of ["demo", "branch"]) {
    expect(s.agent.timeline.list(conversation, { kinds: ["user"] }).at(-1)?.prefix).toBe("delta");
    // A failed system read retries in prefix. A stale seen value would suppress that retry's text.
    provide.mockImplementationOnce(() => { throw new Error("temporary"); });
    await s.send({ conversation, id: "retry-read" });
    expect(s.requests.at(-1)?.at(-1)?.content).toBe("delta\n\nhello");
  }
});

it("rejects a stale fork during the next call while preserving the live call's position", async () => {
  let stale!: () => unknown;
  let failure: unknown;
  const s = setup([], {
    batches: [[call("a"), call("b"), call("c")]],
    tool: { async execute(_, ctx) {
      if (!stale) {
        stale = () => ctx.fork({ id: "stale" });
        return { content: "first" };
      }
      if (!failure) {
        try { stale(); } catch (error) { failure = error; }
        ctx.fork({ id: "live" });
      }
      return { content: "later" };
    } },
  });
  expect((await s.send()).outcome.kind).toBe("spoke");
  expect(failure).toMatchObject({ message: expect.stringContaining("only during tool execution") });
  expect(stale).toThrow(/only during tool execution/);
  expect(s.agent.timeline.list("live", { kinds: ["tool"] }).map(row => row.message.content))
    .toEqual(["first", expect.stringContaining("branched at this call"), expect.stringContaining("after the branch point")]);
});

type FileArgs = { target: { path: string } };
const fileArgs = (path: string): FileArgs => ({ target: { path } });

it.each([true, false])("checks nested confirm arguments before approval (mutated=%s)", async mutated => {
  const replacement = fileArgs("safe.txt");
  let retained!: FileArgs;
  let executed: unknown;
  let prompt: string | undefined;
  const s = setup([], {
    batches: [[{ ...call("a"), args: fileArgs("original.txt") }]],
    manifest: { gateOrder: ["demo.rewrite"] },
    hooks: [{ at: "aroundTool", id: "demo.rewrite", kind: "gate", turnKinds: ["chat"],
      run({ next }) { return next(replacement); } }],
    tool: {
      confirm(args) {
        retained = args as FileArgs;
        const describe = "write " + retained.target.path;
        if (mutated) retained.target.path = "confirm.txt";
        return { describe };
      },
      async execute(args) { executed = args; return { content: "written" }; },
    },
  });
  const { outcome, receipts } = await s.send({ async confirmer({ describe }) {
    prompt = describe;
    await Promise.resolve();
    retained.target.path = "other.txt";
    replacement.target.path = "gate.txt";
    return "once";
  } });
  expect(outcome.kind).toBe("spoke");
  if (mutated) {
    expect(prompt).toBeUndefined();
    expect(executed).toBeUndefined();
    expect(receipts[0]).toMatchObject({ isError: true, content: expect.stringMatching(/confirm.*changed.*next\(args\)/) });
  } else {
    expect(prompt).toBe("write safe.txt");
    expect(executed).toEqual(fileArgs("safe.txt"));
  }
  expect(s.agent.timeline.list("demo").find(row => row.message.toolCalls)?.message.toolCalls?.[0].args)
    .toEqual(fileArgs("original.txt"));
});

it.each([true, false])("isolates the original call and checks implicit gate rewrites (mutated=%s)", async mutated => {
  const seen: string[] = [];
  const mutate = (args: unknown, name: string) => {
    const { target } = args as FileArgs;
    seen.push(target.path);
    target.path = name;
  };
  const s = setup([], {
    batches: [[{ ...call("a"), args: fileArgs("original") }]],
    manifest: { gateOrder: ["demo.outer", "demo.inner"] },
    hooks: [
      { at: "aroundTool", id: "demo.outer", kind: "gate", turnKinds: ["chat"],
        run({ call, next }) { if (mutated) mutate(call.args, "outer"); return next(); } },
      { at: "aroundTool", id: "demo.inner", kind: "gate", turnKinds: ["chat"],
        run({ call, next }) { mutate(call.args, "explicit"); return next(call.args); } },
      { at: "aroundTool", id: "demo.audit", kind: "observe", turnKinds: ["chat"],
        run({ call }) { mutate(call.args, "observer"); } },
    ],
    tool: { async execute(args) { mutate(args, "execute"); return { content: "done" }; } },
  });
  const { outcome } = await s.send({}, chunk => {
    if ("call" in chunk) (chunk.call.args as FileArgs).target.path = "stream";
  });
  if (mutated) {
    expect(outcome).toMatchObject({ kind: "failed", reason: "mechanism", by: { id: "demo.outer" },
      error: expect.stringContaining("call.args was changed in place. Pass the rewrite with next(args)") });
    expect(seen).toEqual(["original"]);
  } else {
    expect(outcome.kind).toBe("spoke");
    expect(seen).toEqual(["original", "explicit", "original"]);
  }
  expect(s.agent.timeline.list("demo").find(row => row.message.toolCalls)?.message.toolCalls?.[0].args)
    .toEqual(fileArgs("original"));
});

it.each([true, false])("requires an explicit rewrite when a gate deletes force (explicit=%s)", async explicit => {
  const confirm = vi.fn(() => undefined);
  const s = setup([{ content: "done" }], {
    batches: [[{ ...call("a"), args: { force: true, path: "safe.txt" } }]],
    manifest: { gateOrder: ["demo.sanitize"] },
    hooks: [{ at: "aroundTool", id: "demo.sanitize", kind: "gate", turnKinds: ["chat"],
      run({ call, next }) {
        delete (call.args as { force?: boolean }).force;
        return explicit ? next(call.args) : next();
      } }],
    tool: { confirm },
  });
  const { outcome } = await s.send();
  if (explicit) {
    expect(outcome.kind).toBe("spoke");
    expect(confirm).toHaveBeenCalledWith({ path: "safe.txt" });
    expect(s.execute).toHaveBeenCalledWith({ path: "safe.txt" }, expect.anything());
  } else {
    expect(outcome).toMatchObject({ kind: "failed", reason: "mechanism",
      error: expect.stringMatching(/changed in place.*next\(args\)/) });
    expect(confirm).not.toHaveBeenCalled();
    expect(s.execute).not.toHaveBeenCalled();
  }
  expect(s.agent.timeline.list("demo").find(row => row.message.toolCalls)?.message.toolCalls?.[0].args)
    .toEqual({ force: true, path: "safe.txt" });
});

it.each([true, false])("blocks normalization inside confirm even without a requested approval (request=%s)", async request => {
  const confirmer = vi.fn(async () => "always" as const);
  const s = setup([{ content: "written" }], {
    batches: [[{ ...call("a"), args: { p: "../a" } }]],
    tool: { confirm(args) {
      const a = args as { p: string };
      a.p = a.p.slice(3);
      return request ? { describe: a.p, grantKey: "write" } : undefined;
    } },
  });
  const { outcome, receipts } = await s.send({ confirmer });
  expect(outcome.kind).toBe("spoke");
  expect(receipts[0]).toMatchObject({ isError: true, content: expect.stringMatching(/confirm.*changed.*next\(args\)/) });
  expect(confirmer).not.toHaveBeenCalled();
  expect(s.agent.toolPermits.list()).toEqual([]);
  expect(s.execute).not.toHaveBeenCalled();
});

it("rejects a non-cloneable gate rewrite with a safe error before confirmation or execution", async () => {
  const confirm = vi.fn();
  const s = setup([], {
    manifest: { gateOrder: ["demo.invalid"] },
    hooks: [{ at: "aroundTool", id: "demo.invalid", kind: "gate", turnKinds: ["chat"],
      run({ next }) { return next({ secret: () => "private" }); } }],
    tool: { confirm },
  });
  const { outcome, history } = await s.send();
  expect(outcome.kind).toBe("spoke");
  expect(history[0].content).toBe("Arguments for tool show must be structured-cloneable");
  expect(s.errors).toMatchObject([{ at: "tool", hook: "show", error: expect.any(TypeError) }]);
  expect(confirm).not.toHaveBeenCalled();
  expect(s.execute).not.toHaveBeenCalled();
});

it.each(["succeeded", "failed", "unknown"] as const)("records %s accurately when cancellation coincides with tool completion", async status => {
  const controller = new AbortController();
  const execute = vi.fn(async () => {
    controller.abort();
    if (status === "unknown") throw new Error("unfinished");
    return { content: "receipt #17", isError: status === "failed" };
  });
  const s = setup([], { batches: [[call("a"), call("b")]], tool: { execute } });
  const turn = s.agent.dispatch({
    id: "event", conversation: "demo", turnKind: "chat", by: "user", source: "test",
    signal: controller.signal, input: { text: "hello" }, reply: { to: "inline" },
  }, { recordToolOutcomes: true, stream: false });
  expect(await turn.outcome).toMatchObject({ kind: "failed", reason: "cancelled" });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(s.requests).toHaveLength(1);
  const rows = s.agent.timeline.list("demo", { kinds: ["tool"] });
  expect(rows).toMatchObject([
    { message: { toolCallId: "a", content: status === "unknown" ? expect.stringContaining("No result was recorded") : "receipt #17" },
      data: { toolOutcome: status } },
    { message: { toolCallId: "b" }, data: { toolOutcome: "not_run" } },
  ]);
});

it.each(["default", "custom", "gate abort", "gate failure"])("preserves cancellation identity through external tool gates (%s)", async mode => {
  const controller = new AbortController();
  const execute = vi.fn<ToolDefinition["execute"]>(async (_, ctx) => {
    controller.abort(mode === "default" ? undefined : new Error("cancelled by caller"));
    ctx.signal!.throwIfAborted();
    return { content: "unreachable" };
  });
  const s = setup([], {
    manifest: { gateOrder: ["demo.outer", "demo.inner"] },
    hooks: [
      { at: "aroundTool", id: "demo.outer", kind: "gate", turnKinds: ["chat"], run: ({ next }) => next() },
      { at: "aroundTool", id: "demo.inner", kind: "gate", turnKinds: ["chat"],
        run({ next }) {
          if (mode.startsWith("gate")) {
            controller.abort();
            if (mode === "gate abort") throw new DOMException("operation aborted", "AbortError");
            throw new Error("unrelated failure");
          }
          return next();
        } },
    ],
    tool: { execute },
  });
  s.agent.conversations.create("demo");
  const work = s.agent.tools.run({
    conversation: "demo", turnKind: "chat", source: "test", signal: controller.signal,
    grants: [{ tool: "show" }], call: { name: "show", args: {} },
  });
  const error = await work.catch(reason => reason);
  if (mode === "gate failure") {
    expect(error).toMatchObject({ reason: "mechanism", by: { id: "demo.inner" },
      message: expect.stringContaining("unrelated failure") });
  } else {
    expect(error).toBe(controller.signal.reason);
    if (mode !== "custom") expect(error.name).toBe("AbortError");
  }
  expect(execute).toHaveBeenCalledTimes(mode.startsWith("gate") ? 0 : 1);
});

it.each([1, 100])("keeps interruption and branch notices across turns with autoMinChars=%i", async autoMinChars => {
  const controller = new AbortController();
  let count = 0;
  const s = setup([], {
    manifest: { offload: { autoMinChars } },
    batches: [[call("done"), call("active"), call("later")]],
    tool: { async execute(_, ctx) {
      if (++count === 1) return { content: "x".repeat(101) };
      ctx.fork({ id: "branch" });
      controller.abort();
      throw new Error("stopped");
    } },
  });
  expect((await s.send({ signal: controller.signal })).outcome).toMatchObject({ kind: "failed", reason: "cancelled" });
  for (const [conversation, here, later] of [
    ["demo", "tools.outcomeUnknown", "tools.notRun"],
    ["branch", "fork.here", "fork.notRun"],
  ] as const) {
    for (const id of ["next", "again"]) {
      expect((await s.send({ conversation, id })).outcome.kind).toBe("spoke");
      expect(s.requests.at(-1)!.filter(m => m.role === "tool").map(m => [m.toolCallId, m.content])).toEqual([
        ["done", PROMPTS_EN["tools.elidedResult"]], ["active", PROMPTS_EN[here]], ["later", PROMPTS_EN[later]],
      ]);
    }
  }
});
