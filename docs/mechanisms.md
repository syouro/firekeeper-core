[English README](../README.md) | [简体中文](../README.zh-CN.md)

# Mechanisms

A mechanism owns a business rule and the state needed to apply it. In the
[trial example](reference.md#put-a-business-rule-in-one-mechanism),
the host grants access to a tool, the gate checks eligibility, the tool
records the claim and the host reads the result through an export.

Choose where to put a rule by asking when it must run.

| If you need to… | Use | When it runs |
| --- | --- | --- |
| Reject an entire turn before it uses the model | `beforeTurn` gate | After session load, before automatic compression and context assembly |
| Check or replace arguments for one tool | `aroundTool` gate | Before confirmation and execution |
| Tell the model about changing application state | A slot in a turn layout | During context assembly |
| Save a result for the next turn | `afterTurn` observer | Before the next queued turn in that conversation |
| Notify a channel of a committed message | `onDelivered` plug or observer | After a successful `deliver` or `delivery.post` write |
| Schedule a reminder | `timerHandlers` and `ctx.timers` | When the clock reaches the scheduled time |

## Assembly and dependencies

1. Call `defineMechanism` with a stable, unique `id`. The ID `kernel` is
   reserved. List dependencies in `needs` and put them **earlier** in
   `manifest.mechanisms`. The kernel uses the supplied order.
2. Declare KV keys, tables and migrations in `storage`. The kernel checks
   ownership and runs pending migrations before calling `mount(ctx)`.
3. Return declarations and optional `exports` synchronously from `mount`.
   Use `ctx.use(dependency)` for declared dependencies. Keep references to
   `ctx.prompts`, `ctx.slots` and `ctx.timers` for later use. Prompt resolution,
   timeline writes, slot posts and timer scheduling require completed assembly.
4. Set up `manifest.turnKinds` and `manifest.gateOrder`. After `createAgent`
   returns, inspect the assembled tools, layouts, prompts, hooks and switches
   with `agent.describe()`.

Prefix prompt keys, slot IDs, hook IDs, message kinds and timer handler IDs
with the owning mechanism's ID and a dot. Tool names are global and use
ASCII letters, digits, underscores or hyphens. The OpenAI-compatible
adapter also limits tool names to 64 characters.

### Declaration checks and warnings

Unknown fields fail assembly on the manifest, turn kinds, layouts, mechanism
definitions, `mount()` results, tool grants, `compress`, tool definitions,
actions and slots. For example, use `limit` on a grant and `keepRecentTurns`
in `compress`. The checks cover enumerable own string keys, including extra
public fields on class instances. Return a plain registration object and put
the mechanism's public API in `exports`. Promises and thenables are rejected.
Host plugs may carry extra fields. Tool parameter schemas are open.

Use `plugs.onWarning(warning)` to collect diagnostics. Branch on
`warning.code` (typed as `AgentWarningCode`), since the message may change.
Without a callback the kernel uses `process.emitWarning`. Exceptions and
rejected promises from the reporter are isolated.

### Reading exports

Pass the original mechanism object to `agent.use(mechanism)`. It returns
the value from that agent's mount, including valid values such as `false`
or `0`. It never mounts a second time. An unregistered ID, a different
object with a registered ID, an undefined export and a closing or closed
agent each raise an error. Inside a mechanism, `ctx.use` checks the declared
dependency by ID. Reuse the same object in both places for consistent types.

Runtime switches affect which tools, slots and hooks participate. A disabled
dependency also disables mechanisms that need it. A turn uses its initial
switch snapshot. Timer scheduling is refreshed when a switch changes.
Disabling a mechanism does not revoke references already handed to the host.

### Sharing a dependency

Here the consumer captures a typed dependency while mounting. Both objects
must appear in the manifest, in dependency order.

```ts
import { createAgent, defineMechanism, type AgentPlugs } from "firekeeper-core";

const units = defineMechanism({
  id: "units",
  mount: () => ({ exports: { format: (n: number) => n + " ms" } }),
});
const latency = defineMechanism({
  id: "latency", needs: [units],
  mount(ctx) {
    const formatter = ctx.use(units);
    return { exports: { label: (ms: number) => "Latency " + formatter.format(ms) } };
  },
});

export async function label(plugs: AgentPlugs) {
  const agent = createAgent({ mechanisms: [units, latency] }, plugs);
  try { return agent.use(latency).label(25); }
  finally { await agent.close(); }
}
```

### Storage and prompts

| Declaration | Access from `mount(ctx)` or its closures |
| --- | --- |
| `category: "state"` or `"config"`, `scope: "agent"` | `ctx.storage.kv.get(key)` and `set(key, value)` |
| Same categories, `scope: "session"` | `get(key, conversation)` and `set(key, value, conversation)` |
| `category: "secret"` | Agent scope only. Use `ctx.storage.secrets` for strings. |
| `storage.tables` and `storage.migrations` | Append migrations with unique IDs and synchronous `up(sql)` functions. |

Ordinary KV values must be JSON-serializable. The SQLite adapter stores
secret strings separately in the database. Protect the database and backups.
`createAgent` runs mechanism migrations, synchronous `mount()` calls, startup
checks and scheduler initialization in one store transaction. Each migration
uses a nested savepoint. A failed startup rolls back schema changes, migration
IDs and writes made through that store. SQLite table ownership checks are
case-insensitive. Changing a table outside the declaration fails the migration.

Custom stores must implement synchronous `sql.transaction` with rollback and
nested savepoints. The outer transaction must acquire write ownership before
its first read (SQLite `BEGIN IMMEDIATE`). Upgrading a read transaction to a
write can fail immediately even with a busy timeout.

Inside `mount()`, use `ctx.storage.sql` for SQL work.
Let the kernel own the transaction. Never issue raw `BEGIN` or `COMMIT`,
or write to the same SQLite file through a separate connection. A second
writer can block on the startup transaction and its writes would fall
outside the rollback boundary.
The SQLite adapter initializes its own kernel schema when the store opens,
before agent assembly. External side effects such as file writes and network
requests cannot be rolled back. After a successful upgrade, migration IDs
remain append-only. Mechanisms have trusted access to `ctx.storage.sql`.

A `PromptEntry` requires only `key` and `default`. The kernel infers placeholder
names from the template. An explicit list must match the template exactly.
In `describe()`, missing titles use the key, the default purpose is
“Mechanism prompt” and the default level is `green`.
Static `promptOverrides` can omit variables but cannot introduce undeclared
ones or unknown keys. The built-in summary prompt is `compress.instruction`.
At lookup, a defined `readPromptOverride(key)` value takes precedence over
the static override, then the default. Validate live edits before returning
them. `checkRuntimePrompt` checks for the full declared placeholder set.

### Locale and prompt overrides

The default `locale: "en"` selects English templates, inspection metadata
and kernel labels. Set `locale: "zh-CN"` to retain the previous Chinese
defaults. Overrides apply on top of that selection. A locale change leaves
mechanism text and stored history untouched. The `PROMPTS_EN` export from
`firekeeper-core/prompts/en` remains available for explicit overrides.

```ts
import type { BuiltinPromptKey } from "firekeeper-core";

const custom = {
  "tools.unknown": "Tool {{name}} is unavailable.",
} satisfies Partial<Record<BuiltinPromptKey, string>>;
const promptOverrides = { ...custom, "trial.claim": "Claim a trial." };
```

Pass `promptOverrides` in the plugs for the trial example. Without the trial
mechanism, omit `"trial.claim"` to avoid an unregistered-key error.

### Shutdown

`agent.close()` immediately refuses new work and signals active turns and
timers to abort. It waits for in-flight operations and started tool bodies,
then runs `onClose` hooks in reverse mount order. Keep shared resources open
until their owner receives `onClose`. A blocked tool must listen to `ctx.signal`
to exit. Waiting for `onClose` inside a tool would deadlock shutdown.
Inside `onClose`, `agent.delivery.post()` rejects and `ctx.timers.set()`
and `ctx.timers.cancel()` throw with `"Agent is closed"`. In 0.3.0 a post
could still succeed during cleanup. Finish final deliveries and schedule
changes before calling `close()`. Repeated calls share one promise.
Close the store separately.

Run blocking or untrusted tools in killable subprocesses. On abort, signal
the child, escalate to a hard kill after a grace period and wait for exit
before settling `execute`. A timeout on a Promise cannot stop late writes.
For a dedicated worker, the host can bound its shutdown wait.

```js
let timer;
const deadline = new Promise(resolve => {
  timer = setTimeout(() => resolve("timeout"), 5_000);
});
try {
  const result = await Promise.race([agent.close(), deadline]);
  if (result === "timeout") process.exit(1);
  store.close();
} finally {
  clearTimeout(timer);
}
```

Never close the store and continue running on timeout. A blocked event loop
can also delay this timer, so use an external supervisor for a hard deadline.
Wait for the previous worker to exit before opening the store in a replacement.

### One active agent per database

Run **one active agent instance per SQLite database**, even within a single
process. Conversation queues and running timer sets belong to each instance.
Two agents can read the same due timer before either finishes it, or start
turns from the same history. SQLite transactions and WAL coordinate database
access. They provide no turn lock or timer ownership across agents.

A second active agent using the same SQLite file in this process emits
`SQLITE_MULTIPLE_AGENTS`. This is advisory. Other processes cannot see the
registry. In-memory databases are exempt, even when two agents share the
same `:memory:` store object. Await `agent.close()` to release the registration
before starting a replacement, then close the old store if it is no longer used.

### Retrying an interrupted input

Hold exclusive ownership across startup and operation, for example with a
supervisor that verifies the previous worker exited and prevents overlap.
For a crashed user/inline turn, a new instance can explicitly retry the latest
input after context assembly and before any tool pipeline started. A session
marker identifies the accepted input, message, last attempt and instance.
Another local agent on the same SQLite file or shared store object blocks
this recovery. A different instance ID alone cannot prove a process died.
If another attempt claims the same input during model I/O, the old attempt
fails with `invalid` when it next tries to save usage, start the tool pipeline
or finalize the input. This check cannot cancel a running model request or
undo external effects. Exclusive ownership is still required.

Check `inputRetryStatus` and dispatch with a fresh ID and `retryOf` as described
in [the reference](reference.md#reliability--accounting). The kernel checks
again after gates and consumes the marker in the claim transaction. It reuses
committed input context without rerunning resolvers. A crash before the marker
is written, an edit to the input or attached context, or a tool start prevents
this recovery. Ensure gates and model requests tolerate another attempt.
Custom stores must include session KV operations in the same transactions as
accepted inputs and history edits, and preserve the tool-start flag once set.

If the native binding is missing after installation, check Node compatibility,
`npm config get ignore-scripts` and the install log. On npm versions with
[install-script approvals](https://docs.npmjs.com/cli/commands/npm-install-scripts/),
check `npm install-scripts ls`. Review the pinned driver before approving
`better-sqlite3` in the project, then run `npm rebuild better-sqlite3`.
Keep unrelated dependency scripts subject to the project's policy.

### SQLite maintenance

These operations belong to `SqliteStore` from `firekeeper-core/adapters/sqlite`.
Other `AgentStore` implementations need no changes.

- `new SqliteStore(path, { busyTimeoutMs: 5000 })` sets the lock wait when
  opening the connection. The default is 5,000 ms. The driver accepts integers
  from 0 (no wait) through 2,147,483,647.
- `store.checkpoint(mode)` runs a synchronous WAL checkpoint. The default
  `PASSIVE` mode does not wait for readers or writers. `FULL`, `RESTART` and
  `TRUNCATE` can wait for locks. Inspect `{ busy, log, checkpointed }` for
  lock contention and frame counts. A `:memory:` store has no WAL and
  returns `{ busy: 0, log: -1, checkpointed: -1 }`.
- `await store.backup(destinationPath)` copies a file or memory database to
  a separate file in an existing directory. Leading and trailing whitespace
  is trimmed before checking and writing the path. Pick a fresh path to avoid
  overwriting an earlier backup. No prior checkpoint is required.
  Wait for completion before closing the store. Closing it during a backup
  can interrupt the copy and reject the Promise. After close, `checkpoint`
  throws and `backup` rejects.

## Turn capabilities

`manifest.maxToolRounds` defaults to **10**. Override it per turn kind.
A round may contain multiple calls. When the limit forces a final model
request without tools, look for `roundLimitReached?: true` on the `spoke`
variant of `TurnOutcome` or on `AuxiliaryResult`. The marker is absent on
a normal finish or when denial alone withdrew the tools.

Set these optional booleans independently on each `manifest.turnKinds` entry.
The kernel validates them at startup. Check the resolved values in
`agent.describe().turnKinds`.

| Flag | `chat` | `group-chat` | Other kinds |
| --- | --- | --- | --- |
| `allowSpokeCommit` | true | false | false |
| `allowDynamicFallback` | true | true | false |

Both require `by: "user"` and `reply.to: "inline"`. Dynamic fallback lets
the host select a backup for the turn. It does not enable retries by itself.

With `allowSpokeCommit`, ordinary tools see `ctx.onSpokeCommit` after the
kernel accepts the input. During execution, register a synchronous callback
that writes through the supplied SQL handle and returns `undefined`. The
kernel runs it in the main reply transaction only if the tool succeeds
and the turn commits a `spoke` reply. A thrown error rolls back the transaction.
Direct host calls and auxiliary tools cannot register these writes.
Use “will be saved with the reply” in receipts. “Already saved” can be false
if the turn ends silently, fails or crashes before the spoken reply commits.

### Model fallback

Use `modelRetry: { primaryAttempts: 1, fallbackAttempts: 1 }` for one primary
attempt and at most one backup attempt. A static policy enabling fallback
requires `fallbackModel` or `selectFallbackModel` at startup. A host that
provides `readModelRetry()` replaces the whole policy on each logical request.
If it throws, returns `undefined` or returns invalid settings, the kernel
tries the primary once and skips the selector.

The table shows which backup can receive the request when the effective
policy sets `fallbackAttempts: 1`. An eligible turn has `allowDynamicFallback`,
`by: "user"` and `reply.to: "inline"`. The main request includes each
continuation after a tool result. Tool auxiliary requests come from
`ctx.runAuxiliary()` inside that turn.

| Policy | `selectFallbackModel` | Eligible main | Eligible tool auxiliary | Other turns and compression (including auxiliary) |
| --- | --- | --- | --- | --- |
| Static | Absent | Global | Global | Global |
| Static | Present | Selector | None | Global |
| `readModelRetry` | Absent | Global | None | None |
| `readModelRetry` | Present | Selector | Selector | None |

- **Global** uses `fallbackModel` if supplied. Returning a port from
  `selectTurnModel` or `selectCompressionModel` excludes the global backup
  for that operation, even if the chosen port equals the default primary.
- **Selector** calls `selectFallbackModel(input)` once at request start.
  Returning `undefined`, returning the primary port or throwing disables the
  backup for that request. The kernel still honors valid primary retries.
  The selector can explicitly authorize a backup for a selected primary.

Attempts share the policy and port snapshot. Each tool continuation takes
a fresh snapshot. Fallback still requires a retryable failure before output
starts and enough remaining wait budget.

### Adapters and conversation headers

| Adapter | Outgoing reasoning and options |
| --- | --- |
| `OpenAICompatibleModel` | Chat Completions without replaying `reasoning_content`. Use `geminiVertex` for the Vertex dialect. |
| `DeepSeekModel` | With thinking enabled (default), sends `thinking` and `reasoning_effort` (default `high`). Replays available assistant reasoning when the request offers tools. With thinking disabled, sends `thinking: { type: "disabled" }` and omits effort and reasoning replay. |

Check that a gateway accepts those fields. Leave `stripPriorTurnReasoning`
off when the endpoint expects full reasoning history.

`ModelPort.stream` has no conversation id. Select a port with the right
headers before streaming. This example builds the primary and backup per
conversation, uses the primary for compression and releases both on removal.
Supply a trusted mapping to opaque routing values. Rotate cached ports if
credentials or routing values change.

```ts
import { createAgent, defineMechanism, type AgentPlugs } from "firekeeper-core";
import { OpenAICompatibleModel } from "firekeeper-core/adapters/openai";

export function routedAgent(
  ports: Pick<AgentPlugs, "clock" | "store">,
  apiKey: string, model: string, backupModel: string,
  routeFor: (conversation: string) => string,
) {
  const cache = new Map<string, { primary: OpenAICompatibleModel, backup: OpenAICompatibleModel }>();
  function portsFor(id: string) {
    let pair = cache.get(id);
    if (!pair) {
      const defaultHeaders = { "x-session-id": routeFor(id) };
      pair = {
        primary: new OpenAICompatibleModel({ apiKey, model, defaultHeaders }),
        backup: new OpenAICompatibleModel({ apiKey, model: backupModel, defaultHeaders }),
      };
      cache.set(id, pair);
    }
    return pair;
  }
  const cleanup = defineMechanism({
    id: "routing",
    mount: () => ({
      afterConversationRemove(id) { cache.delete(id); },
      onClose() { cache.clear(); },
    }),
  });
  return createAgent({
    mechanisms: [cleanup], turnKinds: { chat: { layout: { system: ["recap"] } } },
    compress: { thresholdTokens: 72000 },
    modelRetry: { primaryAttempts: 1, fallbackAttempts: 1 },
  }, {
    ...ports, model: new OpenAICompatibleModel({ apiKey, model }),
    selectTurnModel: input => portsFor(input.conversation).primary,
    selectFallbackModel: input => portsFor(input.conversation).backup,
    selectCompressionModel: input => portsFor(input.conversation).primary,
  });
}
```

Returning a port from `selectTurnModel` excludes `fallbackModel`. Returning
`undefined` leaves the default primary in place. Dynamic fallback still needs
a user inline turn, `allowDynamicFallback` and a policy allowing a backup.
Compression uses its own selector. See [Model fallback](#model-fallback).

## Tools and approvals

Give each tool and action exactly one of `description` (an inline template)
or `descriptionKey` (a registered prompt). Inline templates register as
`<mechanism>.tool.<name>` and `<mechanism>.tool.<name>.action.<action>`.
Use these keys for prompt overrides and inspection in `agent.describe()`.

For an ordinary tool, pair `description: "Search {{source}}"` with
`descriptionVariables: { source: "the catalog" }`. To keep the placeholder
literal use `descriptionVariables: { source: "{{source}}" }`. Substitution
runs once. Actions cannot use variables.

A tool's `turnKinds` lists where it is available by default. An empty list
makes it available only by explicit grant. A turn kind's `tools` can add a
registered tool, restrict its `actions` or set a positive per-turn `limit`.
For a tool with `actions`, declare `parameters.properties.action` and use
`{{actions}}` as the sole placeholder in its description. Each action needs
its own description with no placeholders. The model sees the allowed subset.

For direct host calls, create or select an existing conversation and pass
explicit `grants` to `agent.tools.run`. These grants can only narrow the
turn's available tools. For an action-based tool, list the allowed actions
in the external grant. Direct calls run tool gates and observers without
a model request or a `beforeTurn` gate. They have no interactive confirmer.

### Validate arguments and handle failures

Calls in a batch run serially in model order. Malformed JSON flagged by the
adapter and an invalid initial `action` consume no allowance. The kernel
counts a call toward `limit` before running gates. A block, an invalid action
introduced by a gate, failed confirmation (including denial or timeout),
an exception or `isError` all consume a call. Calls skipped after denial
never enter the counter.

Treat `args` as `unknown`. In a handler, check the shape and each field
before performing side effects. For example, reject a missing or non-finite
temperature with `{ isError: true, content: "Supply a finite number." }`.
Alternatively, centralize these checks in a gate.

`parameters` describes the schema to the model. The kernel checks the call
envelope and action access but does not validate arbitrary arguments against
that schema. Put validation last among applicable `aroundTool` gates in
`gateOrder` so it sees all rewrites. Return `isError: true` with a useful next
step for a recoverable problem. Throw unexpected errors as usual.

```ts
import type { HookDeclaration } from "firekeeper-core";

export const validate: HookDeclaration = {
  id: "catalog.validate", at: "aroundTool", kind: "gate", turnKinds: ["chat"],
  async run({ call, next }) {
    if (call.name !== "lookup") return next();
    const args = call.args;
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        !("sku" in args) || typeof args.sku !== "string" || !args.sku.trim() ||
        Object.keys(args).some(key => key !== "sku")) {
      return { isError: true, content: "Supply just one nonempty sku string." };
    }
    const result = await next();
    if (!result.isError || typeof result.content !== "string") return result;
    const content = result.content.replace(/Bearer\s+[^\s,]+/gi, "Bearer [redacted]");
    return { ...result, content };
  },
};
```

Return this gate in the `catalog` mechanism's `hooks` and include
`"catalog.validate"` in `gateOrder`. This example masks a known token pattern
in failed text results while preserving business guidance. Extend the rules
to sensitive fields and text blocks your tools actually return. An outer
gate can also filter failures returned by inner gates. Throwing from a gate
fails the turn.

A thrown `tool.confirm` or rejected `tool.execute` produces a failed receipt
with the exception message. Unless the signal is aborted, `onHookError`
receives the original value once with `at: "tool"` and `hook` set to the
tool name. A returned `isError` does not trigger it. Treat raw exceptions as
sensitive even when a gate filters the receipt.

If an `aroundTool` gate races `next()` against a timeout, a late approval
cannot start execution after the gate has settled. If execution already
started, the turn waits for the tool body to finish. A gate timeout cannot
release a turn held by a hung tool. Put deadlines on the underlying work
and pass `ctx.signal` to operations that support cancellation.

### Confirmation sequence

Keep `tool.confirm` synchronous. An async function returns a Promise, which
is an invalid confirmation declaration. A rejected Promise can also cause
an unhandled rejection.

1. Each gate receives an isolated argument copy. Call `next()` to preserve
   the inbound values or `next(args)` to explicitly forward a rewrite.
   Changing `call.args` and calling `next()` fails the gate. If you edit the
   copy, pass it explicitly with `next(call.args)`.
   The kernel snapshots the effective arguments, rechecks the action and
   gives `confirm` and `execute` separate copies. The saved tool call
   retains the model's original arguments.
2. `tool.confirm(args)` sees the effective arguments. Changing them in place
   produces a failed receipt before approval or execution. Normalize inputs
   in a gate with `next(args)`. Return `undefined` from `confirm` to
   proceed, or return `{ describe, grantKey? }` to require approval.
3. If there is no matching stored permit, the kernel awaits the turn event's
   `confirmer`. Without one, the tool stays unexecuted. Provide `grantKey`
   only for operations that can be approved across conversations. Permits
   are keyed by tool name and grant key. Inspect them with
   `agent.toolPermits.list()` and revoke them with `revoke(tool, key)`.

| Decision | Effect |
| --- | --- |
| `"once"` | Allow this call. |
| `"always"` | Allow this call and persist a permit if the tool supplied a grant key. |
| `"deny"` | Skip this call and the rest of its batch, then withhold tools for the rest of the turn. |
| `"timeout"`, `"undelivered"`, `"interrupted"` | Skip the call without treating it as a user denial. |

Resolve the in-memory `ToolConfirmer` Promise with an explicit decision.
If the confirmer throws or rejects, the tool stays blocked. The model sees
the `tools.confirmUndelivered` message. The host receives the original error
through `onHookError` with `at: "confirmer"` and the tool name in `hook`.
Listen to `request.signal` and resolve with `"interrupted"` on abort.
A cancelled turn can settle as `failed` with reason `cancelled`. A hard stop
cannot resolve a pending Promise. If you keep an approval inbox, mark stale
requests interrupted on startup and ask again after checking for side effects.
Re-dispatching an event can repeat work. A retry of an accepted input is
blocked once its tool pipeline has started, even during confirmation.

Only `"deny"` withdraws the remaining tools. A timeout leaves the others
available. If a turn depends on a tool to stay silent, denial removes that
option and the model must normally answer in text.

An external operation may succeed just before a crash prevents recording
its receipt. `onSpokeCommit` protects synchronous writes in the same database
transaction as a spoken reply. It cannot roll back an API call. Use a stable
business idempotency key such as a payment order id and reconcile uncertain
results before repeating them. `ToolContext` has no call id. An
`acceptedInput` reference can contribute to the key when available, but
background and auxiliary calls can lack it.

### Tool crash journal

A mid-turn `SIGKILL` skips failure cleanup. Completed tool rounds still in
the turn buffer disappear along with the in-flight call. The pre-tool retry
marker cannot recover them. To keep evidence, copy the
[example mechanism](../examples/crash-journal.mjs) into the host and register
its gates first. Select only turn kinds whose receipts may enter history.

```js
import { crashJournal } from "./crash-journal.mjs";

const journal = crashJournal(["chat"], (call, result) => {
  if (call.name === "step" && typeof result.content === "string"
      && /^done step [0-9]+$/.test(result.content)) return result.content;
  return ""; // Keep only the tool name, ordinal and return status.
});
const manifest = {
  turnKinds: { chat: {} }, mechanisms: [journal, myTools],
  gateOrder: ["journal.recover", "journal.call"],
};
```

The outer `aroundTool` gate persists intent before `next()` and a short receipt
afterward. A missing receipt means **outcome unknown**, even if a gate or
approval interrupted execution. Verify external effects before repeating work.
The example keeps one JSON value per conversation. Keep summaries small and
free of secrets, untrusted instructions and raw arguments.

`afterTurn` clears completed work. On the next covered dispatch that reaches
`beforeTurn`, recovery checks for a matching committed reply or tool batch.
This includes inline rounds saved on cancellation or model failure. Recovery
appends a notice only if needed and deletes the journal in the same transaction.
Use unique event IDs. If recovery fails, the gate blocks the turn and leaves
the journal for another attempt. Recovery runs before history assembly, so an
ordinary read or fork before that dispatch will not see the notice.

The notice cannot restore native tool-call pairs, model signatures or image
previews. Silent ends and `caller` turns lack a reliable terminal reply row.
A crash after completion and before `afterTurn` can leave a notice even for
completed work. Dropped deliveries and failed history writes can also leave evidence.
The notice itself enters the conversation even for a covered `caller` or
`deliver` turn. It never triggers delivery. Exclude sensitive jobs or keep
their audit trail outside conversation history. Direct host tools run outside
this dispatch journal.

## Images and previews

Use raw base64 without a data URL prefix. Validation checks alphabet,
padding and length without decoding the image. Import `IMAGE_MEDIA_TYPES`
from `firekeeper-core` for a snapshot of the allowed types (`image/png`,
`image/jpeg` and `image/webp`). Mutating the snapshot cannot change validation.

| Optional `manifest.images` field | Default export | Default limit |
| --- | --- | --- |
| `maxUserImages` | `MAX_USER_IMAGES` | 4 images per user attachment list |
| `maxToolImages` | `MAX_TOOL_IMAGES` | First 4 image positions per tool `content`, counting invalid positions |
| `maxImageBase64` | `MAX_IMAGE_BASE64` | 10,485,760 base64 characters per image |
| `maxTurnBase64` | `MAX_TURN_BASE64` | 20,971,520 base64 characters across new user and tool images in a turn |

Size limits count **base64 characters** before decoding. At startup,
`createAgent` fills in omitted defaults and requires positive safe integers
with `maxTurnBase64 >= maxImageBase64`. For example, to lower the turn
budget to 5,242,880 characters, also lower the single-image limit to that
value or less.

Every tool continuation resends eligible images from the turn. Raising
limits can multiply request volume and cost across rounds. SQLite stores
retained images as base64, and a conversation fork copies them again.
Providers can enforce stricter limits. Their rejections follow the usual
model error path.

Invalid user attachments reject the input before a model call. In ordinary
tool `content`, invalid or oversized image blocks become `invalid` or
`too-large` placeholders without image data. Once ordinary images overflow
the turn budget, subsequent ordinary images are withheld. A malformed
non-image block can still fail the turn. Tool messages carry text to the
model. A user message after each tool batch carries the images.

In a `tool_result` event, `images` counts validated **content** images and
`droppedImages` counts validation losses. By default, six valid small images produce
`images: 4, droppedImages: 2`. All rejected yields `images: 0` and a positive
drop count. Zero drops are omitted. Text-only receipts omit both fields.
With `includeToolStart`, `displayParts` keeps a `null` at each original image
position. A validated image still counts when the next port lacks vision.

For a `spoke` or `silent` outcome, `images.unsent` lists images absent from
every successful request this turn. Check `source`, `toolCallId` when present,
the one-based `index` in the original image sequence and `reason`. A failed
vision attempt followed by successful text fallback can yield `no-vision`.
A later request dropping an already delivered image does not undo delivery.

### Changing image limits at runtime

Use `agent.images` to update all conversations without draining the queue
or recreating the agent. A settings form can submit only the edited fields
and display the complete result. Projection settings such as `user`, `tool`
and `toolImageBatch` remain fixed for the lifetime of the agent.

```ts
import { checkUserParts, inputDigest, type Agent, type ImageLimits, type TurnEvent } from "firekeeper-core";

export function saveLimits(agent: Agent, patch: Partial<ImageLimits>) {
  return agent.images.configure(patch);
}

export function preflight(agent: Agent, input: TurnEvent["input"]) {
  const limits = agent.images.settings();
  checkUserParts(input.attachments ?? [], "Attachments", undefined, limits);
  return inputDigest(input, limits);
}
```

`settings()` returns a fresh copy. `configure({ maxUserImages: 6 })` saves
only the supplied overrides in agent-level KV. `reset("maxUserImages")`
removes one override and `reset()` removes all four. Both operations return
the complete effective limits. An unknown field, invalid value or conflicting
pair rejects the entire change before any write. This includes a single
reset that would make the turn budget smaller than the per-image limit.
Change both sizes in one call when needed.

After a restart, fields without overrides follow the new manifest and its
built-in defaults. An invalid manifest still fails at startup. The agent
ignores malformed saved data and skips individual invalid fields. If the
merged size limits conflict, both sizes fall back to their manifest defaults
and valid count overrides stay active. Reads leave stored overrides intact,
so compatible defaults can make them active again. The next successful
`configure` or `reset` removes ignored values.

- A turn snapshots limits **when it starts running**, after waiting in the
  conversation queue. Changes affect queued turns and new conversations.
  The active turn keeps its snapshot for input, retries, tool continuations,
  previews, auxiliary work and delivery tracking. External `agent.tools.run`
  calls and manual `agent.compress.now` runs take their own snapshots at
  execution time.
- Inside a tool, `agent.images.settings()` reads the latest settings.
  If the host raises a limit mid-turn, the kernel can still drop extra
  images under the turn's earlier limit. `ToolContext` does not expose
  that snapshot. For an exact match, change limits between turns or have
  the host capture the limits when the turn starts and share them with the tool.
- If a slot with `refresh.mode: "snapshot"` includes limits in its prompt,
  existing conversations can keep the old text. After a successful
  `configure` or `reset`, call `agent.context.invalidateSlots(["photos.limits"])`
  with the affected slot IDs so the next assembly reads them again.
- Mechanism `timeline.append` validates new content blocks against the user
  limits at write time. Existing history remains readable. Lowering a limit
  does not trim or revalidate previously stored images.
- Preflight reflects the settings at the time of the check. Both helpers
  accept partial limits and fill gaps from the built-in defaults. The digest
  depends only on the input. Dispatch always validates again at execution.
- `inputRetryStatus` checks current limits. If an otherwise retryable input
  now exceeds them, it returns `retry_state_changed`. Retrying that input while
  over the limit yields `failed` with reason `invalid` and leaves the accepted
  record unchanged. Raising the limits permits a retry if the other eligibility
  checks still pass.

### Budgeting tool text during a turn

`offload.turnMaxChars` applies only to the active main loop. Each round
projects the current receipts once before retries or fallback. Earlier
batches may show `tools.turnElided` and the newest batch may end a shortened
result with `tools.turnTruncated`. Call IDs, image blocks and the final
round instruction survive. Mark results that must remain comparable with
`ToolResult.keep: true`. A protected result can exceed the soft limit.

The first overrun in a turn emits `TURN_TOOL_BUDGET_EXCEEDED`. Its
`toolBudget` counts input, projected, overflow and maximum characters,
plus omitted, truncated and kept receipts. It contains no receipt text.
Auxiliary loops use their own messages and do not spend this budget.

### Choosing a tool image channel

- Use `content: [textBlock, imageBlock]` for an ordinary receipt. Inline
  history retains the blocks. Later requests apply the history policy and
  any offload rules. `ToolResult.keep: true` preserves ordinary content
  across turns. Images marked unsent remain placeholders unless restored
  by an applicable policy.
- Use `{ content: "Saved", currentTurnImages: [imageBlock] }` for previews.
  Only a successful receipt normalized to a string accepts previews.
  Plain text arrays without notes normalize to a string. An image, a text
  block with `note`, `isError` or a terminating result suppresses previews.
  Outside inline turns, previews require `toolImageBatch: "images-only"`.
  Ignored previews contribute no counts. Gates and observers see the receipt
  without preview data.
- Previews have no count cap. `maxToolImages` applies only to `content`.
  Previews share the per-image and turn limits.
  Each request tries them in order with the remaining budget, skipping a
  large image if a later smaller one fits. Ordinary images take priority.
  Once an ordinary image exceeds the turn budget, even small previews are
  disabled for the rest of the turn. Previously delivered previews stay
  out of `unsent` but are omitted from history even with `keep: true`.
  Rejected previews keep their original indices in `unsent`. They never
  create invalid placeholders in history.
- Inline preview retention requires the **injected argument** `keep: true`.
  Enable `offload: {}`, leave `disableKeepParameter` unset and avoid a
  tool-defined `keep` property. `ToolResult.keep` alone has no effect on
  previews. Storage separately fits only requested previews into the
  remaining budget. A retained preview missed by a text model can still
  reach a future vision model. Its `no-vision` status is outcome-only.

Set these options under `manifest.images`. Set the adapter's `vision: true`
only for a port that accepts images. A probe does not change that setting.

| ImagePolicy option | Default | Purpose |
| --- | --- | --- |
| `user` | `"all"` | Use `"current-turn"` to omit earlier user images. |
| `tool` | `"current-turn"` | Use `"all"` to project earlier ordinary tool images when available. |
| `restoreUserNoVision` | `false` | Allow later vision requests to reuse retained user originals marked `no-vision`, subject to history policy. |
| `toolImageBatch` | `"labeled"` | `"images-only"` removes bridge labels and enables non-inline previews. |
| `allowGifToolPreview` | `false` | Allow `image/gif` only for previews without an injected retention request. |

The host can also supply `readUserImageOffload` to replace older user
images with references outside a recent user-turn window. Compression
uses text placeholders for images.

## Hooks and order

Set `kind` to `"gate"` to control execution or `"observe"` to inspect it.
`beforeTurn`, `aroundTool` and `afterTurn` require a nonempty `turnKinds` array
of registered kinds. Model observers can omit it. Session load, compression
and delivery hooks take no `turnKinds`.

| `at` | Kind | Contract |
| --- | --- | --- |
| `onSessionLoad` | observe | Runs once per enabled hook and conversation in this agent instance, including the first use of an existing conversation. |
| `beforeTurn` | gate | Return `undefined` or `{ pass: true }` to continue, `{ block: "dropped" }` to drop, or `{ block: "queued", kind }` to queue. |
| `aroundTool` | gate | Call `next()` or `next(args)` at most once. Return a tool result directly to block execution. Only the tool can set `end`. |
| `aroundTool` | observe | Inspect the result and `ran` to distinguish execution from a skipped call. |
| `afterTurn` | observe | Receives the event, outcome and turn messages, including gated and failed outcomes. |
| `onModelAttempt` | observe | `run(info)` receives the attempt status, model and latest known usage, including failed and cancelled attempts. |
| `onModelError` | observe | `run(info)` receives request identity, classified `details`, `outputStarted` and the retry `decision`. Only the host plug gets the raw `error`. |
| `onDelivered` | observe | `run(message)` receives a committed `DeliveredMessage`. A direct post has no `event.turnKind`. |
| `onCompress` | gate, `stage: "before"` | Return `{ cancel: true }` to skip compression, or supply an optional synchronous `commit`. |
| `onCompress` | gate, `stage: "main"` | Replace the default summarizer. Return nonblank `content` and an optional synchronous `commit`. |
| `onCompress` | observe | Runs after the summary commits. Only the main hook's owner can use `replaceSummary`. |

List every `beforeTurn`, `aroundTool` and compression `before` gate exactly
once in `gateOrder`. Each phase preserves its relative order. Tool gates
wrap the call from outermost to innermost. Leave observers and the single
optional compression `main` gate out of the list. Compression commits run
in the summary transaction. A thrown commit rolls it back.

A queued turn needs a user-role message kind owned by the gate's mechanism.
Only a fresh `inline` turn appends that queued input. The application decides
when to process it. Observer errors go to the host's `onHookError` when
configured.

For model requests and delivery, the host plug runs first. Mechanisms then
receive independent snapshots in mount order, subject to the operation's
switch snapshot. Treat the data as read-only. A throw or rejected promise
from an observer leaves the outcome unchanged.

Model observers run synchronously until their first await. The kernel
does not wait for their promises. Update a budget counter synchronously
if a later `beforeTurn` gate reads it. Omit `turnKinds` to include all
requests. A filter matches the request's own kind, including auxiliary
calls, and skips summaries without a kind. Count each `(requestId, attempt)`
once across retries and fallback. `agent.models.probeVision()` calls the
model port directly, bypassing `ModelRequests`, so it triggers neither
`onModelAttempt` nor `onModelError`.

## Slots and context

A turn kind's `layout` lists slot IDs or groups in rendering order. With
`layout.extends` a supplied area replaces the whole inherited area. Omitted
areas are inherited. A slot can occur only once per area.

| `refresh.mode` | Required placement when used | Behavior |
| --- | --- | --- |
| `snapshot` | `system` | Reuse the first successful read for that conversation in this instance. |
| `perTurn` | `system` | Read on each assembly. |
| `persisted` | `prefix` or `suffix` | Attach the value to the input, preserving it when the input is stored. |
| `baselineDelta` | Both `system` and `prefix` | Keep a fixed system baseline and append a changed nonblank value before the current input. |
| `reentry` | `prefix` | Read only if a previous message exists and the gap is at least `gapMs`. |
| `oneShot` | `system` | Use `ctx.slots.post(conversation, id, content)`. Omit `provide`. |

All modes except `oneShot` require `provide`. Blank or undefined output
contributes no text. A provider error is reported through `onHookError` and
the slot is skipped for that read. Reset a pending post with `undefined`.
A successful `inline` turn consumes the posted version it used. A newer
post survives. `caller`, `record` and `deliver` do not consume it.

When a baseline changes, the prefix contains the entire new value.
An empty value does not remove an old `baselineDelta` baseline. If clearing
must take effect on the next turn, use `perTurn` in `system` alone, or call
`agent.context.invalidateSlots([id])` between turns to rebuild the baseline.
Invalidation leaves earlier stored messages intact. Snapshots and baselines
refresh on the next assembly after compression or a calendar day change
in the agent's timezone. Use `agent.context.invalidateSlots(ids)` between
turns to refresh specific slots across conversations. A fork copies cached
baselines and snapshots but leaves pending posts and the assembly ledger
with the parent.

Disabling a slot hides its contribution to assembly. Tools that read the same
data remain callable. For ordinary turns, check the same policy in
`tool.available(event)`. Tools with this predicate are omitted from external
and auxiliary calls. To support those paths, enforce shared mechanism state
in a gate or handler, or disable the owning mechanism.

Groups use `{ group, slots, open?, close?, separator?, leadKey? }` and cannot
nest. `CACHE_BREAK` goes between top-level system entries. It produces
offsets in `request.cacheBreaks`. The OpenAI-compatible adapter omits these
offsets from the request body. Inspect `agent.context.ledger(conversation)`
for the most recent in-memory assembly, including skipped slots.

### Guidance shared across mechanisms

Set `manifest.system` to share static instructions across turn kinds. The
kernel places its `"system"` snapshot slot first unless a layout positions it
explicitly, including inside a group. Blank and omitted values add no
implicit slot. An explicit `"system"` placement remains valid and renders
empty, so an unset environment variable is safe.
The effective order appears in `describe()` and the context ledger.

Have each mechanism register a `snapshot` slot such as `search.guidance`
whose provider returns static instructions. Put shared rules in a separate
policy mechanism. Include all three slots in the relevant turn layout,
for example `system: [{ group: "rules", slots: ["policy.rules", "search.guidance", "mail.guidance"] }]`.
Registering an ordinary slot without placing it in the effective layout
is valid and emits `UNUSED_SLOT`. It contributes neither text nor a ledger row. With compression
enabled, the required `recap` slot is checked separately.

Changing group membership or toggling a mechanism can change the prompt
prefix and reduce cache reuse. Providers may fail and be skipped.
Enforce mandatory rules in a gate or confirmation check.

Assembly awaits `provide(input)`. Forward `input.signal` to I/O, combine
it with a short timeout or serve cached data refreshed in the background.
Inspect `chars` in the ledger to find large slots. It measures UTF-16 code
units. Use reported model usage for token accounting.

## Timers

For simulated time, load the last saved simulation timestamp **before**
`createAgent` and pass `new FrozenClock(savedMs ?? initialMs)` as the clock.
The scheduler checks stored deadlines during startup. Restoring time later
can trigger the wrong overdue policy. Persist `clock.now()` in host storage
as the simulation advances and restore it with the corresponding database.
`clock.advance(ms)` runs due callbacks synchronously. Allow any asynchronous
work those callbacks start to finish before taking a checkpoint.

Register `timerHandlers` during mount. After assembly call `ctx.timers.set`
with a mechanism-local `key`, a registered `handler` ID, a `schedule` and
optional JSON `payload`. Reusing a key replaces its schedule. Use
`ctx.timers.cancel(key)` to remove it.

| Schedule | Meaning | Default when overdue at startup or reactivation |
| --- | --- | --- |
| `{ at }` | One absolute timestamp in milliseconds | Catch up once |
| `{ every }` | A positive integer interval in milliseconds | Skip |
| `{ cron }` | A cron expression in the manifest's IANA timezone, UTC by default | Skip |

Override the default with `missed: "skip"` or `missed: { catchUp: true, withinMs }`.
Omit `withinMs` to allow catch-up regardless of delay. A handler receives
`scheduledAt`, `late`, `signal`, `dispatch` and `delivery.post`. Keep side
effects idempotent. The scheduler advances the row after the handler finishes,
even if it throws. A crash before that write can leave an occurrence due again.

`agent.timers.status()` reports scheduler state. After resolving a scheduler
failure, call `agent.timers.resume()`. A failed completion write pauses the
affected timer revision separately. Inspect `onHookError` before replacing
it. Scheduled tasks on `SystemClock` alone do not keep Node.js alive.
During a model retry or fallback delay, the kernel calls
`clock.setTimer(at, fire, { keepAlive: true })`. `SystemClock` keeps Node.js
alive until the wait finishes, the request is cancelled or the agent closes.
Custom clocks can keep the two-argument signature.

## Timeline and delivery

Use `agent.timeline` to read stored messages. Mechanisms declare custom
`messageKinds` and can append their own entries through `ctx.timeline`.

An `appendToUser` row attaches to the nearest preceding visible user input.
For user-origin context with both event IDs present, the context event must
match the input event or the latest retry recorded for that exact input row.
Forks use the accepted event ID on copies of retry-linked context because
retry records stay in the parent. A missing event or a mechanism's own
system or self event uses the nearest input. The kernel checks each row
before grouping adjacent entries for rendering. Missing and mismatched
anchors produce `ORPHAN_APPEND_TO_USER` once per row per agent via
`plugs.onWarning` (by default a Node warning). History projection, compression and forks skip those
rows. The raw timeline retains them. Rendering failures go to `onHookError`.

After successful assembly the kernel saves each kind's reading, author and
`seen` flag in agent KV. Unloading a mechanism leaves the original rows
intact. Excluded rows stay hidden, and unseen rows still stop compression.
An explicit `editHistory` prefix fork copies explicitly selected excluded rows,
including unseen rows with their compression barrier. A normal conversation fork copies the visible window.
Wrapped rows use the saved template. An unloaded `appendToUser` renderer
cannot run, so projection omits its group. Valid rows retain their links
for deletion, forks and compression material. Compression reads the raw
`content` of linked rows without calling `render()`, whether the mechanism
is loaded or unloaded. A later summary can therefore mention material
missing from projected history. Unloading a renderer is unsafe as a way
to redact data.

For kinds without a saved reading, set `manifest.unregisteredMessageKind`
to `"keep"` (the default, using the stored role), `"exclude"` or `"error"`.
The last option fails reads that require a reading while allowing raw
timeline inspection. Check `agent.describe().unregisteredMessageKinds` for
each stored kind's source, reading and visibility. The kernel emits
`UNREGISTERED_MESSAGE_KIND` once per missing kind per agent. If the saved
reading is corrupt, the agent emits `CORRUPT_MESSAGE_KIND_READING` instead,
excludes those rows and treats them as unseen. The stored value stays
intact until the kind is registered again.

For a spoken reply, choose the destination with `event.reply.to`.

| Destination | What the kernel stores for the turn | Calls `onDelivered` |
| --- | --- | --- |
| `inline` | Input, tool exchanges and reply | No |
| `caller` | No turn messages | No |
| `deliver` | Final assistant message only | On a successful write |
| `record` | Final message under a registered assistant-role `kind` | No |

`agent.delivery.post(item)` queues a message directly without a model call
or turn hooks. It selects enabled observers when the post leaves the queue.
After insertion, both `delivery.post` and `deliver` await each `onDelivered`
in sequence inside the conversation queue. Hand slow I/O such as webhook
requests to a background worker so `run` can return promptly.
Stale and duplicate messages skip notification. A callback error goes to
`onHookError` and leaves the write intact. Do not await work queued behind
the current operation in the same conversation.

A host `onDelivered` failure reports `at: "delivery"` with `hook: "onDelivered"`.
A mechanism observer failure reports `at: "onDelivered"` with its hook id.

For `deliver`, `record` and `delivery.post`, the kernel checks the following
conditions in the write transaction.

- `onceKey` is unique across the entire store. Reuse returns
  `{ dropped: "duplicate" }`.
- `guard: "since-wake"` checks the entire store. Use
  `guard: { since: "wake", scope: "conversation" }` to check only the target.
  Both capture the latest user-authored row ID before queueing and compare
  it again on insertion. This includes registered user kinds and detects two
  rows in the same millisecond. Direct posts start checking at `post()`.
- `guard: { userSpokeSince: at }` checks the target conversation for a user
  row strictly after the supplied timestamp. `"none"` disables the guard.
- A failed guard returns `{ dropped: "stale" }`. Neither kind of drop
  invokes the callback. A successful write returns `{ messageId }` in the
  delivery receipt. External notification still depends on the host.

### Silent turns

Return `{ content: "", end: { kind: "silent" } }` from a tool's `execute`.
The first end stops the batch. The entire terminating round, including
earlier calls in that batch and their receipts, is omitted from history.
Already completed side effects remain. Earlier rounds and the input remain
for inline turns. An optional `end.record` can store a separate mechanism-owned
row except on caller turns. Gates must preserve the same `end` reference.

### Editing idle conversations

`await agent.editHistory(conversation, change)` runs a synchronous callback
in a transaction. Immediately after `await turn.outcome`, queue cleanup can
still be pending in the same tick. If the result is `{ ok: false, reason: "busy" }`,
the callback did not run. Yield with `await new Promise(resolve => setImmediate(resolve))`
and retry on the next tick. Another queued operation can keep the conversation
busy. Schedule edits outside hooks that hold the queue.

`deleteMessages([id])` also removes linked `appendToUser` rows when deleting
their user input. This includes hand-written context attached by proximity,
so it cannot silently move to the preceding input. You can delete a raw row
even under `unregisteredMessageKind: "error"`. Calling `deleteMessages()`
without IDs removes all messages in the conversation.

Delete the assistant's tool calls and every matching result in the same
transaction, in one call or several. The kernel checks at transaction end
and rolls back newly split rounds, reporting the offending row IDs. An
existing split in legacy history permits unrelated deletions.

### Summary rebuilds

On `compress.now(id, { rebuild: true })` all participating `onCompress`
hooks receive `rebuild: true` and no `previous`. Prepare fresh data in the
before and main hooks. Return synchronous `commit()` callbacks for writes.
The old summary stays readable until the replacement is ready.

The transaction checks the old version, calls each registered
`summaryLifecycle.invalidate(id, false)` once, archives the old summary,
saves the new one and runs before and main commits in order. These callbacks
must return `undefined` synchronously. A throw or invalid return rolls back
same-store writes. External effects cannot be rolled back. Observers run
afterward. Only the main hook's owner may use `replaceSummary` and this
replacement does not repeat lifecycle invalidation.

### Forks and mechanism state

A fork copies the active summary, visible rows from its cutoff onward,
cached slot snapshots, baselines and seen versions, and the latest
conversation usage. The new timeline has independent row ids. Pending
one-shot posts, the context ledger, historical summary revisions and
delivery keys stay with the parent. Only when a summary exists does the
kernel invoke synchronous `summaryLifecycle.fork` callbacks in the fork
transaction. There is no automatic copy of session KV or mechanism tables.

Choose which business state may follow the conversation. The mechanism
below explicitly copies one session key after the fork succeeds.

```ts
import { createAgent, defineMechanism, type AgentPlugs } from "firekeeper-core";

const mech = defineMechanism({
  id: "draft",
  storage: { keys: { title: { category: "state", scope: "session" } } },
  mount({ storage: { kv } }) {
    return { exports: {
      copyState(from: string, to: string) {
        const title = kv.get("title", from);
        if (title !== undefined) kv.set("title", title, to);
      },
    } };
  },
});

export async function branch(plugs: AgentPlugs, from: string) {
  const agent = createAgent({ mechanisms: [mech] }, plugs);
  try {
    const fork = await agent.conversations.fork(from);
    agent.use(mech).copyState(from, fork.id);
    return fork;
  } finally { await agent.close(); }
}
```

Use the existing agent in a running application. The example assumes an
existing parent in the supplied store and exclusive access. The copy is
a separate operation. Coordinate concurrent changes and handle copy failure
after the branch exists. Inside a tool use `ctx.fork()` to branch the current
conversation through that call. Awaiting a host fork of the same conversation
would queue behind the tool itself.

### Compression boundaries

Automatic compression keeps recent user turns and stops before the first
`seen: false` row it would cross. The cutoff can move earlier to preserve
a user input and its attached context as a group. If that leaves nothing
eligible, compression waits. Check pending unseen rows when the history
stays large despite crossing the token threshold.
