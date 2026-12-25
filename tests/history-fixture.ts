import { afterEach } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import {
  createAgent, defineMechanism, type AgentManifest, type AgentPlugs, type AgentWarning,
  type Message, type MessageOrigin, type MessageRow, type TurnEvent,
} from "../src/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

export const refs = defineMechanism({
  id: "refs",
  mount: ctx => ({
    exports: ctx.timeline,
    messageKinds: [
      { id: "refs.item", author: "system", role: "user", model: {
        as: "appendToUser", render: entries => "[" + entries.map(e => e.message.content).join(",") + "]",
      } },
      { id: "refs.wait", author: "user", role: "user", seen: false },
    ],
    inputContext: [{ id: "refs.input", turnKinds: ["chat"], resolve: () => [{ kind: "refs.item", content: "auto" }] }],
  }),
});

export function row(content: string, event?: string, kind = "user", by: MessageOrigin["by"] = "user"): MessageRow {
  return { kind, payload: JSON.stringify({ role: "user", content }),
    ...(event ? { origin: { by, event, source: "test" } } : {}) };
}

export function historyFixture(manifest: AgentManifest = {}, plugs: Partial<AgentPlugs> = {}) {
  const store = plugs.store ?? new SqliteStore(":memory:");
  const requests: Message[][] = [];
  const warnings: AgentWarning[] = [];
  const agent = createAgent({
    turnKinds: { chat: { layout: { system: ["recap"] } } }, mechanisms: [refs],
    compress: { thresholdTokens: 100, keepRecentTurns: 1, maxSummaryChars: 100 }, ...manifest,
  }, {
    clock: new FrozenClock(0), store, onWarning: warning => { warnings.push(warning); },
    model: { async *stream({ messages }) { requests.push(messages); yield { type: "content", delta: "summary" }; } },
    ...plugs,
  });
  cleanup.push(async () => {
    try { await agent.close(); } finally { if (!plugs.store && store instanceof SqliteStore) store.close(); }
  });
  store.ensureConversation("c", 0);
  const send = (id: string, retryOf?: string) => {
    const event: TurnEvent = { id, conversation: "c", turnKind: "chat", by: "user", source: "test",
      input: { text: "hello" }, reply: { to: "inline" } };
    return agent.dispatch(event, { retryOf }).outcome;
  };
  return { agent, store, send, requests, warnings };
}
