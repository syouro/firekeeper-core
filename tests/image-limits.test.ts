import { afterEach, expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import {
  checkUserParts, createAgent, defineMechanism, inputDigest, MAX_IMAGE_BASE64, MAX_TURN_BASE64,
  type Agent, type AgentPlugs, type ImagePolicy, type ModelPort, type TurnEvent,
} from "../src/index.js";

const image = (size = 4) => ({ type: "image" as const, mediaType: "image/png", data: "A".repeat(size) });
const photos = (count: number) => Array.from({ length: count }, () => image());
const input = { text: "inspect", attachments: photos(6) };
const event: TurnEvent = {
  id: "original", conversation: "demo", by: "user", source: "test", turnKind: "chat",
  input, reply: { to: "inline" },
};
const notes = defineMechanism({
  id: "notes",
  mount: ctx => ({
    messageKinds: [{ id: "notes.photo", author: "user", role: "user" }],
    exports: {
      append(content: ReturnType<typeof photos>) {
        return ctx.timeline.append("demo", {
          kind: "notes.photo", content, origin: { by: "user", source: "test" },
        });
      },
    },
  }),
});

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function database() {
  const store = new SqliteStore(":memory:");
  cleanup.push(() => store.close());
  return store;
}
function open(store: SqliteStore, images: ImagePolicy, model: ModelPort = {
  async *stream() { throw new Error("unexpected model request"); },
}, onTurnDiagnostic?: AgentPlugs["onTurnDiagnostic"]) {
  const agent = createAgent({ images, mechanisms: [notes], turnKinds: { chat: {} } },
    { model, store, clock: new FrozenClock(0), onTurnDiagnostic });
  cleanup.push(() => agent.close());
  return agent;
}

it.each(["maxUserImages", "maxToolImages", "maxImageBase64", "maxTurnBase64"])(
  "validates images.%s before starting an agent", key => {
    const store = database();
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "4", null]) {
      expect(() => open(store, { [key]: value })).toThrow("images." + key + " must be a positive safe integer");
    }
  },
);

it.each([
  { maxTurnBase64: MAX_IMAGE_BASE64 - 1 },
  { maxImageBase64: MAX_TURN_BASE64 + 1 },
  { maxTurnBase64: 4, maxImageBase64: 8 },
])("checks the effective pair of limits after filling defaults (%j)", limits => {
  const store = database();
  const message = /maxTurnBase64.*maxImageBase64.*both limits/;
  expect(() => open(store, limits)).toThrow(message);
  expect(() => checkUserParts([], "input", undefined, limits)).toThrow(message);
  expect(() => inputDigest(input, limits)).toThrow(message);
});

it("allows any safe integer and preserves digests for inputs valid under both policies", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const limits = { maxImageBase64: max, maxTurnBase64: max, maxUserImages: max, maxToolImages: max };
  open(database(), limits);
  const small = { text: "ok", attachments: photos(1) };
  expect(inputDigest(small, limits)).toBe(inputDigest(small));
  expect(() => inputDigest(input)).toThrow("at most 4 images");
  expect(checkUserParts(input.attachments, "test", undefined, { maxUserImages: 6 })).toHaveLength(6);
});

it("raises both character limits beyond the defaults without changing the default validators", () => {
  const size = MAX_IMAGE_BASE64 + 4;
  const part = image(size);
  expect(() => checkUserParts([part], "test")).toThrow(String(MAX_IMAGE_BASE64));
  expect(() => checkUserParts([part, part], "test", undefined, { maxImageBase64: size }))
    .toThrow(String(MAX_TURN_BASE64));
  const budget = { used: 0, exhausted: false };
  checkUserParts([part, part], "test", budget, { maxImageBase64: size, maxTurnBase64: size * 2 });
  expect(budget.used).toBe(size * 2);
}, 20_000);

it.each([
  [{ maxUserImages: 2 }, photos(3), "at most 2 images"],
  [{ maxImageBase64: 4 }, [image(8)], "per-image limit of 4 base64 characters"],
  [{ maxTurnBase64: 12, maxImageBase64: 8 }, [image(8), image(8)], "exceed 12 base64 characters"],
] as const)("applies tighter limits to dispatch, preflight and mechanism writes (%j)", async (limits, parts, error) => {
  const agent = open(database(), limits);
  const value = { text: "invalid", attachments: [...parts] };
  expect(() => inputDigest(value, limits)).toThrow(error);
  expect(() => checkUserParts(parts, "test", undefined, limits)).toThrow(error);
  expect(await agent.dispatch({ ...event, input: value }).outcome)
    .toMatchObject({ kind: "failed", reason: "invalid", error: expect.stringContaining(error) });
  expect(agent.conversations.get("demo")).toBeUndefined();
  agent.conversations.create("demo");
  expect(() => agent.use(notes).append(value.attachments)).toThrow(error);
  expect(agent.timeline.list("demo")).toEqual([]);
});

it("accepts six images, rechecks stored limits after reopening, retries and appends a custom row", async () => {
  const store = database();
  const limits = { maxUserImages: 6 };
  const first = open(store, limits, { async *stream() { throw new Error("model offline"); } });
  expect(await first.dispatch(event).outcome).toMatchObject({ kind: "failed", reason: "model" });
  expect(store.acceptedInput("demo", "original")?.inputDigest).toBe(inputDigest(input, limits));
  const status = (agent: Agent) => agent.inputRetryStatus("demo", "original", "original", "test", "chat");
  expect(status(first)).toBe("ready");
  await first.close();
  for (const tighter of [{}, { ...limits, maxImageBase64: 3 }, { ...limits, maxImageBase64: 4, maxTurnBase64: 20 }]) {
    const second = open(store, tighter);
    expect(status(second)).toBe("retry_state_changed");
    await second.close();
  }
  let sent = 0;
  const agent = open(store, limits, { capabilities: { vision: true }, async *stream({ messages }) {
    const content = messages.at(-1)?.content;
    if (Array.isArray(content)) sent = content.filter(p => p.type === "image").length;
    yield { type: "content", delta: "done" };
  } });
  expect(status(agent)).toBe("ready");
  const retry = agent.dispatch({ ...event, id: "second" }, { retryOf: event.id });
  expect(await retry.outcome).toMatchObject({ kind: "spoke", acceptedInput: { id: event.id } });
  expect(sent).toBe(6);
  expect(agent.timeline.list("demo", { kinds: ["user"] })).toHaveLength(1);
  expect(agent.use(notes).append(photos(6))).toHaveProperty("id");
  expect(() => agent.use(notes).append(photos(7))).toThrow("at most 6 images");
});

it("persists only explicit limits and resets to the current manifest or built-in defaults", async () => {
  const store = database();
  const first = open(store, { maxUserImages: 5, user: "current-turn", allowGifToolPreview: true });
  const defaults = { maxUserImages: 5, maxToolImages: 4, maxImageBase64: MAX_IMAGE_BASE64, maxTurnBase64: MAX_TURN_BASE64 };
  expect(first.images.settings()).toEqual(defaults);
  const patch = { maxUserImages: 5, maxToolImages: 7 };
  const saved = first.images.configure(patch);
  expect(saved).toEqual({ ...defaults, ...patch });
  saved.maxToolImages = patch.maxToolImages = 1;
  first.images.settings().maxUserImages = 2;
  expect(first.images.settings()).toEqual({ ...defaults, maxToolImages: 7 });
  await first.close();
  expect(() => first.images.configure({ maxUserImages: 1 })).toThrow("closed");
  expect(() => first.images.reset()).toThrow("closed");

  const second = open(store, { maxUserImages: 6, maxImageBase64: 8 });
  expect(second.images.settings()).toEqual({ ...defaults, maxImageBase64: 8, maxToolImages: 7 });
  expect(second.images.reset("maxUserImages")).toEqual({ ...defaults, maxUserImages: 6, maxImageBase64: 8, maxToolImages: 7 });
  expect(second.images.reset()).toEqual({ ...defaults, maxUserImages: 6, maxImageBase64: 8 });
  await second.close();
  expect(open(store, {}).images.settings()).toEqual({ ...defaults, maxUserImages: 4 });
});

it("rejects the whole change on invalid fields, limits or a conflicting single reset", async () => {
  const store = database();
  const defaults = { maxImageBase64: 8, maxTurnBase64: 16 };
  const agent = open(store, defaults);
  const saved = agent.images.configure({ maxImageBase64: 20, maxTurnBase64: 24 });
  for (const patch of [null, [], 42, { tool: "all" }, { maxUserImages: 2, user: "all" },
    { maxToolImages: 1, toolImageBatch: "images-only" }, { maxTurnBase64: 16, maxUserImages: 1 },
    ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "4", null].map(maxToolImages => ({ maxUserImages: 2, maxToolImages }))]) {
    expect(() => agent.images.configure(patch as never)).toThrow();
    expect(agent.images.settings()).toEqual(saved);
  }
  expect(() => agent.images.reset("user" as never)).toThrow("Unknown image limit");
  expect(() => agent.images.reset("maxTurnBase64")).toThrow("both limits");
  await agent.close();
  const second = open(store, defaults);
  expect(second.images.settings()).toEqual(saved);
  second.images.configure({ maxImageBase64: 4, maxTurnBase64: 4 });
  expect(() => second.images.reset("maxImageBase64")).toThrow("both limits");
  expect(second.images.reset()).toMatchObject(defaults);
});

it("falls back to both manifest sizes on conflict without discarding valid count overrides", async () => {
  const store = database();
  const first = open(store, { maxImageBase64: 4, maxTurnBase64: 16 });
  first.images.configure({ maxUserImages: 7, maxTurnBase64: 8 });
  await first.close();
  const second = open(store, { maxImageBase64: 12, maxTurnBase64: 20 });
  expect(second.images.settings()).toEqual({ maxUserImages: 7, maxToolImages: 4, maxImageBase64: 12, maxTurnBase64: 20 });
  await second.close();
  const third = open(store, { maxImageBase64: 4 });
  expect(third.images.settings().maxTurnBase64).toBe(8);
  await third.close();
  const fourth = open(store, {});
  fourth.images.configure({ maxToolImages: 6 });
  await fourth.close();
  expect(open(store, { maxImageBase64: 4 }).images.settings())
    .toMatchObject({ maxUserImages: 7, maxToolImages: 6, maxTurnBase64: MAX_TURN_BASE64 });
});

it("ignores corrupt stored settings without relaxing validation of new settings", () => {
  const store = database();
  const key = { owner: "kernel", key: "images" };
  store.writeKv("agent", key, "{", 0);
  const agent = open(store, {});
  expect(agent.images.settings().maxUserImages).toBe(4);
  store.writeKv("agent", key, JSON.stringify({ maxUserImages: 7, maxToolImages: -2, maxImageBase64: 12, maxTurnBase64: 4 }), 0);
  expect(agent.images.settings()).toEqual({
    maxUserImages: 7, maxToolImages: 4, maxImageBase64: MAX_IMAGE_BASE64, maxTurnBase64: MAX_TURN_BASE64,
  });
  expect(() => agent.images.configure({ maxToolImages: -2 })).toThrow("positive safe integer");
});

it("takes the snapshot before the start observer and preserves it through input validation", async () => {
  const agent: Agent = open(database(), { maxUserImages: 6 }, {
    async *stream() { yield { type: "content", delta: "ok" }; },
  }, info => {
    if (info.phase === "started") agent.images.configure({ maxUserImages: 2 });
  });
  expect((await agent.dispatch(event).outcome).kind).toBe("spoke");
  expect(await agent.dispatch({ ...event, id: "next" }).outcome).toMatchObject({ kind: "failed", reason: "invalid" });
});

it("uses limits at dequeue time and reads the current limits for independent timeline writes", async () => {
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const running = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  const agent = open(database(), {}, { capabilities: { vision: true }, async *stream() {
    if (++calls === 1) { started(); await wait; }
    yield { type: "content", delta: "done" };
  } });
  const first = agent.dispatch({ ...event, id: "block", input: { text: "hold" } });
  await running;
  const queued = agent.dispatch(event);
  try {
    agent.images.configure({ maxUserImages: 6 });
    expect((await agent.dispatch({ ...event, conversation: "parallel" }).outcome).kind).toBe("spoke");
  } finally { release(); }
  expect((await first.outcome).kind).toBe("spoke");
  expect((await queued.outcome).kind).toBe("spoke");
  const saved = agent.use(notes).append(photos(6));
  agent.images.configure({ maxUserImages: 2 });
  expect(() => agent.use(notes).append(photos(3))).toThrow("at most 2 images");
  expect(await agent.dispatch({ ...event, id: "too-many" }).outcome).toMatchObject({ kind: "failed", reason: "invalid" });
  expect("id" in saved && agent.timeline.get("demo", saved.id)?.message.content).toEqual(photos(6));
  expect(calls).toBe(3);
});

it("checks retry limits live, preserving the accepted input and its digest until limits allow a retry", async () => {
  const store = database();
  let fail = true;
  const agent = open(store, {}, { capabilities: { vision: true }, async *stream() {
    if (fail) throw new Error("offline");
    yield { type: "content", delta: "done" };
  } });
  const limits = agent.images.configure({ maxUserImages: 6 });
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "failed", reason: "model" });
  const row = store.acceptedInput("demo", event.id);
  expect(row?.inputDigest).toBe(inputDigest(input, limits));
  const status = () => agent.inputRetryStatus("demo", event.id, event.id, "test", "chat");
  expect(status()).toBe("ready");
  const retry = (id: string) => agent.dispatch({ ...event, id }, { retryOf: event.id }).outcome;
  const pending = retry("blocked");
  agent.images.reset();
  expect(status()).toBe("retry_state_changed");
  expect(await pending).toMatchObject({ kind: "failed", reason: "invalid" });
  expect(store.acceptedInput("demo", event.id)).toEqual(row);
  agent.images.configure({ maxUserImages: 7 });
  expect(status()).toBe("ready");
  expect(inputDigest(input, agent.images.settings())).toBe(row?.inputDigest);
  fail = false;
  expect(await retry("allowed")).toMatchObject({ kind: "spoke", acceptedInput: { id: event.id } });
  expect(agent.timeline.list("demo", { kinds: ["user"] })).toHaveLength(1);
});
