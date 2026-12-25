# Changelog

This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased / 0.3.0

- **Breaking change — English is now the default.** Set `manifest.locale` to
  `"zh-CN"` to retain Chinese prompts, tool receipts, summary instructions
  and inspection labels.
- Added `plugs.onWarning` for coded diagnostics and exported the `AgentWarningCode`
  union. The default uses `process.emitWarning`.
- Kept retry context written by `afterTurn` linked to the accepted input across forks.
- History, compression and forks skip orphan `appendToUser` context.
  Rows without a preceding user now report through `onWarning` (previously
  `onHookError`). Each agent warns once per orphan row.
- **Breaking change** — `deleteMessages` also deletes linked `appendToUser` context.
  At transaction end, `editHistory` throws and rolls back newly split tool rounds,
  reporting the affected row IDs. Existing broken rounds allow unrelated edits.
- Prefix forks retain explicitly selected excluded and unseen rows after a mechanism unloads.
- Preserved message readings across unloads and added `unregisteredMessageKind` for unknown history.
- Corrupt saved readings emit `CORRUPT_MESSAGE_KIND_READING` and keep rows hidden and unseen.
- Automatic compression compares the first reported input count per turn, even when only final answers report usage.
- Added `roundLimitReached` to spoken and auxiliary results forced by the tool-round limit.
- Warned when multiple active agents share one SQLite file in the same process.
- **Breaking change** — Unknown fields in the manifest, turn kinds, layouts, `defineMechanism` and `mount()` results now throw. Extra host plugs remain valid.
- Added `UNUSED_SLOT` warnings for mechanism slots absent from every resolved layout.
- Tools and actions accept inline `description` templates as an alternative to `descriptionKey`.
- `PromptEntry` now needs only `key` and `default`. The kernel infers placeholders and fills in inspection metadata.
- Added `manifest.system` as a static kernel slot, first by default and positionable in system layouts.
- Supported optional `better-sqlite3` versions `>=12.10.0 <14` and enabled `require()` on Node runtimes with synchronous ESM support.
- **Breaking change** — Unknown fields in tool grants, compression settings, tools, actions and slots now throw. `mount()` must return registrations synchronously.
- Empty `system` placements work with unset instructions. Inline template errors explain how to supply or escape variables.
- Shipped `examples/chat-tool.mjs`, an offline CLI demo with a real conversion tool and SQLite history across restarts.
- Rewrote both READMEs and moved the detailed tutorials and runtime reference into the packaged English and Chinese guides.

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
