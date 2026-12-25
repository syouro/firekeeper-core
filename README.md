[简体中文](README.zh-CN.md)

# firekeeper-core

A TypeScript microkernel for stateful AI agents. It runs inside your Node.js app, where it queues turns, assembles context, runs tools and records the conversation. You supply the model, storage, clock and UI.

Business rules live in **mechanisms**. A trial offer, for example, can keep
its eligibility check, claim tool and redemption record together. The host
can query the record without calling a model. Declarations are checked at
startup, and unknown fields throw.

## Try it without an API key

Use Node.js 22+. The SQLite adapter needs the optional native driver below,
even for an in-memory database.

```sh
npm install firekeeper-core "better-sqlite3@>=12.10.0 <14"
cp node_modules/firekeeper-core/examples/chat-tool.mjs .
node chat-tool.mjs "37 C"
node chat-tool.mjs last
node chat-tool.mjs --interactive
```

The [single-file demo](examples/chat-tool.mjs) uses a scripted model and a
real conversion tool. The second process reads `37°C = 98.6°F` from
`./chat-tool.db`. Set `FIREKEEPER_DB` to choose another file. Type `/quit`
to exit. Use `--trace` to inspect the system prompt, tool schema and receipts.

To customize it with a coding agent, paste this prompt into your editor.

> Adapt chat-tool.mjs into a unit converter for kilometres and miles. Update
> the system instructions, tool schema, argument checks and offline model.
> Keep the SQLite history. Test a conversion and "last" in separate processes.

## Use a real model

Set `OPENAI_API_KEY` and `OPENAI_MODEL` for a tool-capable Chat Completions
model. Optionally set `OPENAI_BASE_URL` for a compatible gateway. Save as
`time.mjs` and run `node time.mjs`. This sends the conversation to the endpoint.

```js
import { createAgent, defineMechanism } from "firekeeper-core";
import { OpenAICompatibleModel } from "firekeeper-core/adapters/openai";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";
import { SystemClock } from "firekeeper-core/clock";

const time = defineMechanism({
  id: "time",
  mount: ({ clock }) => ({
    tools: [{
      name: "utc_now", turnKinds: ["chat"],
      description: "Read the current UTC time.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() { return { content: new Date(clock.now()).toISOString() }; },
    }],
  }),
});
const model = new OpenAICompatibleModel({
  apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL,
  baseURL: process.env.OPENAI_BASE_URL,
});
const store = new SqliteStore(":memory:");
const agent = createAgent({
  system: "Always call utc_now before answering time questions.",
  mechanisms: [time], turnKinds: { chat: {} },
}, { model, store, clock: new SystemClock() });
try {
  const turn = agent.dispatch({
    id: crypto.randomUUID(), by: "user", source: "cli", conversation: "demo",
    turnKind: "chat", input: { text: "What time is it?" }, reply: { to: "inline" },
  }, { stream: false });
  const result = await turn.outcome;
  console.log(result.kind === "spoke" ? result.text : result);
} finally {
  try { await agent.close(); } finally { store.close(); }
}
```

## How the pieces fit

| Part | What you control |
| --- | --- |
| Manifest | Register turn kinds and mechanisms. Static `system` instructions come first unless you position the `"system"` slot in `layout.system`. |
| Mechanism | Return tools, gates, slots and exports synchronously from `mount`. Validate tool arguments before side effects. |
| Plugs | Inject model, store and clock. Handle coded diagnostics with `onWarning`. Use one active agent per SQLite file. |
| Turn | Dispatch an event, consume the optional stream and await the outcome. A forced final answer can carry `roundLimitReached: true`. |
| Timeline | Inspect history, fork conversations and compress older turns. The kernel remembers how to read a message kind after its mechanism is removed. |

**Upgrading to 0.3.0?** Built-in prompts now default to English. Set
`locale: "zh-CN"` for Chinese. Unknown declaration fields throw, and history
edits enforce linked context and tool rounds. Read the [migration notes](CHANGELOG.md)
for the tool type changes and other compatibility details.

**In 0.3.1**, pass argument rewrites with `next(args)`. Editing `call.args` in an
`aroundTool` gate and calling `next()` fails the whole turn. Changing arguments
inside `confirm()` fails only that tool call.

## Learn more

- [Runtime reference](docs/reference.md) covers installation, TypeScript, model gateways, image budgets, usage accounting and compression.
- [Mechanism guide](docs/mechanisms.md) covers dependencies, prompt overrides, approvals, context, timers and delivery.
- In a checkout, run `npm install`, `npm run typecheck`, `npm test`, `npm run build` and `node tests/package-smoke.mjs`. Tests run offline.

[Apache-2.0](LICENSE) · [NOTICE](NOTICE)
