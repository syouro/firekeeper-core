import { afterEach } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import { createAgent, type Agent, type AgentManifest, type AgentPlugs, type AgentWarning } from "../src/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

export function assemble(manifest: AgentManifest, overrides: Partial<AgentPlugs> = {}) {
  const store = new SqliteStore(":memory:");
  const warnings: AgentWarning[] = [];
  const requests: Parameters<AgentPlugs["model"]["stream"]>[0][] = [];
  const plugs = {
    store, clock: new FrozenClock(0), onWarning(warning) { warnings.push(warning); },
    model: { async *stream(request) { requests.push(request); yield { type: "content", delta: "ok" }; } },
    ...overrides,
  } satisfies AgentPlugs;
  let agent: Agent;
  try { agent = createAgent(manifest, plugs); }
  catch (error) { store.close(); throw error; }
  cleanup.push(async () => { try { await agent.close(); } finally { store.close(); } });
  let sequence = 0;
  const send = (turnKind = "chat", retryOf?: string) => agent.dispatch({
    id: String(++sequence), turnKind, conversation: "c", by: "user", source: "test",
    input: { text: "hello" }, reply: { to: "inline" },
  }, { retryOf }).outcome;
  return { agent, warnings, requests, send };
}
