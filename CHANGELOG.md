# Changelog

This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Include short Git commit hashes for key changes in each release.

## [0.4.1] - 2026-12-31

[v0.4.0..v0.4.1](https://github.com/syouro/firekeeper-core/compare/v0.4.0..v0.4.1)

### Fixed

- `35b6c40`, `9d3b34d` — With **exclusive ownership of the store**, a replacement
  agent can explicitly retry an interrupted inline user input with `retryOf`.
  Recovery requires a marker written after input context assembly and before
  the first model request. Starting the tool pipeline ends eligibility.
  Transactional ownership checks prevent superseded attempts from starting
  tools, writing usage or finalizing the input.
- `220d2fb` — Outermost SQLite `sql.transaction` calls now use `BEGIN IMMEDIATE`
  so a short external write lock can clear within the busy timeout. This fixes
  immediate `SQLITE_BUSY` failures during ownership checks and a 0.4.0 bug
  affecting `deliver` with `onceKey`. Even read-only mechanism callbacks passed
  to `sql.transaction` acquire write ownership up front. Nested calls still
  use savepoints.
- `4d4e07e` — A rolled-back usage write reports the original error once and
  lets the turn continue. Superseded attempts still stop.
- `e0af411` — Interruption notices (`tools.outcomeUnknown`, `tools.notRun`)
  and fork placeholders (`fork.here`, `fork.notRun`) now set `elided: false`
  so `offload.autoMinChars` keeps them visible even at low thresholds.

### Storage and upgrades

No SQLite schema migration is required. **Custom `AgentStore` implementations**
must preserve these guarantees.

- `sql.transaction` must acquire write ownership before its first read.
- `updateAcceptedInput` must never clear `toolPipelineStarted` once set.
- On history edits, `expireRetryForMessage` must also expire stale pre-tool
  `active` inputs by setting `state = "failed"` and `failure_reason = "invalid"`
  together. Leave inputs that started the tool pipeline untouched.

### Examples and documentation

- `d31fc06`, `888f94b` — [Crash journal example](examples/crash-journal.mjs)
  records tool intent and receipts and recovers a factual notice after a
  crash. The [mechanism guide](docs/mechanisms.md) covers journal limits,
  subprocess isolation for hung tools, host shutdown deadlines and how to
  describe pending `onSpokeCommit` writes before the reply commits.
- `a5a0a51` — JSDoc, reference docs and cross-conversation tests clarify
  that delivery and timeline writes share one store-wide `onceKey` namespace.

### Tests

- `bc52131` — Fixture compiler subprocesses now have a timeout with `SIGKILL`.
  The `clock-process` build compiles only its fixture and dependencies.

## [0.4.0] - 2026-12-26

[v0.3.2..v0.4.0](https://github.com/syouro/firekeeper-core/compare/v0.3.2..v0.4.0)

### Added

- `e006c27` — Use the `DeliverGuard` variant `{ since: "wake", scope: "conversation" }`
  with `deliver`, `record` or `delivery.post` to cancel a write only when a newer
  user row appears in the target conversation. `"since-wake"` remains store-wide.
- `e4da625` — `agent.compress.now(id, { rebuild: true })` rebuilds a summary from
  eligible stored rows and replaces it atomically. Failure or cancellation
  before commit preserves the old summary. Check current eligibility with
  `agent.compress.canRebuildFromStoredRows(id)`. An inherited recap returns
  `"not-rebuildable"` because the child lacks the full source history.
- `bede098` — Opt into a soft text budget for main-loop tool results with
  `offload.turnMaxChars`. Kept results stay intact. The first overrun per
  turn emits `TURN_TOOL_BUDGET_EXCEEDED` with counts only.
  `offload: { turnMaxChars }` also enables prior-turn offloading with
  `autoMinChars: 500` and injects `keep` on eligible tools. For a turn-only
  budget use `offload: { turnMaxChars, autoMinChars: 0 }`. This still offers `keep`.

### Storage and upgrades

- `07b406c` — `ConversationSummary.inherited?: true` tracks recaps that depend
  on ancestor history across forks, compression and observer replacements.
  **Custom stores must persist `inherited` on active summaries and archived revisions.**
- `20b9e97`, `c7aa607` — **SQLite migration `011`** checks active and archived
  cutoffs for inherited history, including selective forks compressed later.
  A 0.3.x selective fork made after its parent view fork was compressed can
  lack that evidence. [Check its history before rebuilding](docs/reference.md#rebuilding-a-summary).

## [0.3.2] - 2026-12-26

[`v0.3.1..v0.3.2`](https://github.com/syouro/firekeeper-core/compare/v0.3.1..v0.3.2)

- `816d388` — Invalidating slots during a turn now prevents pending reads and deltas from restoring stale snapshots or baselines in the next turn or a tool fork.
- `a4fcd25` — **Behavior change** — Selective history forks that omit summarized rows now return `rebuild: true` without copying the parent summary. Callers that ignore this flag lose the recap in the child. Rebuild it from the child's history.

## [0.3.1] - 2026-12-25

- Scoped tool execution and `ctx.fork()` to each call. A gate that returns early invalidates pending approvals. An `aroundTool` timeout racing `next()` still waits for any started tool body, so a hung tool can keep the turn open.
- Isolated tool arguments across gates, approval, execution, observers and streams. History retains the original call.
- **Behavior change** — Editing `call.args` in an `aroundTool` gate and calling `next()` now fails the whole turn. Pass rewrites explicitly with `next(args)`. Mutating arguments inside `confirm()` returns a failed receipt and blocks approval and execution for that call.
- `close()` now refuses new work immediately, aborts and drains turns, tools and timers, then runs `onClose` in reverse mount order. Use `ctx.signal` to unblock long-running tools.
- During `onClose`, `delivery.post()` now rejects and `timers.set()` and `timers.cancel()` throw with `"Agent is closed"`. In 0.3.0 a post could still succeed.
- Preserved returned tool receipts when cancellation races completion. Interrupted calls without a receipt remain unknown, and later calls stay marked as not run.
- Made mechanism migrations, synchronous mounts and startup validation atomic. Failed SQLite upgrades now roll back schema changes, migration records and same-store writes.
- Preserved the original cancellation reason through `aroundTool` gates for `agent.tools.run()`. Unrelated gate failures still identify the failing hook.

## [0.3.0] - 2026-12-25

### Breaking changes

- **English is now the default.** Upgrading a Chinese application? Set
  `locale: "zh-CN"` in the manifest to retain Chinese prompts, tool
  receipts, compression instructions and inspection labels. Existing
  history and mechanism text keep their language.
- Unknown fields throw on the manifest, turn kinds, layouts, `defineMechanism`
  config and `mount()` results. Checks also cover tool grants, `compress`,
  tool definitions, actions and slots. Extra host plugs remain valid.
- `mount()` must return registrations synchronously. Promises, thenables
  and class instances with extra enumerable own public fields are rejected.
  Return a plain object with custom APIs under `exports`.
- `ToolDefinition` and `ToolAction` are now exclusive union types. Supply
  exactly one of `description` and `descriptionKey`. Code using
  `interface X extends ToolDefinition`, `class X implements ToolAction`
  or declaration merging must migrate. Use an intersection type for
  extensions or `satisfies` on an object literal. Review uses of
  `Omit<ToolDefinition, ...>` and `Omit<ToolAction, ...>` too. Standard
  `Omit` can lose the exclusivity of the description fields. Apply it
  separately to each union member to preserve that constraint.
- `deleteMessages` cascades to linked `appendToUser` rows, including
  hand-written context attached to the nearest input. Delete all calls and
  results in a tool round within one `editHistory` transaction. Newly split
  rounds throw with row IDs and roll back at transaction end.
- Orphan context without a preceding user now reports through `onWarning`
  instead of `onHookError`.

### Added

- `manifest.system` provides a static system slot, first by default.
  Position `"system"` explicitly in a layout or group to change the order.
  Blank or missing instructions are safe in an explicit placement.
- Inline tool and action descriptions register as overridable prompts.
  Ordinary tools can supply `descriptionVariables`, including literal
  escapes such as `{ name: "{{name}}" }`. `PromptEntry` requires only
  `key` and `default`. Inspection still returns complete `PromptInfo`.
- `plugs.onWarning` receives `AgentWarning` with a typed `AgentWarningCode`.
  Reporter failures are isolated. Without a reporter the kernel uses
  `process.emitWarning`. Codes include `UNUSED_SLOT` for unplaced mechanism
  slots and `SQLITE_MULTIPLE_AGENTS` for another agent on the same SQLite
  file in this process. In-memory stores are exempt.
- `roundLimitReached?: true` marks a forced final answer on a `spoke`
  outcome or `AuxiliaryResult`. The default `maxToolRounds` is 10.
- The packaged [offline CLI example](examples/chat-tool.mjs) demonstrates
  a real tool and SQLite persistence. Both READMEs now link to detailed
  [English](docs/reference.md) and [Chinese](docs/reference.zh-CN.md) guides.

### Changed

- Saved message readings survive mechanism removal, including `seen: false`
  compression barriers. Inspect `describe().unregisteredMessageKinds`.
  For kinds without saved readings, `unregisteredMessageKind` defaults to
  `"keep"` and also accepts `"exclude"` or `"error"`. Missing kinds emit
  `UNREGISTERED_MESSAGE_KIND`. Corrupt records emit `CORRUPT_MESSAGE_KIND_READING`
  and keep affected rows hidden and unseen. Custom stores can implement
  `listMessageKinds()` to avoid scanning conversations.
- SQLite accepts the optional `better-sqlite3` peer `>=12.10.0 <14`.
  CommonJS can `require()` the ESM entry points on Node versions with
  synchronous ESM loading. TypeScript CommonJS consumers should use
  `module: "nodenext"`. Static imports under `"node16"` hit TS1479.

### Fixed

- History, compression and forks resolve anchors before grouping context.
  Retry context from `afterTurn` stays linked across forks. Orphans are
  skipped with `ORPHAN_APPEND_TO_USER` once per row per agent.
- Prefix forks retain explicitly selected excluded and unseen rows after
  unloading their mechanism. Raw deletion still works under `"error"`,
  and existing split tool rounds allow unrelated edits.
- Automatic compression compares each turn's first reported input usage,
  including providers reporting only on final answers. A high baseline emits
  `COMPRESSION_THRESHOLD_BELOW_BASELINE`. Further automatic compression waits
  for growth of 25% of the threshold or a crossing from at or below it to
  above it. Manual compression remains available.

## [0.2.1] - 2026-12-23

### Added

- Read and update the four image limits through `agent.images.settings()`,
  `configure(patch)` and `reset(field?)`. The exported `ImageLimits` type
  describes all four values. Overrides persist in agent storage. Each turn
  picks up changes when it starts running, including turns already queued.
  Use the current limits for preflight. Tightening them can block a retry
  without changing the accepted input or its digest.

### Changed

- If `beginOperation` throws during `agent.dispatch`, the turn's `outcome`
  now resolves with a failure instead of rejecting. An ordinary startup
  error produces `kind: "failed"` with `reason: "internal"`. The stream
  closes after `done`, and turn diagnostics report `started` followed by
  `settled` even if reading the image limits fails. Direct `agent.tools.run`
  and `agent.compress.now` calls still reject on a `beginOperation` exception.

## [0.2.0] - 2026-12-22

### Changed

- `tool_result.images` now counts only validated images in tool `content`.
  The optional `droppedImages` counts invalid or oversized images, including
  those beyond the count or turn limits. A receipt with all images rejected
  reports zero accepted and a positive drop count. Text-only receipts omit
  both fields. `displayParts` preserves every original image position.
  Neither count covers previews or whether a model supports vision.
- `spoke` and `silent` outcomes can now include `images.unsent` for eligible
  `currentTurnImages` previews, including invalid, oversized and unseen images.
  Indices refer to the original preview list, starting at one. Only successful
  model requests count toward delivery. A retained preview missed by a text
  model remains available to a later vision model. Invalid previews and
  previews without an injected `keep: true` argument stay out of history.
- Kernel-generated errors are now in English. This affects thrown errors,
  `outcome.error` and kernel-generated tool failures visible to the model.
  Migrate text comparisons to structured fields such as `reason` and `code`
  where available. Tool authors' own `Error.message` values still pass through
  unchanged. Built-in prompts, prompt metadata and source IDs are unchanged.

### Added

- Configure `maxUserImages`, `maxToolImages`, `maxImageBase64` and
  `maxTurnBase64` under `manifest.images`. Defaults remain 4 user images,
  4 ordinary tool images per receipt, 10,485,760 base64 characters per image
  and 20,971,520 per turn. Previews share the size limits without a count cap.
  Use the same partial policy with `checkUserParts(parts, where, budget, limits)`
  and `inputDigest(input, limits)`. Tightening limits can make a previously
  accepted input ineligible for retry (`retry_state_changed`).
- `onHookError` reports exceptions from tool `confirm` and `execute` with
  `at: "tool"`, the tool name in `hook` and the original thrown value in
  `error`. Update exhaustive handlers for `HookErrorInfo["at"]` and protect
  sensitive error data. Cancelled calls and returned `isError` results do
  not generate this notification. Host confirmation errors still use
  `at: "confirmer"`. A tool returning a non-object also reports a TypeError
  at `"tool"` and produces a failed receipt so the turn can continue.
- Import `MAX_USER_IMAGES`, `MAX_IMAGE_BASE64` and an isolated
  `IMAGE_MEDIA_TYPES` snapshot from the package root.
- Type declarations include English JSDoc. The [mechanism guide](docs/mechanisms.md)
  now covers image handling, validation, approvals, per-conversation routing,
  forks, context assembly and the single-agent SQLite deployment boundary.

## [0.1.2] - 2026-12-22

### Added

- Turn kinds can opt into or out of `allowSpokeCommit` and
  `allowDynamicFallback` independently. The defaults preserve the existing
  behavior of `chat` and `group-chat`. Inspect them with `agent.describe()`.

### Fixed

- `SystemClock` now keeps Node.js alive during model retry and fallback
  delays, so a standalone script can await the turn outcome. Cancellation
  and agent shutdown clear the wait. Scheduled tasks still allow Node.js
  to exit. Custom clocks can ignore the optional `keepAlive` setting.
- Static retry policies now honor `selectFallbackModel`. With no selector,
  `readModelRetry` can use `fallbackModel` for eligible main requests, including
  tool continuations. These combinations can now send requests to a backup
  that 0.1.1 skipped. Review the [routing table](docs/mechanisms.md#model-fallback)
  before upgrading. Explicit primary selections still exclude global fallback.

## [0.1.1] - 2026-12-21

### Added

- Hosts can call `agent.use<E>(mech)` with the original mechanism object to
  read its typed exports without mounting it again.
- `OpenAICompatibleOptions.defaultHeaders` supplies validated headers to
  OpenAI-compatible and DeepSeek requests. The adapter protects
  `Authorization` and `x-goog-api-key` and masks custom values of at least
  eight characters by exact match. Shorter values can appear in diagnostics.
- Import `BuiltinPromptKey` from `firekeeper-core` to check built-in prompt
  names. Pass `PROMPTS_EN` from `firekeeper-core/prompts/en` to
  `promptOverrides` for English templates. The Chinese defaults are unchanged.
- `SqliteStore` accepts `{ busyTimeoutMs }` as its second argument, with a
  default of 5000 ms. Use `checkpoint(mode?)` for WAL maintenance and
  `await store.backup(destinationPath)` for an online backup.
- Mechanisms can observe `onModelAttempt`, `onModelError` and `onDelivered`.
  Model error observers receive classified details and the retry decision.
  Only the host plug receives the raw `error`. A shared `hasAttemptObservers`
  check enables usage reporting and metadata collection even when a
  mechanism is the only subscriber.

### Changed

- The kernel now forwards exceptions and rejected promises from the host's
  `plugs.onModelAttempt` and `plugs.onModelError` to `onHookError`. It
  previously ignored these failures. The turn outcome stays unchanged.
- `HookErrorInfo["at"]` now includes `"onModelAttempt"`, `"onModelError"`,
  `"onDelivered"` and `"confirmer"`. Update exhaustive `switch` statements
  that handle this union.

### Fixed

- If `ToolConfirmer` throws or rejects, the kernel treats the decision as
  `"undelivered"` and blocks execution. The original exception goes to
  `onHookError`. Its text stays out of the model input and cannot grant
  permission even if it equals `"once"` or `"always"`.
- `SqliteStore.backup()` trims the destination once and uses the same path
  for the source file check and the backup write.
- Short custom header values such as `"1"` no longer mask unrelated text
  in diagnostics or status codes. API keys remain masked at any length.

### Docs

- Rewrote the [English README](README.md), added the [Chinese README](README.zh-CN.md)
  and moved detailed contracts to the [mechanism guide](docs/mechanisms.md).
- Startup errors now list valid slot areas, explain the `{{actions}}`
  placeholder requirement and flag an `onCompress` main gate in `gateOrder`.

## [0.1.0] - 2026-12-19

### Added

- Initial release of the TypeScript agent kernel for Node.js 22+ and ESM.
  It includes the tool loop, conversation timeline, context assembly,
  mechanisms and injectable model, store and clock ports.
- OpenAI-compatible model and SQLite adapters, a frozen clock for offline
  tests, and host callbacks for model attempts, errors and delivery.
