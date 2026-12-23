import { afterEach, expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import {
  checkUserParts, createAgent, defineMechanism, inputDigest, MAX_IMAGE_BASE64, MAX_TURN_BASE64,
  type Agent, type ImagePolicy, type ModelPort, type TurnEvent,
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
}) {
  const agent = createAgent({ images, mechanisms: [notes], turnKinds: { chat: {} } },
    { model, store, clock: new FrozenClock(0) });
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
