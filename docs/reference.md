[English README](../README.md) · [简体中文](reference.zh-CN.md)

# Runtime reference

Start with the local examples or jump to [image budgets](#images-and-previews), [accounting](#reliability--accounting), [gateway flags](#endpoint-compatibility) or [compression](#history-compression--cache).

| The kernel handles | You decide or supply |
| --- | --- |
| Queuing turns per conversation and running the tool loop | Which events start a turn and how to orchestrate tasks |
| Checking tool grants and calling gates | Permissions, approval UI and the actual side effects |
| Assembling the prompt and projecting history | Which business data to include and when to refresh it |
| Writing the timeline and running migrations | The store, domain tables and retention policy |
| Calling model ports and reporting attempts | Provider, gateway compatibility, retry policy and pricing |
| Recording deliveries and invoking callbacks | Hosting, authentication, UI, MCP transport and notification channels |

```text
Host  -- dispatch(event) -->  Firekeeper  -- stream / outcome -->  Host
                                  |
                    +-------------+-------------+
                    |                           |
            Business mechanisms          Injected ports
            tools, gates, slots          model, store, clock
```

## Install

Use **Node.js 22+**. All JavaScript entry points use one ES module build.
CommonJS callers can use `require()` on Node versions with synchronous ESM
loading enabled, including Node 22.22.0. Otherwise use dynamic `import()`.
For TypeScript CommonJS consumers using static imports, `module: "nodenext"`
supports this ESM package. With `module: "node16"`, TypeScript reports TS1479.

```sh
npm install firekeeper-core
```

The SQLite adapter requires the optional native driver, including for
`:memory:` databases. Both local examples use it.

```sh
npm install "better-sqlite3@>=12.10.0 <14"
```

If the native binding is missing, check the install log and
`npm config get ignore-scripts`. On npm versions with [script approvals](https://docs.npmjs.com/cli/commands/npm-install-scripts/),
review `npm install-scripts ls`, approve the trusted driver in the project
and run `npm rebuild better-sqlite3`. Use **one active agent per SQLite
database**. Even in one process, separate agents share no turn queue or
timer ownership.

For TypeScript, install `@types/node`, include `"types": ["node"]` in
`compilerOptions` and set `module` and `moduleResolution` to `NodeNext`.

## Quick start

### Resume a conversation offline

Save as `example.mjs` and run `node example.mjs` twice. With a fresh database
the first run prints `Messages in context: 1` and the second prints
`Messages in context: 3`. Both end with `spoke`. The extra two messages are
the input and reply from the first run. No API key is needed.

```js
import { createAgent } from "firekeeper-core";
import { SystemClock } from "firekeeper-core/clock";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";

const store = new SqliteStore("./example.db");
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

### Put a business rule in one mechanism

Save as `trial.mjs` and run `node trial.mjs`. A conversation can claim one
trial. The tool writes the claim time to session storage. On the second call,
the gate returns early. The host reads the same timestamp through `agent.use`.

```js
import { createAgent, defineMechanism } from "firekeeper-core";
import { FrozenClock } from "firekeeper-core/clock";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";

const trial = defineMechanism({
  id: "trial", storage: { keys: { claimed: { category: "state", scope: "session" } } },
  mount({ storage, clock }) {
    const claimedAt = id => storage.kv.get("claimed", id);
    return {
      exports: { claimedAt },
      prompts: [{ key: "trial.claim", title: "Claim", purpose: "Tool description",
        level: "green", placeholders: [], default: "Start a trial." }],
      tools: [{ name: "claim", turnKinds: ["chat"], descriptionKey: "trial.claim",
        parameters: { type: "object" }, async execute(_, { conversation }) {
          storage.kv.set("claimed", clock.now(), conversation);
          return { content: "claimed" };
        } }],
      hooks: [{ id: "trial.once", at: "aroundTool", kind: "gate", turnKinds: ["chat"],
        run({ event, call, next }) {
          return call.name === "claim" && claimedAt(event.conversation) !== undefined
            ? { content: "already claimed", isError: true } : next();
        } }],
    };
  },
});
const store = new SqliteStore(":memory:");
const agent = createAgent({ mechanisms: [trial], turnKinds: { chat: {} }, gateOrder: ["trial.once"] },
  { store, clock: new FrozenClock(42), model: { async *stream() {} } });
try {
  const conversation = agent.conversations.create().id;
  const claim = () => agent.tools.run({ conversation, turnKind: "chat", source: "demo",
    grants: [{ tool: "claim" }], call: { name: "claim", args: {} } });
  console.log((await claim()).content, (await claim()).content);
  console.log(agent.use(trial).claimedAt(conversation));
} finally { await agent.close(); store.close(); }
```

Expect `claimed already claimed` and then `42`. The clock is fixed at 42 ms.
`agent.tools.run` exercises the tool and its gate with an explicit grant,
so the model stays idle. The limit applies per conversation in this store.

### Switch to a remote model

Set `OPENAI_API_KEY` and `OPENAI_MODEL`. Replace the `const model = …`
declaration in `example.mjs` with this block. Running it sends the conversation
history to the endpoint. Use a fresh database if needed.

```js
import { OpenAICompatibleModel } from "firekeeper-core/adapters/openai";

const { OPENAI_API_KEY, OPENAI_MODEL } = process.env;
if (!OPENAI_API_KEY || !OPENAI_MODEL) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL");
const model = new OpenAICompatibleModel({
  apiKey: OPENAI_API_KEY, model: OPENAI_MODEL,
  defaultHeaders: { "User-Agent": "TrialDemo/1.0", "x-client-id": "demo" },
});
```

The adapter uses Chat Completions and offers DeepSeek and Gemini Vertex
options. For Anthropic, supply a `ModelPort` or compatible gateway. There is
no native Anthropic adapter.

`OpenAICompatibleModel` and `DeepSeekModel` copy `defaultHeaders` at construction.
Invalid headers and overrides of `Authorization` or `x-goog-api-key` in any
case are rejected. Custom headers disable SDK logging and automatic redirects.
Diagnostics mask custom header values of at least 8 characters by exact match.
Shorter values can appear in diagnostics. API keys are masked regardless of length.

## Primitives at a glance

`createAgent(manifest, plugs)` takes declarations in the manifest and
implementations and callbacks in the plugs.

| Primitive | What it does | Constraint |
| --- | --- | --- |
| `ModelPort` | Streams model output | Return an async iterable and respect `request.signal`. |
| `AgentStore` | Persists history and mechanism state | Close it after `await agent.close()`. |
| `Clock` | Supplies time and timers | Call `advance(ms)` to move a `FrozenClock` forward. |
| `turnKinds` | Selects tools and layout per kind of turn | Register each kind before dispatch. |
| `defineMechanism` | Groups a feature and its dependencies | List each dependency in `needs` and mount it first. |
| `exports` | Shares a mechanism's interface | Pass the original mechanism object from the manifest to `agent.use`. |
| `storage` | Scopes KV keys and declares tables | Session keys require a conversation ID. |
| `tools` | Exposes actions to the model | Use inline `description` or a registered `descriptionKey` for each tool and action. |
| `hooks` | Gates or observes work | Only gates go in `gateOrder`, with the exception below. |
| `slots` | Places context in the prompt | The refresh mode determines valid layout areas. |
| `timerHandlers` | Runs scheduled work | Register the handler before scheduling a timer. |

1. Put `oneShot` only in `system` and `baselineDelta` in both `system` and `prefix`.
2. List each gate exactly once in `gateOrder`, except the `onCompress` main stage.
3. A tool with `actions` needs exactly one distinct description placeholder, `{{actions}}`.

**Starting in 0.3.0, built-in prompts default to English.** Set
`locale: "zh-CN"` in the manifest to keep the previous Chinese prompts,
tool receipts and summary instructions. Mechanism prompts and host-supplied
text keep their original language. Use `plugs.promptOverrides` for specific
templates. TypeScript callers can check built-in keys with
`satisfies Partial<Record<BuiltinPromptKey, string>>` using the type from
`firekeeper-core`. Add mechanism keys separately.

For SQLite, `new SqliteStore(path, { busyTimeoutMs: 5000 })` sets the lock
wait in milliseconds (5,000 by default). Use `store.checkpoint()` for a
passive WAL checkpoint. Await `store.backup(destinationPath)` before closing.

See the [mechanism guide](mechanisms.md)
for SQLite maintenance, registration, context, approvals, timers and delivery rules.

### Assembly and diagnostics

The kernel rejects unknown fields on the manifest, turn kinds, layouts,
mechanism definitions, mount results, grants, compression settings, tools,
actions and slots. Return declarations synchronously from `mount()`. Extra
enumerable own fields on class instances also fail these checks. Host
plugs can carry extra fields. Collect warnings with `plugs.onWarning` and
branch on `AgentWarningCode`. The default is `process.emitWarning`.
[Reporter failures](mechanisms.md#declaration-checks-and-warnings) are isolated.

For simulated time, save `clock.now()` and [restore the clock before
assembly](mechanisms.md#timers). Pass `new FrozenClock(savedMs)` to
`createAgent` so startup checks overdue timers against the restored time.
`advance(ms)` runs due callbacks synchronously. Wait separately for any
asynchronous work they start.

The kernel puts `manifest.system` first by default. Place `"system"` in
`layout.system` or a group to choose its position. Blank or missing text
leaves explicit placements empty and adds no implicit slot. Inspect the
layout and assembly with `agent.describe()` and `agent.context.ledger(conversation)`.

`PromptEntry` needs only `key` and `default`. The kernel infers placeholders
and fills in `PromptInfo` with the key as title, `Mechanism prompt` as purpose
and `green` as level. Inline descriptions register as `<mechanism>.tool.<name>`
with `.action.<action>` appended for actions. Ordinary tools can supply
`descriptionVariables`, including `{ var: "{{var}}" }` for literal text.
Tools with actions allow only `{{actions}}`. Individual action descriptions
cannot use placeholders.

### Composing mechanisms

Register dependencies in `needs` and read their exports inside `mount(ctx)`
with `ctx.use(dep)`. See the [dependency example](mechanisms.md#sharing-a-dependency).
Group static `snapshot` guidance slots in `layout.system` and give shared
rules their own policy mechanism. A slot missing from a layout
contributes no text or ledger row there. A mechanism slot missing from every
layout emits `UNUSED_SLOT`. Use gates or confirmation to
enforce hard rules. Assembly awaits `provide`. Forward `input.signal` and
use short timeouts or cached results. Ledger `chars` measures text size,
not token usage. Changing enabled slots can reduce prefix cache hits.

### Images and previews

Declare `vision: true` on a capable adapter. Use raw base64 for PNG, JPEG
or WebP. Import `IMAGE_MEDIA_TYPES` and the following defaults from
`firekeeper-core`. Invalid attachments reject the input. Invalid tool
images become placeholders.

| Optional `manifest.images` field | Default | Scope |
| --- | --- | --- |
| `maxUserImages` | `MAX_USER_IMAGES` (4) | Per user attachment list |
| `maxToolImages` | `MAX_TOOL_IMAGES` (4) | Per tool receipt, including invalid image positions in `content` |
| `maxImageBase64` | `MAX_IMAGE_BASE64` (10,485,760) | Base64 characters per image |
| `maxTurnBase64` | `MAX_TURN_BASE64` (20,971,520) | Base64 characters across new images in a turn |

Set positive safe integers with `maxTurnBase64 >= maxImageBase64`. To change
limits without restarting, call `agent.images.configure({ maxUserImages: 6 })`.
It saves the supplied fields in agent storage and returns all four limits.
`agent.images.reset("maxUserImages")` restores one manifest default.
`agent.images.reset()` restores all four. Invalid changes leave settings intact.

Each turn takes a snapshot when it starts running, so queued turns pick up
changes while active turns keep their limits. For preflight, read
`const limits = agent.images.settings()` and pass the result to
`checkUserParts(parts, where, undefined, limits)` and `inputDigest(input, limits)`.
Tightening limits can block retries. [Runtime limits and retries](mechanisms.md#changing-image-limits-at-runtime)
explains how saved overrides interact with new defaults.

Each tool continuation resends eligible images from the turn. Higher limits
can increase request size and cost with every round. SQLite stores retained
images as base64 and forks copy them again. Stricter provider limits can
cause model errors. Previews have no count cap. Only the per-image and
remaining turn budgets limit their size, regardless of `maxToolImages`.

`tool_result.images` counts validated content images. `droppedImages` counts
validation losses. Check `outcome.images?.unsent` on spoken or silent turns
for delivery, including previews. User history defaults to `all` and tool
history to `current-turn`. Use `currentTurnImages` with a successful receipt
that normalizes to plain text. Blocks with notes or images suppress previews.
Non-inline turns require `toolImageBatch: "images-only"`. Only an injected
`keep: true` argument with offload enabled requests preview retention.
`ToolResult.keep` applies to ordinary content. See [image policies and
examples](mechanisms.md#images-and-previews).

### Tool calls

`maxToolRounds` defaults to 10. A forced final answer at the limit sets
`roundLimitReached: true` on a `spoke` outcome or `AuxiliaryResult`.
Tool arguments arrive as `unknown`. Check them in a handler or gate.

Same-batch calls run in order. The kernel exposes `parameters` to the model.
[Validate effective arguments](mechanisms.md#validate-arguments-and-handle-failures)
in the innermost `aroundTool` gate. Malformed JSON and initially unavailable
actions skip the `limit` counter. A gate block or invalid rewrite, failed
approval, exception or `isError` consumes a call. Return actionable errors
for expected failures. Thrown `confirm` or `execute` exceptions reach
`onHookError` at `"tool"` unless cancelled. Mask sensitive patterns in failed
receipts after `next()` while preserving useful guidance.

Return `end: { kind: "silent" }` from a tool to stop the batch and omit that
whole tool round from history. Only `"deny"` withdraws all remaining tools,
including the option to stay silent through a tool. A timeout skips one call.

### Turn capabilities

Set `turnKinds: { work: { allowSpokeCommit: true, allowDynamicFallback: true } }`
to opt a custom kind into both capabilities for user events with inline replies.
The first lets tools register writes with `ctx.onSpokeCommit` after input
acceptance. The second allows dynamic fallback selection. By default `chat`
enables both, `group-chat` enables only dynamic fallback and other kinds
enable neither. Set either flag to `false` to opt out.

### Model fallback

Set `manifest.modelRetry: { primaryAttempts: 1, fallbackAttempts: 1 }` and
provide `plugs.fallbackModel` for a fixed backup. On turns with dynamic
fallback enabled, `selectFallbackModel(input)` can supply the backup instead.
Returning `undefined` disables fallback for that request. Selecting a primary
via `selectTurnModel` always excludes the global backup.

If supplied, `readModelRetry()` replaces the manifest policy per request.
Missing or invalid results and exceptions allow only one primary attempt.
Without a selector, this policy can use the global backup only for eligible
main requests, including tool continuations. See the
[routing table](mechanisms.md#model-fallback) for auxiliary and compression requests.

[Conversation routing](mechanisms.md#adapters-and-conversation-headers)
shows how to cache ports with per-conversation headers, select a separate
compression model with `selectCompressionModel` and clear the cache on removal.

## Reliability & accounting

Use a fresh event ID per dispatch. Turns in one conversation run in order.
Streamed text is provisional until `turn.outcome` settles to `spoke`, `silent`,
`gated` or `failed`. Pass `{ stream: false }` as the second argument to
`dispatch` if you only need the outcome.

Before recovering a crashed turn, ensure **exclusive ownership of the store**.
Confirm the old process has exited and keep other workers out for the agent's
lifetime. The local duplicate check cannot detect other processes. For a
user's inline input, call `agent.inputRetryStatus(conversation, originalId,
lastEventId, source, turnKind)`. If it returns `"ready"`, explicitly dispatch
the same input with a fresh event ID and `{ retryOf: originalId }`. The kernel
reuses the committed context. Crash recovery requires a marker written after
context assembly and before the first model request. Starting the tool pipeline
removes eligibility, including while awaiting confirmation. Older unmarked
active inputs remain ineligible. Ordinary model failures can still be retried.
If a replacement claims the input while the old model request is pending,
the old attempt loses permission to start tools or commit its reply.

`ToolConfirmer` returns an in-memory Promise. On cancellation the confirmer
should resolve to `"interrupted"`. Treat approvals still pending at restart
as interrupted. The kernel cannot resume them or record a decision after a crash.
If the confirmer throws or rejects, the tool stays blocked. Only the host's
`onHookError` receives the exception.

A crash can follow an external side effect before the receipt commits.
Use a stable business idempotency key. `ToolContext` has no call id and
`acceptedInput` is optional. `onSpokeCommit` covers same-store writes only.
For a deferred write, say “will be saved with the reply”. Saying “already
saved” is premature because the callback runs only when a spoken reply commits.
Host delivery errors reach `onHookError` at `"delivery"` and mechanism
observer errors at `"onDelivered"`.

A mid-turn `SIGKILL` loses every buffered, uncommitted tool round, including
completed calls, unless you journal them separately. The optional
[crash journal](../examples/crash-journal.mjs) records intent and receipts
and adds a factual notice on a later turn. It cannot restore native tool
messages, signatures or previews. Silent and caller turns can leave evidence
after completion but before cleanup. See [journal boundaries](mechanisms.md#tool-crash-journal).

Abort is cooperative. Run blocking or untrusted tools in killable subprocesses
and wait for child exit before settling the tool. During shutdown race
`agent.close()` against a host deadline. If it expires, exit the worker.
Never close the store and keep running while a tool may still use it.
Use an external watchdog for a blocked event loop. See the
[shutdown recipe](mechanisms.md#shutdown).

Count usage in one `onModelAttempt` host plug or mechanism observer. It reports
once per `(requestId, attempt)` on a best-effort basis across main, auxiliary
and compression requests, including retries, fallback and failures. Adding
outcome totals would double-count successful usage.

The host runs first, then enabled mechanisms in mount order. Model observers
(`onModelAttempt`, `onModelError`) run without waiting for promises, so update
budget counters synchronously. Only the host gets the raw model error.
`deliver` and `delivery.post` await `onDelivered` after a successful write.

For `deliver`, `record` and `delivery.post`, use
`guard: { since: "wake", scope: "conversation" }` to drop the write when
the target conversation gains a user row after dispatch or post. A message
in another chat still cancels a store-wide `guard: "since-wake"` delivery.

`onceKey` is unique across the entire store for `deliver`, `record`,
`delivery.post` and mechanism `timeline.append`, regardless of guard scope.
For per-conversation keys use `${conversation}:${key}` with an unambiguous
separator, or `JSON.stringify([conversation, key])`. Deleting the owning
message or conversation frees the key. Check `outcome.delivered` for a
`messageId` or `dropped` reason. A duplicate can have empty `text` or a
full generated reply if another conversation won the race during generation.

- `usage: null` and absent cache counts mean unknown. Custom ports can call
  `request.reportUsage?.(usage, modelName)` with cumulative counts. The latest
  known counts from this callback or metadata win.
- On truncation the OpenAI adapter reports `MODEL_OUTPUT_LIMIT` through
  `onModelError` at `info.details.code` and `finishReason: "length"` on the
  attempt. No tools from that response run. The caller decides whether to continue.

### Endpoint compatibility

`OpenAICompatibleModel` omits reasoning replay. `DeepSeekModel` replays
reasoning when thinking is enabled and tools are offered. Check that the
gateway accepts `thinking` and `reasoning_effort`.

These options default to `false`.

- `stripPriorTurnReasoning` removes reasoning before the last user message
  on the outbound copy. Keep it off for DeepSeek thinking mode with tools.
- `toolChoiceNone` sends `tool_choice: "none"` without `tools` on tool-free
  requests. Only enable it for compatible endpoints. Standard OpenAI endpoints
  may reject this combination.
- `ignoreUnexpectedToolCalls` discards tool calls on tool-free requests and
  holds leading reasoning and whitespace until nonblank text arrives. An empty
  final response fails. Set `modelRetry: { primaryAttempts: 2 }` for one eligible
  retry, including retryable transport errors. The adapter adds no retries.

## History, compression & cache

[History edits](mechanisms.md#editing-idle-conversations) require an idle
conversation. Deleting an input also removes its attached context. Unloading
a mechanism can hide `appendToUser` context from model history while keeping
it eligible for summaries. Compression reads raw `content` without calling
`render()`. See [message readings](mechanisms.md#timeline-and-delivery).

`await agent.conversations.fork("demo")` branches from the existing summary,
visible messages and cached slot baselines. Each timeline then evolves independently.

Forks also copy seen slot versions and the latest usage. Only a fork with
a summary triggers `summaryLifecycle.fork`. Copy session KV and business
tables explicitly. Inside a tool use `ctx.fork()` for the current conversation
to avoid waiting on its own queue. See the [state copy example](mechanisms.md#forks-and-mechanism-state).

| Manifest setting | Effect on prior tool results |
| --- | --- |
| Omit `offload` | Disable tool-result offloading. |
| `offload: {}` | Replace unmarked results longer than 500 characters with placeholders in projected history and compression material. |
| `offload: { autoMinChars: 0 }` | Disable automatic replacement while keeping explicit controls. |

To limit tool text **during** a main turn, set `turnMaxChars` to a positive
safe integer. Omitting it or setting it to `undefined` leaves the current
turn unlimited, including with `offload: {}`.

- `offload: { turnMaxChars: 60000 }` also enables automatic offloading of
  prior results with the default `autoMinChars: 500`.
- `offload: { turnMaxChars: 60000, autoMinChars: 0 }` applies the turn budget
  without automatically eliding prior results.

Both configurations inject the optional `keep` parameter unless a tool
declares its own `keep` or sets `disableKeepParameter`. A runtime
`readOffloadAutoMinChars` override changes only the prior-turn threshold.

Each model request counts the current loop's tool result text in UTF-16
units, including omission and truncation markers. Older batches lose
eligible text first. Remaining space is shared across the latest batch.
Reductions persist through retries and later rounds of that turn. Kept
receipts and minimum markers can exceed the limit. On the first overrun
`TURN_TOOL_BUDGET_EXCEEDED` reports counts in `warning.toolBudget`.
Images, preview handling, added instructions and auxiliary loops have
separate rules. Stored results, forks and stream events retain the raw text.

Offloading preserves the original timeline. Changing earlier results can
reduce prefix reuse. `CACHE_BREAK` marks system boundaries for adapters that
support them. Cache hits depend on the provider and prompt and are never guaranteed.

To enable compression, set `compress: { thresholdTokens: 72000, keepRecentTurns: 2 }`
and include `layout: { system: ["recap"] }` on every turn kind. At the next
fresh turn, automatic compression needs a previous input count strictly above
the threshold and eligible older history. It cannot bound a running tool loop.
Limit large tool results and leave room for the next request.

Automatic compression stops before a `seen: false` row and keeps an input
and its attached context together. After compression the agent compares the first
reported input count of each turn with the first measured input after the
summary. If tool calls omit usage, the final answer can supply that count.
Automatic compression waits for growth of at least 25% of the threshold,
or for the measured input to cross from at or below the threshold to above
it. A baseline above the threshold emits `COMPRESSION_THRESHOLD_BELOW_BASELINE`.
The baseline is local to the conversation in this process. Manual compression
stays available.

The default summarizer trims whitespace and rejects empty text. Its minimum
is the larger of 5% of `maxSummaryChars` and one third of the previous summary
length, both rounded up. The default limit is 4,000, so the first minimum is
200. Longer text is sliced at the limit and an ellipsis is appended. Lengths
use JavaScript string units.

### Rebuilding a summary

After a selective `editHistory` fork returns `rebuild: true`, the child
has no recap. Use `await agent.compress.now(child, { rebuild: true })` to
generate one. On an existing conversation this also replaces a stale recap
atomically. It reads from the first stored row, applies the usual retention,
visibility, anchor and offload rules, and omits the previous summary.

`agent.compress.canRebuildFromStoredRows(id)` checks current eligibility.
The queued operation checks again. Missing conversations and disabled
compression give a false preview. No cutoff or an empty slice returns
`nothing-to-compress` without running hooks or changing the summary.
An inherited recap depends on rows left in an ancestor. The preview returns
false and rebuilding returns `not-rebuildable` even after further compression,
observer replacement or a selective fork that copies the recap. Custom stores
must persist `inherited: true` on active summaries and archived revisions.
SQLite migration `011` checks the current summary and each archived revision.
If any cutoff is zero or has no earlier local message, the migration marks
the active recap as inherited. This includes empty conversations. A selective fork
made **after** a view fork was compressed in 0.3.x can have local rows
before its cutoff and no copied revisions. In that case the upgrade cannot
detect the inherited text. Check the source history before rebuilding.

The default summarizer sends all eligible history in one request. If it
exceeds the model's context window or the rebuild otherwise fails or is
cancelled before commit, the old summary remains in place.
After commit, even an observer abort leaves the new summary in place.
Read `agent.compress.summary(id)` if the operation rejects during observation.
