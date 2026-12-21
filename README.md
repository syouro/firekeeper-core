# Firekeeper

A TypeScript microkernel for stateful agents on Node.js 22+ (ES modules).
Bring your own model, store and clock. Firekeeper runs the tool loop and
keeps a conversation timeline. You decide what the model sees on each turn
and what carries over to the next.

## Why `firekeeper-core`?

- **Test a turn offline.** Inject the model, store and clock explicitly. Use
  `FrozenClock` to advance time deterministically. The full test suite runs
  without API keys.
- **Configure tools and context by turn.** Use `defineMechanism` to declare
  dependencies, prompts, scoped KV keys and SQLite migrations. Give each
  `turnKind` its own tools and context layout.
- **Control the prompt prefix.** Fork a conversation to try another path.
  Tool-result offloading and history compression are opt-in, so you choose
  when to trade a stable prefix for a smaller context.
- **Count failed requests, too.** `onModelAttempt` reports each
  `(requestId, attempt)` once. On `MODEL_OUTPUT_LIMIT`, you still get any
  reported usage. No tool calls from the truncated response run.

## Install

```sh
npm install firekeeper-core
```

Both local examples use the SQLite adapter. Install its native driver for
these examples or when using SQLite in your application.

```sh
npm install better-sqlite3@12.10.0
```

For TypeScript, install `@types/node` and include `"types": ["node"]` in
`compilerOptions`. Set both `module` and `moduleResolution` to `NodeNext`.

## Quick start

### Resume a conversation without an API key

Save this as `example.mjs` and run `node example.mjs` twice. Starting with a
fresh database, the local model sees one message on the first run and three
on the second. The previous input and reply are now part of the context.

```js
import { createAgent } from "firekeeper-core";
import { SystemClock } from "firekeeper-core/clock";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";

const store = new SqliteStore("./example.db");
/** @type {import("firekeeper-core").ModelPort} */
const model = {
  async *stream({ messages }) {
    yield { type: "content", delta: `Messages in context: ${messages.length}` };
    yield { type: "metadata", model: "local" };
  },
};
const agent = createAgent({ turnKinds: { chat: {} } }, {
  model, store, clock: new SystemClock(),
  promptOverrides: { "tools.unknown": "Tool {{name}} is unavailable." },
});

try {
  const turn = agent.dispatch({
    id: crypto.randomUUID(), by: "user", source: "example",
    conversation: "demo", turnKind: "chat",
    input: { text: "Hello" }, reply: { to: "inline" },
  });
  for await (const chunk of turn.stream) {
    if (chunk.type === "content") process.stdout.write(chunk.delta);
  }
  const result = await turn.outcome;
  process.stdout.write(`\n${result.kind}\n`);
} finally {
  await agent.close();
  store.close();
}
```

### Register and run a tool

Save this standalone example as `tool.mjs` and run `node tool.mjs`. It prints
`42`, the time set on the injected clock. The tool's `descriptionKey` points
to the `PromptEntry` in `prompts`. Calling `agent.tools.run` with an explicit
grant lets you test the tool directly, without asking a model to select it.

```js
import { createAgent, defineMechanism } from "firekeeper-core";
import { FrozenClock } from "firekeeper-core/clock";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";

const time = defineMechanism({ id: "time", mount: ({ clock }) => ({
  prompts: [{ key: "time.now", title: "Time", purpose: "Tool description",
    level: "green", placeholders: [], default: "Read the clock in milliseconds." }],
  tools: [{ name: "now", descriptionKey: "time.now", turnKinds: ["chat"],
    parameters: { type: "object" }, async execute() { return { content: String(clock.now()) }; } }],
}) });
const store = new SqliteStore(":memory:");
const agent = createAgent({ mechanisms: [time], turnKinds: { chat: {} } },
  { store, clock: new FrozenClock(42), model: { async *stream() {} } });
const result = await agent.tools.run({
  conversation: agent.conversations.create().id, turnKind: "chat", source: "example",
  grants: [{ tool: "now" }], call: { name: "now", args: {} } });
console.log(result.content);
await agent.close();
store.close();
```

### Switch to a remote model

Set `OPENAI_API_KEY` and `OPENAI_MODEL` in the environment. In `example.mjs`,
replace the local model declaration, including its type comment, with this
block. The same dispatch and storage code will now send the conversation
history to the configured endpoint.

```js
import { OpenAICompatibleModel } from "firekeeper-core/adapters/openai";

const { OPENAI_API_KEY, OPENAI_MODEL } = process.env;
if (!OPENAI_API_KEY || !OPENAI_MODEL) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL");
const model = new OpenAICompatibleModel({ apiKey: OPENAI_API_KEY, model: OPENAI_MODEL });
```

## Ports & Mechanisms

`createAgent(manifest, plugs)` separates the capabilities you declare from
the implementations you supply.

| Port | Responsibility |
| --- | --- |
| `ModelPort` | `stream(request)` returns an async iterable of content, reasoning, tool calls and metadata. Respect `request.signal`. The OpenAI adapter entry point supports Chat Completions, DeepSeek and Gemini Vertex options. |
| `AgentStore` | Owns the timeline, migrations and persisted state. Install the optional driver before importing `SqliteStore` from `firekeeper-core/adapters/sqlite`. |
| `Clock` | Supplies time and timers. Use `SystemClock` or advance a `FrozenClock` with `advance(milliseconds)`. Set the agent's IANA timezone in the manifest. |

Register extensions with `defineMechanism` and list them in the manifest's
`mechanisms` array. Each mechanism can contribute tools, hooks, timers and
context slots.

- **Dependencies and storage.** Put dependencies first in the array. Declare
  them in `needs` and read their `exports` through `ctx.use(mechanism)` at mount time.
  After assembly, the host can call `agent.use(mechanism)` with the exact
  object from the manifest to get this agent's typed exports. It throws for
  unmounted or different objects, undefined exports, or a closing or closed agent.
  Each mechanism declares its own scoped KV keys, SQLite tables and migrations.
- **Context.** Register `slots` on the mechanism. Each `turnKind` has a
  `layout` that places slots in the system prompt, prefix or suffix.
  Use `CACHE_BREAK` to mark a system prompt boundary for adapters that
  support explicit cache breaks.
- **Prompts.** Register each tool description as a `PromptEntry` and reference
  it by `descriptionKey`. Override registered text in the plugs with
  `promptOverrides`, as in the first example. Keep variables in double braces.
  Unknown keys and undeclared variables fail at startup.

## Reliability & Accounting

### Turns and attempts

Use a fresh event ID for each dispatch. Turns in a conversation run in order.
For outcome-only consumers, pass `{ stream: false }` as the second argument
to `dispatch`. Treat streamed content as provisional until `turn.outcome`
settles to `spoke`, `silent`, `gated` or `failed`. Close the agent before
closing the store.

Pass `onModelAttempt(info)` in the plugs for one best-effort observation per
`(requestId, attempt)` across main, auxiliary and compression requests,
including retries, fallback and errors. **Use these observations alone for
accounting.** Successful requests can also appear in outcome totals. Adding
both would double count them.

- `usage: null` means unknown. A missing cache count is also unknown.
- Custom model ports can call `request.reportUsage?.(usage, modelName)` as
  soon as cumulative counts arrive. The latest known counts from this
  callback or metadata win.
- When the OpenAI-compatible adapter hits the output limit, the request
  fails. In `onModelError`, `info.details.code` is `MODEL_OUTPUT_LIMIT`.
  The attempt reports `finishReason: "length"`. No tool calls from that
  response run. The caller decides whether to continue.

### Endpoint compatibility

`OpenAICompatibleModel` and `DeepSeekModel` copy `defaultHeaders` at
construction, for example `defaultHeaders: { "User-Agent": "Fireguard/1",
"x-opencode-session": sessionId }`. Invalid headers and overrides of
`Authorization` or `x-goog-api-key` are rejected regardless of case.
With custom headers, the adapter redacts their values in diagnostics,
disables SDK logging and prevents automatic redirects.

The following endpoint options default to false.

- `stripPriorTurnReasoning` omits assistant reasoning before the last user
  message on the outbound copy. Use only with endpoints that accept this.
  Keep the default for DeepSeek thinking mode with tools.
- `toolChoiceNone` sends `tool_choice: "none"` **without** a `tools` field.
  Enable it only on endpoints that accept this combination. DeepSeek accepted
  it in testing. Leave it off for standard OpenAI endpoints, which can reject
  the request. This option never resends tool definitions alongside `"none"`.
- `ignoreUnexpectedToolCalls` drops unexpected calls on those requests and
  requires nonblank text. Leading reasoning and whitespace wait for text.
  To allow one retry, also set `modelRetry: { primaryAttempts: 2 }` on the
  manifest. This policy also covers retryable transport errors. The adapter
  performs no hidden retries. An empty final response still fails.

## History, Compression & Cache

`await agent.conversations.fork("demo")` creates an independent branch
from the current view of an existing conversation. It carries over the
summary, visible messages and slot state. The two timelines then evolve
independently.

### Tool results and prefix reuse

Changing earlier tool results can reduce prompt-cache reuse. Choose an
`offload` policy in the manifest.

| Setting | Effect on prior turns |
| --- | --- |
| Omit `offload` | Tool-result offloading is disabled. |
| `offload: {}` | Unmarked results **longer than 500 characters** become placeholders in projected history and compression material. |
| `offload: { autoMinChars: 0 }` | Disable automatic replacement while retaining explicit keep and elision controls. Use this for cache-sensitive tasks. |

The original timeline stays intact. Cache hits still depend on the provider
and the rest of the prompt.

### Summarizing older turns

Compression is opt-in. For example, set
`compress: { thresholdTokens: 72000, keepRecentTurns: 2 }` and include
`layout: { system: ["recap"] }` on each turn kind. Automatic compression checks
the last reported input count at the next fresh turn. It needs a count strictly
above the threshold and eligible older history. It does not bound an ongoing
tool loop. Limit large tool receipts and reserve room for the next request.

The default summarizer trims whitespace, rejects empty text and requires at
least the larger of 5% of `maxSummaryChars` and one third of the previous
summary length, both rounded up. The default limit is 4,000, so the first
minimum is 200. Longer text is sliced at the limit and an ellipsis is appended.
Lengths are JavaScript string lengths.

## Scope

**Prompt language.** Many built-in prompts are in Chinese. Use
`promptOverrides` to supply English or other translations, as shown in the
[local example](#resume-a-conversation-without-an-api-key).

The package provides the kernel and the documented entry points. Hosting,
authentication, user interfaces, MCP transports, task orchestration, pricing,
native Anthropic support and gateway-specific compatibility are outside its
scope. Cache hits and automatic continuation are not guaranteed. Applications
control tool permissions and side effects.

### Development & license

From a clean source checkout run `npm install`, `npm run typecheck`, `npm test`
and `npm run build`. The tests use synthetic data and require no API keys.
The npm archive contains compiled modules, declarations, documentation and
license files.

Firekeeper is licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE)
for attribution.
