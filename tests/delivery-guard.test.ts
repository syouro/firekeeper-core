import { expect, it, vi } from "vitest";
import type { DeliverGuard } from "../src/index.js";
import { historyFixture, refs, row } from "./history-fixture.js";

const local = { since: "wake", scope: "conversation" } as const;
const post = { id: "wake", by: "self", source: "test", conversation: "c", content: "notice" } as const;

function fixture() {
  const onDelivered = vi.fn();
  const { agent, store, send } = historyFixture({}, { onDelivered });
  const deliver = async (to: "post" | "record" | "deliver", guard: DeliverGuard, onceKey?: string) => {
    if (to === "post") return agent.delivery.post({ ...post, guard, onceKey });
    const result = await agent.dispatch({ ...post, input: { text: "wake" }, turnKind: "chat",
      reply: to === "record" ? { to, kind: "assistant", guard, onceKey } : { to, guard, onceKey },
    }).outcome;
    if (result.kind !== "spoke") throw new Error(JSON.stringify(result));
    return result.delivered;
  };
  return { agent, store, send, deliver, onDelivered };
}

it.each(["deliver", "record", "post"] as const)("scopes %s to the target conversation and retains the global guard", async to => {
  const { store, deliver, onDelivered } = fixture();
  store.ensureConversation("group", 0);
  const scoped = deliver(to, local);
  const global = deliver(to, "since-wake");
  store.insertMessages("group", [row("bystander")], 0);
  expect(await scoped).toMatchObject({ messageId: expect.any(Number) });
  expect(await global).toEqual({ dropped: "stale" });
  expect(onDelivered).toHaveBeenCalledTimes(to === "record" ? 0 : 1);
});

it.each(["deliver", "record", "post"] as const)("captures %s before a queued same-ms local input commits", async to => {
  const { store, send, deliver, onDelivered } = fixture();
  store.insertMessages("c", [row("previous")], 0);
  const input = send("queued");
  const result = deliver(to, local);
  await input;
  expect(await result).toEqual({ dropped: "stale" });
  expect(onDelivered).not.toHaveBeenCalled();
  expect(await deliver(to, local)).toMatchObject({ messageId: expect.any(Number) });
});

it("counts registered user-authored rows and gives duplicates precedence over stale posts", async () => {
  const { store, deliver, onDelivered } = fixture();
  const first = deliver("post", "none", "once");
  const duplicate = deliver("post", local, "once");
  const stale = deliver("post", local);
  const timestamp = deliver("post", { userSpokeSince: 0 });
  store.insertMessages("c", [row("waiting", "e", "refs.wait")], 0);
  expect(await first).toHaveProperty("messageId");
  expect(await duplicate).toEqual({ dropped: "duplicate" });
  expect(await stale).toEqual({ dropped: "stale" });
  expect(await timestamp).toHaveProperty("messageId");
  expect(onDelivered).toHaveBeenCalledTimes(2);
});

it("binds direct posts to their original conversation", async () => {
  const { agent } = fixture();
  const item = { ...post, conversation: "c", guard: local };
  const pending = agent.delivery.post(item);
  item.conversation = "another";
  expect(await pending).toHaveProperty("messageId");
  expect(agent.timeline.list("c")).toHaveLength(1);
  expect(agent.conversations.get("another")).toBeUndefined();
});

it("shares onceKey across conversations and all write paths until the owning conversation is deleted", async () => {
  const { agent, requests } = historyFixture();
  const onceKey = "shared";
  const append = () => agent.use(refs).append("c", {
    kind: "refs.wait", content: "waiting", origin: { by: "user", source: "test" }, onceKey,
  });
  const first = await agent.delivery.post({ ...post, conversation: "owner", onceKey });
  if (!("messageId" in first)) throw new Error("First post dropped");
  expect(append()).toEqual({ duplicate: first.messageId });
  for (const to of ["deliver", "record"] as const) {
    const result = await agent.dispatch({ ...post, id: to, turnKind: "chat", input: { text: "wake" },
      reply: { to, kind: "assistant", guard: local, onceKey },
    }).outcome;
    expect(result).toMatchObject({ kind: "spoke", text: "", delivered: { dropped: "duplicate" } });
  }
  expect(requests).toHaveLength(0);
  expect(agent.timeline.byOnceKey(onceKey)).toMatchObject({ id: first.messageId, conversation: "owner" });
  await agent.conversations.remove("owner");
  expect(agent.timeline.byOnceKey(onceKey)).toBeUndefined();
  expect(append()).toHaveProperty("id");
  expect(await agent.delivery.post({ ...post, conversation: "other", onceKey })).toEqual({ dropped: "duplicate" });
  expect(agent.timeline.byOnceKey(onceKey)?.conversation).toBe("c");
});

it("can drop a fully generated reply when another conversation lands the key first", async () => {
  const { agent } = historyFixture({}, { model: { async *stream() {
    yield { type: "content", delta: "generated" };
    await agent.delivery.post({ ...post, conversation: "winner", onceKey: "race" });
  } } });
  const result = await agent.dispatch({ ...post, turnKind: "chat", input: { text: "wake" },
    reply: { to: "deliver", onceKey: "race" },
  }).outcome;
  expect(result).toMatchObject({ kind: "spoke", text: "generated", delivered: { dropped: "duplicate" } });
  expect(agent.timeline.list("c")).toHaveLength(0);
});

it.each([{ since: "wake" }, { ...local, scope: "global" }, { ...local, conversation: "x" },
  { ...local, userSpokeSince: 0 }, { ...local, stale: () => false }])("rejects malformed wake guards (%j)", async invalid => {
  const { agent, onDelivered } = fixture();
  const guard = invalid as never;
  await expect(agent.delivery.post({ ...post, guard })).rejects.toThrow(/guard/);
  expect(await agent.dispatch({ ...post, input: { text: "wake" }, turnKind: "chat",
    reply: { to: "deliver", guard },
  }).outcome).toMatchObject({ kind: "failed", reason: "invalid" });
  expect(onDelivered).not.toHaveBeenCalled();
});
