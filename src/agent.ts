import { checkManifestFields } from "./assembly-fields.js";
import { trackSqliteAgent } from "./adapters/sqlite-agents.js";
import { MessageReadings } from "./message-readings.js";
import { warningReporter } from "./warnings.js";
import type { ImagePolicy, Agent, AgentManifest, AgentPlugs, ConversationRow, Message, MessageContent, ModelPort, ModelUsage, ToolCall, ToolContext, ToolResult, TurnEvent, TurnEventView, TurnHandle, TurnOutcome, UnsentImage } from "./types.js";
import { collectHooks, eventView, liveHooks, runAfterTurn, runSessionLoad, type HookSet } from "./hooks.js";
import {
  livePlan, narrowToolPlan, planTurnKinds, resolveMaxToolRounds, runToolCall, type PipelineContext,
} from "./tools.js";
import { checkOffload, elideToolMessages } from "./tool-offload.js";
import { TurnToolBudget } from "./turn-tool-budget.js";
import { checkSwitch, Switches } from "./switches.js";
import { checkManifest, mountMechanisms } from "./mechanism.js";
import { checkStorage, runMigrations, storageHandle } from "./storage.js";
import { createPromptAccess, createPromptResolver } from "./prompts/resolver.js";
import { Timeline } from "./timeline.js";
import { applySpokeWrite, type SpokeWrite } from "./spoke-commit.js";
import { Slots } from "./slots.js";
import { ImageSettingsStore } from "./image-settings.js";
import { checkCompress, Compressor, CompressSettingsStore } from "./compress.js";
import { conversationInfo, forkView, newConversationId } from "./conversations.js";
import { checkPost, checkReply, land, notify, snapshotGuard, type GuardCheck } from "./delivery.js";
import { checkTimezone, createTimeView } from "./time.js";
import { Timers } from "./timers.js";
import { describeStatic } from "./describe.js";
import { failureOf, TurnError } from "./failure.js";
import { TurnStream } from "./turn-stream.js";
import { ModelRequests } from "./model-requests.js";
import { ModelRequestError } from "./model-error.js";
import { AgentLifecycle, runLifecycleHooks } from "./agent-lifecycle.js";
import { ConversationUsages } from "./conversation-usage.js";
import { AuxiliaryRunner, addModelUsage } from "./auxiliary.js";
import { randomUUID } from "node:crypto";
import { report } from "./hooks.js";
import { clearRetryMarker, inputDigest, inputRef, markRetryReady, readRetryStatus, retryInput } from "./accepted-input.js";
import { historyEditor } from "./history-editor.js";
import { checkInputContext, resolveInputContext } from "./input-context.js";
import { applyModelView, planModelViews } from "./model-view.js";
import type { AcceptedInputRow, DispatchOptions, StoredToolOutcome } from "./types.js";
import type { ContextSource, ModelSignatures, TurnDiagnostic } from "./types.js";
import type { ExternalToolRequest, ExternalToolSpec } from "./types.js";
import { interruptedRounds } from "./interrupted-rounds.js";
import {
  affixContent, appendText, checkImagePolicy, checkToolContent, checkUserParts, toolImageCounts,
  markUnsent, newBudget, project, runVisionProbe, textOf, TurnImagePreviews, type ImageBudget,
} from "./images.js";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class SupersededAttempt extends TurnError {
  constructor() { super("invalid", "This attempt no longer owns the accepted input"); }
}

// afterTurn 要的东西；run 抛错时也得留着。
interface TurnState {
  view?: TurnEventView;
  all: Message[];
  start: number;
  // 入口按开关滤过的钩子；种类检查之前失败就没有，afterTurn 用全部的。
  hooks?: HookSet;
  commitFailed?: boolean;
  accepted?: AcceptedInputRow;
  silenceKind?: string;
  inputPayload?: () => string;
  // 失败收尾时可补进历史的工具轮，进入工具循环前尚未形成。
  interrupted?: () => { rows: Message[]; toolOutcomes?: (StoredToolOutcome | undefined)[] };
}

type GateVerdict = { pass: true } | { block: "queued"; kind: string } | { block: "dropped" };

// gate 是机制代码，返回值按 unknown 收窄，不信类型。
function readGate(result: unknown): GateVerdict | "invalid" {
  if (result === undefined) return { pass: true };
  if (typeof result !== "object" || result === null) return "invalid";
  if ("pass" in result && result.pass === true && !("block" in result)) return { pass: true };
  if ("block" in result && result.block === "dropped") return { block: "dropped" };
  if ("block" in result && result.block === "queued" && "kind" in result && typeof result.kind === "string") return { block: "queued", kind: result.kind };
  return "invalid";
}

// 附件在前、正文在后；没有附件仍是原字符串，文字回合逐字节不变。
function userInput(input: TurnEvent["input"], budget: ImageBudget, policy: Required<ImagePolicy>): MessageContent {
  const attachments: unknown = (input as { attachments?: unknown }).attachments;
  if (attachments === undefined || (Array.isArray(attachments) && !attachments.length)) return input.text;
  const parts = checkUserParts(attachments, "Attachments", budget, policy);
  return typeof input.text === "string" && input.text ? [...parts, { type: "text", text: input.text }] : parts;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function copySilenceNext(
  value: unknown, by: { id: string; mechanism: string },
): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  try {
    if (isPlainObject(value)) {
      const copy: unknown = JSON.parse(JSON.stringify(value));
      if (isPlainObject(copy)) return copy;
    }
  } catch {
    // JSON 往返失败与外层形状不合法使用同一条机制错误。
  }
  throw new TurnError("mechanism", `Tool ${by.id} must return a plain JSON object for end.next`, by);
}

interface Startup {
  access: ReturnType<typeof createPromptAccess>;
  timers?: Timers;
}

/** Assemble mechanisms and start the scheduler. Close the agent before closing its store. */
export function createAgent(manifest: AgentManifest, plugs: AgentPlugs): Agent {
  if (typeof plugs.store.sql?.transaction !== "function") {
    throw new Error("AgentStore.sql.transaction is required for atomic agent startup");
  }
  const startup: Startup = { access: createPromptAccess() };
  try {
    // Keep mechanism migrations, mount writes and all synchronous validation in one transaction.
    const { agent, lifecycle, warn } = plugs.store.sql.transaction(() => assembleAgent(manifest, plugs, startup));
    lifecycle.onClosed = trackSqliteAgent(plugs.store, warn);
    return agent;
  } catch (error) {
    startup.access.fail();
    // The outer commit can still fail after timers were armed (e.g. deferred foreign keys).
    void startup.timers?.close();
    throw error;
  }
}

function assembleAgent(manifest: AgentManifest, plugs: AgentPlugs, startup: Startup) {
  const { access } = startup;
  checkManifestFields(manifest);
  const { system, locale = "en" } = manifest;
  if (locale !== "en" && locale !== "zh-CN") throw new Error('manifest.locale must be "en" or "zh-CN"');
  if (system !== undefined && typeof system !== "string") throw new Error("manifest.system must be a string");
  const warn = warningReporter(plugs.onWarning);
  const messageReadings = new MessageReadings(plugs.store, manifest.unregisteredMessageKind, warn);
  const models = new ModelRequests(manifest.modelRetry, plugs);
  const turnDiagnostic = plugs.onTurnDiagnostic;

  function observeTurn(info: TurnDiagnostic): void {
    try { turnDiagnostic?.(info); }
    catch { /* 诊断出口故障不影响接纳、模型调用和收尾。 */ }
  }
  const maxToolRounds = manifest.maxToolRounds ?? 10;
  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 1) throw new Error("maxToolRounds must be a positive integer");
  const mechanisms = manifest.mechanisms ?? [];
  // 声明校验全部在写库之前：有错时库保持不动。
  checkManifest(mechanisms);
  for (const mechanism of mechanisms) checkSwitch(mechanism);
  const compressDefaults = checkCompress(manifest.compress);
  const imageSettings = new ImageSettingsStore(plugs.store, plugs.clock, checkImagePolicy(manifest.images));
  const offload = checkOffload(manifest.offload);
  function currentOffload(): typeof offload {
    if (!offload || !plugs.readOffloadAutoMinChars) return offload;
    try {
      const value = plugs.readOffloadAutoMinChars();
      if (value === false) return { ...offload, autoMinChars: 0 };
      if (typeof value === "number" && Number.isFinite(value) && value > 0) return { ...offload, autoMinChars: value };
    } catch { /* 读取运行覆盖失败时，继续使用已校验的装配原值。 */ }
    return offload;
  }
  if (typeof (plugs.clock as { setTimer?: unknown }).setTimer !== "function") throw new Error("Clock is missing setTimer. Implement it on your custom Clock");
  const timezone = checkTimezone(manifest.timezone);
  const time = createTimeView(plugs.clock, timezone);
  checkStorage(mechanisms, plugs.store);
  const id = plugs.store.getAgentId();
  // 迁移先于 mount：mount 里就能读自己的表。
  runMigrations(mechanisms, plugs.store);
  const timeline = new Timeline(plugs.store, plugs.clock, () => imageSettings.current(), warn, messageReadings, plugs.onHookError);
  const slots = new Slots();
  // 处理函数里的 agent 入口到点才调，那时 agent 已经建好。
  let agent: Agent | undefined;
  const timers = new Timers({
    prompts: access.prompts, store: plugs.store, clock: plugs.clock, time,
    ...(plugs.onHookError ? { onError: plugs.onHookError } : {}),
    dispatch: (event, options) => (agent as Agent).dispatch(event, options),
    post: item => (agent as Agent).delivery.post(item),
  });
  startup.timers = timers;
  const summaryReader = { get: (conversation: string) => { const summary = plugs.store.loadSummary(conversation); return summary && structuredClone(summary); } };
  const assembly = mountMechanisms(mechanisms, { agentId: id, clock: plugs.clock, time, prompts: access.prompts, summaries: summaryReader }, mechanism => ({
    storage: storageHandle(mechanism, plugs.store, plugs.clock),
    timeline: timeline.handle(mechanism.id),
    slots: slots.handle(mechanism.id),
    timers: timers.handle(mechanism.id),
  }));
  timers.register(assembly.timerHandlers);
  const prompts = createPromptResolver(assembly.prompts, plugs.promptOverrides, plugs.readPromptOverride, locale);
  access.bind(prompts);
  for (const { tool, owner, descriptionKey } of assembly.tools) {
    if (!prompts.has(descriptionKey)) throw new Error(`Tool ${tool.name} (mechanism ${owner}) has an unregistered description: ${descriptionKey}`);
  }
  // 摘要只有表里一份；它是快照，压缩成功后才重取。
  slots.registerKernel({
    id: "recap",
    refresh: { mode: "snapshot" },
    provide: ({ conversation, prompts: resolver }) => {
      const summary = plugs.store.loadSummary(conversation);
      return summary ? `<recap>\n${resolver.get("compress.recapLead")}\n${summary.content}\n</recap>` : undefined;
    },
  });
  if (system?.trim()) slots.registerKernel({
    id: "system", refresh: { mode: "snapshot" }, provide: () => system,
  });
  slots.register(assembly.slots);
  slots.planLayouts(manifest.turnKinds ?? {}, compressDefaults ? "recap" : undefined, prompts);
  timeline.seal(assembly.messageKinds, prompts);
  slots.seal();
  // 每类回合的工具表在这里拼好，回合直接取。
  const plans = planTurnKinds(manifest.turnKinds ?? {}, assembly.tools, prompts, maxToolRounds, offload !== undefined);
  const modelViews = planModelViews(assembly.modelViews, manifest.turnKinds ?? {});
  checkInputContext(assembly.inputContext, new Set(plans.keys()));
  const allHooks = collectHooks(assembly.hooks, manifest.gateOrder, new Set(plans.keys()));
  const switches = new Switches(plugs.store, plugs.clock, mechanisms, slots.switchable());
  const described = describeStatic({
    id, timezone, mechanisms, assembly, slots: slots.slotList(), layoutOf: kind => slots.layoutOf(kind),
    turnKinds: manifest.turnKinds ?? {}, plans, kinds: timeline.kindList(), gateOrder: manifest.gateOrder ?? [], prompts: prompts.entries(),
  });
  const settings = compressDefaults ? new CompressSettingsStore(plugs.store, plugs.clock, compressDefaults) : undefined;
  const compressor = settings ? new Compressor({
    currentOffload, warn, summaryLifecycles: assembly.summaryLifecycles,
    store: plugs.store, timeline, slots, prompts, clock: plugs.clock, models, settings, onError: plugs.onHookError,
    selectModel: plugs.selectCompressionModel, beginOperation: plugs.beginOperation,
  }) : undefined;
  const usages = new ConversationUsages(plugs.store, plugs.onHookError);
  // onSessionLoad 按实例算：进程重启后第一次用旧会话也算恢复。
  // 逐钩子记：首次加载时关着的机制，打开后的第一个回合补跑它的。
  const loaded = new Map<string, Set<string>>();
  const queues = new Map<string, Promise<void>>();
  const forkDeps = { store: plugs.store, timeline, slots, clock: plugs.clock, usages, summaryLifecycles: assembly.summaryLifecycles };
  const deliveryDeps = { store: plugs.store, timeline, clock: plugs.clock };
  const lifecycle = new AgentLifecycle();
  const instance = randomUUID();
  const cleanup = assembly.lifecycle;
  // 开关读一次给整轮调度用：listTimers 每行都要问。
  const liveOwners = () => { const live = switches.live(); return (owner: string) => live.mechanism(owner); };

  function auxiliaryRunner(
    event: TurnEvent, hooks: HookSet, enabled: (owner: string) => boolean, addUsage: (usage: ModelUsage) => void,
    requests: ModelRequests, imagePolicy: Required<ImagePolicy>,
  ) {
    return new AuxiliaryRunner({
      agentId: id, event, hooks, enabled, plans, models: requests, store: plugs.store, prompts, clock: plugs.clock,
      imagePolicy, offload: offload !== undefined, onError: plugs.onHookError, addUsage,
      readMaxToolRounds: plugs.readMaxToolRounds,
      fork: options => forkView(forkDeps, event.conversation, options),
    });
  }

  function auxiliary(
    event: TurnEvent, hooks: HookSet, enabled: (owner: string) => boolean, addUsage: (usage: ModelUsage) => void,
    requests: ModelRequests, imagePolicy: Required<ImagePolicy>,
  ) {
    const runner = auxiliaryRunner(event, hooks, enabled, addUsage, requests, imagePolicy);
    return runner.run.bind(runner);
  }

  // 同会话串行：回合、外层 fork、删会话都排在这个会话已有的事之后。
  function enqueue<T>(conversation: string, task: () => Promise<T>): Promise<T> {
    const prior = queues.get(conversation) ?? Promise.resolve();
    const result = prior.then(task);
    const settled = result.then(() => {}, () => {});
    queues.set(conversation, settled);
    void settled.then(() => { if (queues.get(conversation) === settled) queues.delete(conversation); });
    return result;
  }

  // A replacement may have claimed the input while the previous model request was in flight.
  // Check in the write transaction, before callbacks, tool dispatch or marker cleanup.
  function writeAttempt(accepted: AcceptedInputRow | undefined, write: () => void): void {
    if (!accepted) return write();
    plugs.store.sql.transaction(() => {
      const current = plugs.store.acceptedInput(accepted.conversation, accepted.id);
      if (current?.state !== "active" || current.messageId !== accepted.messageId
        || current.lastEventId !== accepted.lastEventId) throw new SupersededAttempt();
      write();
    });
  }

  async function run(
    event: TurnEvent, stream: TurnStream, state: TurnState, check: GuardCheck, imagePolicy: Required<ImagePolicy>,
    options?: DispatchOptions,
  ): Promise<TurnOutcome> {
    const retryOf = options?.retryOf;
    event.signal?.throwIfAborted();
    const commit = <T>(write: () => T): T => {
      event.signal?.throwIfAborted();
      try { return write(); }
      catch (error) { state.commitFailed = true; throw error; }
    };
    if (typeof event.turnKind !== "string" || !event.turnKind.trim()) throw new TurnError("invalid", "turnKind must not be empty");
    const declared = plans.get(event.turnKind);
    if (!declared) throw new TurnError("invalid", `Unregistered turn kind: ${event.turnKind}`);
    let reply: ReturnType<typeof checkReply>;
    try { reply = checkReply(event.reply); }
    catch (error) { throw new TurnError("invalid", errorText(error)); }
    if (reply.to === "record") {
      const info = timeline.kindInfo(reply.kind);
      if (!info) throw new TurnError("invalid", `Unregistered record message kind: ${reply.kind}`);
      if (info.role !== "assistant") throw new TurnError("invalid", `Record message kind ${reply.kind} must have the assistant role`);
    }
    // 附件在调模型、建会话之前校验：调用方写错不留任何痕迹。
    const budget = newBudget();
    let input: Message;
    try { input = { role: "user", content: userInput(event.input, budget, imagePolicy) }; }
    catch (error) { throw new TurnError("invalid", errorText(error)); }
    const accepts = event.by === "user" && reply.to === "inline";
    if ((event.speaker || options?.acceptSpeaker) && (!accepts || (event.speaker && options?.acceptSpeaker))) {
      throw new TurnError("invalid", "Specify only one speaker source and only for user input with an inline reply");
    }
    const digest = accepts || retryOf !== undefined ? inputDigest(event.input, imagePolicy) : undefined;
    if (accepts && plugs.store.acceptedInput(event.conversation, event.id)) throw new TurnError("invalid", "This conversation has already accepted event.id");
    const retry = retryOf === undefined ? undefined
      : retryInput(plugs.store, event, retryOf, digest as string, timeline, imagePolicy, instance);
    // deliver / record：输入是发起方渲染的注记、工具轮之后接不上用户的下一句，只落最后那条回复。
    const lands = reply.to === "deliver" || reply.to === "record" ? reply : undefined;
    // 已经落地过的不调模型，也不跑 gate 与会话加载；落地时照旧再查一次，防并发的两轮。
    if (lands?.onceKey !== undefined && plugs.store.messageByOnceKey(lands.onceKey)) {
      return { kind: "spoke", text: "", model: "", delivered: { dropped: "duplicate" } };
    }
    const modelInput = {
      by: event.by, source: event.source, turnKind: event.turnKind, conversation: event.conversation, replyTo: reply.to,
    };
    const canFallback = accepts && declared.allowDynamicFallback;
    const turnModels = models.forTurn(plugs.selectTurnModel?.(modelInput), canFallback ? modelInput : undefined);
    // 开关入口读一次，整回合用这一份：中途改的下一回合生效。
    const live = switches.live();
    const hooks = liveHooks(allHooks, live.mechanism);
    state.hooks = hooks;
    const view = state.view as TurnEventView;
    const plan = livePlan(declared, live.mechanism, view);
    let userImageOffload: import("./types.js").UserImageOffloadConfig | undefined;
    if (plugs.readUserImageOffload) {
      try {
        const configured = plugs.readUserImageOffload({ ...modelInput, tools: [...plan.tools.keys()] });
        if (configured && Number.isSafeInteger(configured.keepRecentUserTurns) && configured.keepRecentUserTurns >= 1) {
          userImageOffload = { keepRecentUserTurns: configured.keepRecentUserTurns };
        }
      } catch { /* 卸载设置读取失败时沿原有图片投影完成回合。 */ }
    }
    const maxRounds = resolveMaxToolRounds(plan.maxToolRounds, plugs.readMaxToolRounds,
      { by: event.by, replyTo: reply.to, turnKind: event.turnKind });
    const created = !plugs.store.hasConversation(event.conversation);
    plugs.store.ensureConversation(event.conversation, plugs.clock.now());
    const loadedHooks = loaded.get(event.conversation) ?? new Set<string>();
    loaded.set(event.conversation, loadedHooks);
    const loading = hooks.onSessionLoad.filter(({ hook }) => !loadedHooks.has(hook.id));
    if (loading.length) {
      for (const { hook } of loading) loadedHooks.add(hook.id);
      await runSessionLoad(loading, event.conversation, created, plugs.onHookError);
    }
    event.signal?.throwIfAborted();
    const origin = { by: event.by, source: event.source, event: event.id };
    state.all = [input];

    for (const { hook, owner } of hooks.gates) {
      if (!hook.turnKinds.includes(event.turnKind)) continue;
      const by = { id: hook.id, mechanism: owner };
      event.signal?.throwIfAborted();
      let raw: unknown;
      try { raw = await hook.run({ event: view, signal: event.signal }); }
      catch (error) { throw new TurnError("mechanism", `Gate ${hook.id} failed: ${errorText(error)}`, by); }
      event.signal?.throwIfAborted();
      const verdict = readGate(raw);
      if (verdict === "invalid") throw new TurnError("mechanism", `Gate ${hook.id} returned an invalid result`, by);
      if ("pass" in verdict) continue;
      if (verdict.block === "dropped") return { kind: "gated", by: hook.id, action: "dropped" };
      const info = timeline.kindInfo(verdict.kind);
      if (!info) throw new TurnError("mechanism", `Gate ${hook.id} queued an unregistered message kind: ${verdict.kind}`, by);
      if (info.owner !== owner) throw new TurnError("mechanism", `Gate ${hook.id} queued message kind ${verdict.kind} outside mechanism ${owner}`, by);
      if (info.role !== "user") throw new TurnError("mechanism", `Gate ${hook.id} requires queued message kind ${verdict.kind} to have the user role`, by);
      if (event.reply.to === "inline" && !retry) {
        if (typeof input.content !== "string" && !info.acceptsParts) {
          throw new TurnError("invalid", `Cannot queue attachments under a kind that does not support content blocks: ${verdict.kind}`);
        }
        const content = input.content;
        commit(() => timeline.handle(owner).append(event.conversation, { kind: verdict.kind, content, origin }));
      }
      return { kind: "gated", by: hook.id, action: "queued" };
    }

    if (retry) {
      state.accepted = commit(() => plugs.store.sql.transaction((): AcceptedInputRow => {
        const current = retryInput(plugs.store, event, retry.id, digest as string, timeline, imagePolicy, instance);
        if (current.lastEventId !== retry.lastEventId || current.messageId !== retry.messageId) {
          throw new TurnError("invalid", "The input attempt changed during retry");
        }
        const active = { ...current, state: "active" as const, failureReason: undefined, lastEventId: event.id };
        clearRetryMarker(plugs.store, event.conversation);
        plugs.store.updateAcceptedInput(event.conversation, retry.id, active);
        return active;
      }));
    }

    // 一个回合可能多次调用模型，结局里的用量要覆盖整轮，而不只是收尾那一次。
    let usage: ModelUsage | undefined;
    const addUsage = (next: ModelUsage) => {
      const cacheHitTokens = next.cacheHitTokens === undefined && usage?.cacheHitTokens === undefined
        ? undefined
        : (usage?.cacheHitTokens ?? 0) + (next.cacheHitTokens ?? 0);
      usage = {
        inputTokens: (usage?.inputTokens ?? 0) + next.inputTokens,
        outputTokens: (usage?.outputTokens ?? 0) + next.outputTokens,
        ...(cacheHitTokens === undefined ? {} : { cacheHitTokens }),
      };
    };

    // 压缩的用量计进结局，但不算触发用的「上次请求」。
    if (!retry && compressor) await compressor.maybe({
      eventId: event.id, conversation: event.conversation, lastInput: usages.get(event.conversation)?.inputTokens, signal: event.signal, hooks,
      auxiliary: requests => auxiliary(event, hooks, live.mechanism, addUsage, requests, imagePolicy),
      committed: () => usages.set(event.conversation, undefined),
      push: chunk => stream.push(chunk), addUsage,
    });
    event.signal?.throwIfAborted();
    const acceptedAt = plugs.clock.now();
    const from = compressor ? plugs.store.loadSummary(event.conversation)?.upto : undefined;
    const readings: ContextSource[] = [];
    const reading = (base: number) => plugs.onContextAttempt
      ? (index: number, id: string, sample: string) => {
        readings.push({ id, sample, area: "reading", message: base + index, start: 0, end: sample.length });
      } : undefined;
    const messageIds: (number | undefined)[] | undefined = userImageOffload ? [] : undefined;
    const policy = currentOffload();
    const historyItems = timeline.historyItems(
      event.conversation, from, retry?.messageId, policy, reading(0), messageIds,
    );
    const history = historyItems.map(item => item.message);
    // 整个回合只装配这一次：工具循环里多次调模型，用的是同一份 system 与前后缀。
    const assembled = await slots.assemble({
      captureSources: !!plugs.onContextAttempt,
      conversation: event.conversation, turnKind: event.turnKind, view, prompts, clock: plugs.clock, store: plugs.store,
      signal: event.signal, onError: plugs.onHookError, historyLength: history.length, switches: live, day: time.dayKey(),
      ...(retry ? { savedAffixes: timeline.inputAffixes(event.conversation, retry.messageId) } : {}),
    });
    event.signal?.throwIfAborted();
    const { system, prefix, suffix } = assembled;
    const sources = assembled.sources?.map(source => {
      if (source.area === "system") return source;
      const text = source.area === "prefix" ? prefix : suffix;
      return { ...source, message: history.length, sample: text?.slice(source.start, source.end) };
    });
    const cacheBreaks = assembled.cacheBreaks.length ? assembled.cacheBreaks : undefined;
    const messages: Message[] = [...history, prefix || suffix ? { ...input, content: affixContent(input.content, prefix, suffix) } : input];
    state.all = messages;
    state.start = history.length;
    let inputItems = [{ kind: "user", message: messages[history.length] }];
    // 输入先接纳，回复后缀另提交；前后缀仍和原文分开保存。
    // 本回合图片在出现过的所有成功请求里都没以原图发出，落库时记 no-vision；结局清单同一判断。
    const sent = new Set<string>();
    let turnBase = messages.length;
    const previews = new TurnImagePreviews(budget, imagePolicy);
    const turnImages = () => {
      const first = markUnsent([input], history.length, sent);
      const tail = messages.slice(turnBase);
      const rest = markUnsent(tail, turnBase, sent, previews);
      return { rows: [...first.rows, ...previews.merge(rest.rows)],
        unsent: [...first.unsent, ...rest.unsent] };
    };
    const inputPayload = () => timeline.inputPayload(turnImages().rows[0], { prefix, suffix });
    state.inputPayload = inputPayload;
    if (accepts && !retry) {
      const accepted = commit(() => plugs.store.sql.transaction((): AcceptedInputRow => {
        const speaker = options?.acceptSpeaker?.() ?? event.speaker;
        if (speaker && (typeof speaker.id !== "string" || !speaker.id.trim()
          || (speaker.name !== undefined && typeof speaker.name !== "string")
          || (speaker.previousName !== undefined && typeof speaker.previousName !== "string"))) {
          throw new TurnError("invalid", "Invalid speaker fields");
        }
        const inputOrigin = speaker ? { ...origin, speaker: { ...speaker } } : origin;
        const messageId = timeline.accept(event.conversation, input, inputOrigin, { prefix, suffix }, acceptedAt);
        const row: AcceptedInputRow = {
          id: event.id, conversation: event.conversation, messageId, acceptedAt, source: event.source,
          turnKind: event.turnKind, inputDigest: digest as string, lastEventId: event.id, state: "active", toolPipelineStarted: false,
        };
        plugs.store.insertAcceptedInput(row);
        clearRetryMarker(plugs.store, event.conversation);
        return row;
      }));
      state.accepted = accepted;
      slots.commitSeen(assembled.pending);
    }
    if (state.accepted) {
      if (turnDiagnostic) observeTurn({
        phase: "accepted", eventId: event.id, conversation: event.conversation, at: acceptedAt,
      });
      stream.push({ type: "input_accepted", input: inputRef(state.accepted) });
      if (!retry) await resolveInputContext({
        declarations: assembly.inputContext, enabled: live.mechanism, event: view,
        acceptedInput: inputRef(state.accepted), timeline, store: plugs.store, prompts, clock: plugs.clock,
        from, signal: event.signal, onError: plugs.onHookError,
      });
      // 输入与已落附加行一起投影；持久化/工具fork仍只截取其后的工具与回复。
      const entries = timeline.visibleEntries(event.conversation, state.accepted.messageId);
      // retry沿29用本次同摘要输入重试原图，不把上次请求失败的no-vision标记当成本次禁止发送。
      inputItems = timeline.projectItems(entries.map(item => item.id === state.accepted?.messageId
        ? { ...item, message: input } : item), reading(history.length), messageIds);
      messages.splice(history.length, messages.length - history.length, ...inputItems.map(item => item.message));
      turnBase = messages.length;
    } else messageIds?.push(undefined);
    event.signal?.throwIfAborted();
    // 一回合只投影一次；原消息仍供提交、fork与afterTurn使用。
    const viewId = manifest.turnKinds?.[event.turnKind]?.modelView;
    const modelBase = applyModelView(viewId === undefined ? undefined : modelViews.get(viewId),
      [...historyItems, ...inputItems], prompts);
    const toolOutcomes = options?.recordToolOutcomes && reply.to === "inline"
      ? new Map<Message, StoredToolOutcome>() : undefined;
    const spokeWrites: SpokeWrite[] | undefined = state.accepted && declared.allowSpokeCommit ? [] : undefined;
    const persist = (kind: "spoke" | "silent") => {
      const accepted = state.accepted;
      const outcomes = toolOutcomes && messages.slice(turnBase).map(message => toolOutcomes.get(message));
      if (!accepted) {
        timeline.appendTurn(event.conversation, turnImages().rows, origin,
          { prefix, suffix, toolOutcomes: outcomes && [undefined, ...outcomes] });
        return;
      }
      writeAttempt(accepted, () => {
        if (kind === "spoke" && spokeWrites) {
          for (const write of spokeWrites) applySpokeWrite(write, plugs.store.sql);
        }
        plugs.store.updateMessagePayload(event.conversation, accepted.messageId, inputPayload());
        timeline.appendTurn(event.conversation, turnImages().rows.slice(1), origin, { toolOutcomes: outcomes });
        plugs.store.updateAcceptedInput(event.conversation, accepted.id, { ...accepted, state: kind, failureReason: undefined });
        clearRetryMarker(plugs.store, event.conversation);
      });
    };
    const imagesOf = (): { images?: { unsent: UnsentImage[] } } => {
      const { unsent } = turnImages();
      return unsent.length ? { images: { unsent } } : {};
    };
    const acceptedInput = state.accepted && Object.freeze(inputRef(state.accepted));
    const callContext = (batch: ToolCall[], index: number): ToolContext => ({
      acceptedInput,
      agentId: id, conversation: event.conversation, turnKind: event.turnKind, clock: plugs.clock, prompts, signal: event.signal,
      fork: options => {
        // 这一批的 assistant 行原样带过去：前面的调用已有结果，这次与后面的补占位，分支里没有悬空调用。
        const placeholders: Message[] = batch.slice(index).map((call, offset) => ({
          role: "tool", toolCallId: call.id, elided: false,
          content: prompts.get(offset === 0 ? "fork.here" : "fork.notRun"),
        }));
        const tail = messages.slice(turnBase);
        return forkView(forkDeps, event.conversation, options, {
          messages: [
            ...(state.accepted ? [] : [input]), ...previews.merge(tail), ...placeholders,
          ],
          origin, affixes: { prefix, suffix }, pending: assembled.pending,
        });
      },
    });
    const pipeline: Omit<PipelineContext, "context"> = {
      spokeWrites,
      event, view, plan, prompts, store: plugs.store, clock: plugs.clock, onHookError: plugs.onHookError,
      gates: hooks.toolGates.filter(({ hook }) => hook.turnKinds.includes(event.turnKind)),
      observers: hooks.toolObservers,
      state: { denied: false, counts: new Map() },
      runAuxiliary: (request, caller) => auxiliaryRunner(event, hooks, live.mechanism, addUsage, turnModels, imagePolicy).runFromTool(
        request, { plan, view, state: pipeline.state, caller },
      ),
    };
    // 当前这一批里已进入管线的调用；取消收尾靠它区分「结果未知」与「没执行」。
    const startedCalls = new Set<string>();
    state.interrupted = () => {
      const rows = interruptedRounds(messages.slice(turnBase), startedCalls, prompts, toolOutcomes);
      return { rows: previews.merge(markUnsent(rows, turnBase, sent).rows),
        toolOutcomes: toolOutcomes && rows.map(message => toolOutcomes.get(message)) };
    };
    const allowEmptyReply = declared.allowEmptyReply && reply.to === "caller";
    const turnBudget = policy?.turnMaxChars === undefined ? undefined : new TurnToolBudget(policy.turnMaxChars, prompts, warn);
    // 从 Hearth loopCore 抽取：工具轮扩展消息，达到上限后不给工具再收尾一次。
    let openingObserved = false;
    for (let round = 0; round <= maxRounds; round++) {
      event.signal?.throwIfAborted();
      // 用户拒绝之后不再给工具：让她用话回应，而不是换个法子再试。
      const available = round < maxRounds && plan.specs.length && !pipeline.state.denied ? plan.specs : undefined;
      const originals = [...modelBase, ...messages.slice(turnBase)];
      // Budget the current loop once per round, before port-specific retries and the final instruction.
      let modelMessages = turnBudget?.project(originals, modelBase.length) ?? originals;
      if (round === maxRounds && messages[messages.length - 1]?.role === "tool") {
        const last = modelMessages[modelMessages.length - 1];
        modelMessages = [...modelMessages.slice(0, -1), {
          ...last, content: appendText(last.content, prompts.get("tools.roundsExhausted")),
        }];
      }
      let content = "";
      let reasoning = "";
      let model = "";
      let modelSignatures: ModelSignatures | undefined;
      const calls: ToolCall[] = [];
      const validate = () => {
        if (calls.length && !available) {
          // 拒绝禁工具之后模型仍吐调用：丢掉调用，文本当回复；限轮收尾照旧报错。
          if (!pipeline.state.denied) throw new ModelRequestError("The model returned tool calls when no tools were offered", { kind: "response" });
          calls.length = 0;
        }
        if (!calls.length && !content.trim() && !allowEmptyReply) {
          throw new ModelRequestError("The model returned an empty reply", { kind: "response" });
        }
      };
      // 成功的总是最后一次尝试：它的投影覆盖之前失败尝试的记录。
      let projection: ReturnType<typeof project> | undefined;
      // Automatic history offload already ran. Only explicit elision remains here.
      const projectFor = offload ? elideToolMessages(modelMessages, prompts) : modelMessages;
      const prepare = (port: ModelPort) => {
        const vision = port.capabilities?.vision === true;
        projection = project(
          { messages: projectFor, start: history.length, policy: imagePolicy, prompts, userImageOffload, messageIds },
          vision, previews, originals,
        );
        return projection.messages;
      };
      // Only fully assembled inputs can resume. Retries reuse the committed input context.
      if (round === 0 && state.accepted) {
        const accepted = state.accepted;
        commit(() => writeAttempt(accepted, () => markRetryReady(plugs.store, accepted, instance, plugs.clock.now())));
      }
      for await (const chunk of turnModels.stream(
        { messages: projectFor, system, ...(cacheBreaks ? { cacheBreaks } : {}),
          tools: available, signal: event.signal, turnKind: event.turnKind },
        { eventId: event.id, conversation: event.conversation, purpose: "turn", hooks }, validate, prepare, undefined,
        sources ? { round: round + 1, anchor: retry?.id ?? event.id, current: history.length,
          system, sources: [...sources, ...readings] } : undefined,
      )) {
        event.signal?.throwIfAborted();
        if (chunk.type === "content") content += chunk.delta;
        else if (chunk.type === "reasoning") reasoning += chunk.delta;
        else if (chunk.type === "tool_call") calls.push(chunk.call);
        else if (chunk.type === "metadata") {
          const { modelSignatures: signatures, ...metadata } = chunk;
          model = metadata.model;
          modelSignatures = signatures;
          if (metadata.usage) {
            addUsage(metadata.usage);
            if (!openingObserved) {
              compressor?.observeInput(event.conversation, metadata.usage.inputTokens);
              openingObserved = true;
            }
            const latest = { ...metadata.usage, updatedAt: plugs.clock.now() };
            try {
              writeAttempt(state.accepted, () => usages.setOrThrow(event.conversation, latest));
            } catch (error) {
              if (error instanceof SupersededAttempt) throw error;
              usages.report(error);
            }
          }
          stream.push(metadata);
          continue;
        }
        stream.push(chunk);
      }
      event.signal?.throwIfAborted();
      projection?.commitPreviews();
      for (const key of projection?.sent ?? []) sent.add(key);
      if (!calls.length) {
        if (allowEmptyReply && !content.trim()) content = "";
        const textSignatures = content && modelSignatures?.text
          ? { scope: modelSignatures.scope, text: modelSignatures.text } : undefined;
        if (reply.to === "inline") {
          messages.push({ role: "assistant", content, ...(reasoning ? { reasoningContent: reasoning } : {}),
            ...(textSignatures ? { modelSignatures: textSignatures } : {}) });
          commit(() => persist("spoke"));
          slots.commit(assembled.pending);
        }
        const spoke: TurnOutcome = {
          kind: "spoke", text: content, model,
          ...(round === maxRounds && !pipeline.state.denied ? { roundLimitReached: true } : {}),
          ...(reasoning ? { reasoning } : {}), ...(usage ? { usage } : {}), ...imagesOf(),
        };
        if (!lands) return spoke;
        // 输入没进历史，槽的增量与一次性内容留给下一个 inline 回合，这里不 commit。
        const landed = commit(() => land(deliveryDeps, {
          conversation: event.conversation, kind: lands.to === "record" ? lands.kind : "assistant", content,
          ...(reasoning ? { reasoning } : {}), ...(textSignatures ? { modelSignatures: textSignatures } : {}),
          origin, ...(lands.onceKey !== undefined ? { onceKey: lands.onceKey } : {}), check,
        }));
        if (lands.to === "deliver" && landed.message) {
          await notify(plugs, { ...landed.message,
            event: { id: event.id, by: event.by, source: event.source, turnKind: event.turnKind } }, hooks.onDelivered);
        }
        return { ...spoke, delivered: landed.delivered };
      }
      const roundStart = messages.length;
      startedCalls.clear();
      messages.push({ role: "assistant", content, toolCalls: calls,
        ...(reasoning ? { reasoningContent: reasoning } : {}),
        ...(modelSignatures ? { modelSignatures } : {}) });
      let ended: { end: NonNullable<ToolResult["end"]>; tool: string; owner: string } | undefined;
      for (const [index, call] of calls.entries()) {
        event.signal?.throwIfAborted();
        if (state.accepted && !state.accepted.toolPipelineStarted) {
          const accepted = state.accepted;
          const started = { ...accepted, toolPipelineStarted: true };
          commit(() => writeAttempt(accepted, () => {
            plugs.store.updateAcceptedInput(event.conversation, started.id, started);
            clearRetryMarker(plugs.store, event.conversation);
          }));
          state.accepted = started;
          event.signal?.throwIfAborted();
        }
        startedCalls.add(call.id);
        stream.push({ type: "tool_start", call });
        const ran = await runToolCall(call, { ...pipeline, context: callContext(calls, index) });
        const { result, entry } = ran;
        // 只认第一个 end；同批后面的调用不再执行，否则结果要丢，就是没有记录的副作用。
        // end 只能由 execute 带出：管线自己的结果没有它，gate 也改不了。
        if (entry && result.end !== undefined && !event.signal?.aborted) {
          ended = { end: result.end, tool: call.name, owner: entry.owner };
          break;
        }
        // 工具图不合法只标未送达：工具已经执行，副作用不能因此作废。
        const toolContent = checkToolContent(result.content, budget, imagePolicy);
        if (toolContent === undefined) throw new TurnError("mechanism", `Tool ${call.name} returned invalid content`, entry ? { id: call.name, mechanism: entry.owner } : undefined);
        const receipt: Message = { role: "tool", toolCallId: call.id, content: toolContent,
          ...(result.keep === true ? { elided: false } : {}) };
        messages.push(receipt);
        if ((reply.to === "inline" || imagePolicy.toolImageBatch === "images-only")
          && ran.preview && typeof toolContent === "string") {
          const { images, keep } = ran.preview;
          if (!Array.isArray(images)) {
            const by = entry && { id: call.name, mechanism: entry.owner };
            throw new TurnError("mechanism", `Tool ${call.name} must return an array for currentTurnImages`, by);
          }
          previews.add(receipt, images, keep);
        }
        toolOutcomes?.set(receipt, result.isError ? "failed" : "succeeded");
        // Interrupted history can now distinguish this known result from a call still in progress.
        event.signal?.throwIfAborted();
        const displayParts = options?.stream && options.stream.includeToolStart && Array.isArray(toolContent)
          ? toolContent.map(part => part.type === "image" ? null : part.text) : undefined;
        stream.push({ type: "tool_result", call, content: textOf(toolContent), ...toolImageCounts(toolContent),
          ...(result.isError ? { isError: true } : {}), ...(displayParts ? { displayParts } : {}) });
      }
      if (ended) {
        const { end, tool, owner } = ended;
        const by = { id: tool, mechanism: owner };
        if (typeof end !== "object" || end === null || end.kind !== "silent") throw new TurnError("mechanism", `Tool ${tool} returned an invalid end value`, by);
        const next = copySilenceNext(end.next, by);
        const record = end.record;
        if (record !== undefined) {
          const info = typeof record === "object" && record !== null ? timeline.kindInfo(record.kind) : undefined;
          if (!info) throw new TurnError("mechanism", `Tool ${tool} requested an unregistered record kind: ${String(record?.kind)}`, by);
          if (info.owner !== owner) throw new TurnError("mechanism", `Tool ${tool} requested record kind ${record.kind} outside mechanism ${owner}`, by);
          if (record.includeReasoning !== undefined
            && (record.includeReasoning !== true || info.role !== "assistant")) {
            throw new TurnError("mechanism", `Tool ${tool} can set includeReasoning only to true and only on assistant records`, by);
          }
        }
        const recordWrite = record && {
          kind: record.kind, content: record.content, origin,
          ...(record.data !== undefined ? { data: record.data } : {}),
          ...(record.includeReasoning && reasoning ? { reasoningContent: reasoning } : {}),
        };
        // 带出结局的这一轮整轮丢掉：她有意没回，不留这一轮的工具调用。
        messages.splice(roundStart);
        // 留痕是她为什么没开口：deliver / record 也落，不经 guard、onceKey 与出口。
        if (lands && recordWrite) commit(() => timeline.handle(owner).append(event.conversation, recordWrite));
        if (reply.to === "inline") {
          commit(() => plugs.store.sql.transaction(() => {
            persist("silent");
            if (recordWrite) timeline.handle(owner).append(event.conversation, recordWrite);
          }));
          slots.commit(assembled.pending);
        }
        state.silenceKind = record?.kind ?? tool;
        return {
          kind: "silent",
          ...(end.reason !== undefined ? { reason: end.reason } : {}),
          ...(next !== undefined ? { next } : {}),
          model,
          ...(reasoning ? { reasoning } : {}),
          ...(usage ? { usage } : {}),
          ...imagesOf(),
        };
      }
    }
    throw new Error("The tool loop ended without a final response");
  }

  function externalPlan(turnKind: string, grants?: ExternalToolRequest["grants"]) {
    const plan = plans.get(turnKind);
    if (!plan) throw new Error(`Unregistered turn kind: ${turnKind}`);
    return narrowToolPlan(livePlan(plan, switches.live().mechanism), prompts, grants);
  }

  async function runExternalTool(request: ExternalToolRequest): Promise<ToolResult> {
    const { conversation, turnKind, source, guard } = request;
    if (!Array.isArray(request.grants)) throw new Error("External tool execution requires explicit grants");
    const grants = structuredClone(request.grants);
    const call = { id: randomUUID(), name: request.call.name, args: structuredClone(request.call.args) };
    const managed = lifecycle.turn(request.signal);
    const { signal } = managed;
    try {
      return await enqueue(conversation, async () => {
        signal.throwIfAborted();
        const imagePolicy = imageSettings.snapshot();
        if (!plugs.store.hasConversation(conversation)) throw new Error(`Conversation not found: ${conversation}`);
        const plan = externalPlan(turnKind, grants);
        const entry = plan.tools.get(call.name);
        const action = typeof call.args === "object" && call.args !== null && "action" in call.args
          ? call.args.action : undefined;
        if (!entry || (entry.actions && (typeof action !== "string" || !entry.actions.includes(action)))
          || (guard && guard(Object.freeze(structuredClone(call))) !== true)) {
          return { content: prompts.get("tools.unknown", { name: call.name }), isError: true };
        }
        const hooks = liveHooks(allHooks, switches.live().mechanism);
        const event: TurnEvent = {
          id: randomUUID(), by: "system", source, turnKind, conversation, input: { text: "" },
          reply: { to: "caller" }, signal,
        };
        const context: ToolContext = {
          agentId: id, conversation, turnKind, clock: plugs.clock, prompts, signal,
          fork() { throw new Error("External tool calls do not support fork"); },
        };
        const finish = plugs.beginOperation?.({ kind: "turn", turnKind });
        try {
          const { result } = await runToolCall(call, {
            event, view: eventView(event), plan, context, prompts, store: plugs.store, clock: plugs.clock,
            onHookError: plugs.onHookError, externalGuard: guard,
            gates: hooks.toolGates.filter(({ hook }) => hook.turnKinds.includes(turnKind)),
            observers: hooks.toolObservers,
            state: { denied: false, counts: new Map() },
          });
          signal.throwIfAborted();
          const content = checkToolContent(result.content, newBudget(), imagePolicy);
          if (content === undefined) throw new Error("Invalid tool receipt content");
          return { content, ...(result.isError ? { isError: true } : {}) };
        } finally {
          finish?.();
        }
      });
    } finally { managed.finish(); }
  }

  const probePortVision: Agent["models"]["probePortVision"] = async (port, options = {}) => {
    // 按回合登记：关闭开始后拒绝，关闭时取消并等它结束。
    const probe = lifecycle.turn(options.signal);
    try {
      const result = await runVisionProbe(port, prompts.get("images.probe"), probe.signal);
      return { declared: port.capabilities?.vision === true, ...result };
    } finally { probe.finish(); }
  };

  agent = {
    id,
    use(mech) {
      lifecycle.assertOpen();
      return assembly.use(mech);
    },
    tools: {
      catalog(turnKind, grants): ExternalToolSpec[] {
        lifecycle.assertOpen();
        const { specs, tools } = externalPlan(turnKind, grants);
        return structuredClone(specs.map(spec => ({ ...spec, actions: tools.get(spec.name)?.actions })));
      },
      run: runExternalTool,
    },
    timeline: timeline.reader(),
    inputRetryStatus(conversation, input, attempt, source, turnKind) {
      return readRetryStatus(plugs.store, timeline, conversation, input, attempt, source, turnKind, imageSettings.current(), instance);
    },
    editHistory(conversation, change) {
      return lifecycle.operation(async () => {
        if (queues.has(conversation)) return { ok: false, reason: "busy" } as const;
        return enqueue(conversation, async () => {
          let changed = false;
          const hadConversation = plugs.store.hasConversation(conversation);
          const value = plugs.store.sql.transaction(() => {
            const { editor, validate } = historyEditor(forkDeps, conversation, () => { changed = true; });
            const result = change(editor);
            if (result instanceof Promise) throw new Error("History transactions must complete synchronously");
            validate();
            if (changed) plugs.store.saveConversationUsage(conversation, undefined);
            return result;
          });
          if (changed) {
            slots.forget(conversation);
            usages.forget(conversation);
            compressor?.forget(conversation);
            loaded.delete(conversation);
            timers.refresh();
          }
          if (changed && hadConversation && !plugs.store.hasConversation(conversation)) {
            await runLifecycleHooks(
              cleanup.afterConversationRemove, "afterConversationRemove", plugs.onHookError, conversation,
            );
          }
          return { ok: true, value } as const;
        });
      });
    },
    toolPermits: {
      list: () => plugs.store.listToolPermits(),
      revoke: (tool, key) => { lifecycle.assertOpen(); plugs.store.removeToolPermit(tool, key); },
    },
    context: {
      ledger: conversation => slots.ledger(conversation),
      invalidateSlots(ids) { lifecycle.assertOpen(); slots.invalidateSlots(ids); },
    },
    switches: {
      list: () => switches.list(),
      // 定时器没有「下一回合」：写库之后当场重排（切片 11 取舍 9）。
      set(target, on, options) {
        lifecycle.assertOpen();
        const result = switches.set(target, on, options);
        if (result.ok) timers.refresh();
        return result;
      },
      reset(target, options) {
        lifecycle.assertOpen();
        const result = switches.reset(target, options);
        if (result.ok) timers.refresh();
        return result;
      },
    },
    images: {
      settings: () => imageSettings.current(),
      configure(patch) {
        lifecycle.assertOpen();
        return imageSettings.configure(patch);
      },
      reset(field) {
        lifecycle.assertOpen();
        return imageSettings.reset(field);
      },
    },
    compress: {
      summary: summaryReader.get,
      canRebuildFromStoredRows(conversation) {
        return compressor?.canRebuildFromStoredRows(conversation) ?? false;
      },
      executions(conversation, options = {}) {
        const { limit = 50, before } = options;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw new Error("Invalid execution log pagination options");
        return structuredClone(plugs.store.listAuxiliaryExecutions(conversation, { limit, ...(before !== undefined ? { before } : {}) }));
      },
      async now(conversation, options = {}) {
        const { rebuild } = options;
        if (rebuild !== undefined && rebuild !== true) throw new TypeError("compress.now rebuild must be true when supplied");
        const managed = lifecycle.turn(options.signal);
        try {
          return await enqueue(conversation, async () => {
            managed.signal.throwIfAborted();
            if (!plugs.store.hasConversation(conversation)) throw new Error(`Conversation not found: ${conversation}`);
            if (!compressor) return { ok: false, reason: "not-configured" as const };
            const imagePolicy = imageSettings.snapshot();
            const live = switches.live();
            const hooks = liveHooks(allHooks, live.mechanism);
            const event: TurnEvent = { id: randomUUID(), by: "system", source: "compress", turnKind: "compress", conversation, input: { text: "" }, reply: { to: "caller" }, signal: managed.signal };
            let usage: ModelUsage | undefined;
            const addUsage = (next: ModelUsage) => { usage = addModelUsage(usage, next); };
            const result = await compressor.maybe({ eventId: event.id, conversation, signal: managed.signal, hooks, addUsage, rebuild,
              auxiliary: requests => auxiliary(event, hooks, live.mechanism, addUsage, requests, imagePolicy),
              committed: () => usages.set(conversation, undefined),
              push: chunk => {
                if (chunk.type !== "compress") return;
                try { void Promise.resolve(options.onProgress?.(chunk.phase, chunk.phase === "end" ? chunk.ok : undefined)).catch(error => report(plugs.onHookError, { at: "onCompress", hook: "compress.progress", error })); }
                catch (error) { report(plugs.onHookError, { at: "onCompress", hook: "compress.progress", error }); }
              },
            }, true);
            return { ...result, ...(usage ? { usage } : {}) };
          });
        } finally { managed.finish(); }
      },
      settings: () => settings?.current(),
      configure(patch) {
        lifecycle.assertOpen();
        if (!settings) throw new Error("Compression is not configured");
        return settings.configure(patch);
      },
      reset(field) {
        lifecycle.assertOpen();
        if (!settings) throw new Error("Compression is not configured");
        return settings.reset(field);
      },
    },
    conversations: {
      create(conversation) {
        lifecycle.assertOpen();
        const cid = newConversationId(plugs.store, conversation);
        const now = plugs.clock.now();
        plugs.store.createConversation({ id: cid, createdAt: now, updatedAt: now });
        return conversationInfo(plugs.store.conversation(cid) as ConversationRow);
      },
      fork: (from, options) => lifecycle.operation(() => enqueue(from, async () => forkView(forkDeps, from, options))),
      get(conversation) {
        const row = plugs.store.conversation(conversation);
        return row && conversationInfo(row);
      },
      list: () => plugs.store.listConversations().map(conversationInfo),
      remove: conversation => lifecycle.operation(async () => {
        if (cleanup.beforeConversationRemove.length) {
          await runLifecycleHooks(
            cleanup.beforeConversationRemove, "beforeConversationRemove", plugs.onHookError, conversation,
          );
        }
        await enqueue(conversation, async () => {
          if (!plugs.store.hasConversation(conversation)) return;
          plugs.store.deleteConversation(conversation);
          slots.forget(conversation);
          usages.forget(conversation);
          compressor?.forget(conversation);
          loaded.delete(conversation);
        });
        if (cleanup.afterConversationRemove.length) {
          await runLifecycleHooks(
            cleanup.afterConversationRemove, "afterConversationRemove", plugs.onHookError, conversation,
          );
        }
      }),
    },
    delivery: {
      post(item) {
        return lifecycle.operation(() => {
          // 不跑回合钩子、不推进槽。guard 在排队前取，投递观察者按出队时的开关选择。
          item = { ...item };
          checkPost(item);
          const check = snapshotGuard(deliveryDeps, item.conversation, item.guard);
          return enqueue(item.conversation, async () => {
            const observers = allHooks.onDelivered.length
              ? liveHooks(allHooks, switches.live().mechanism).onDelivered : [];
            plugs.store.ensureConversation(item.conversation, plugs.clock.now());
            const landed = land(deliveryDeps, {
              conversation: item.conversation, kind: "assistant", content: item.content.trim(),
              ...(item.reasoning ? { reasoning: item.reasoning } : {}),
              origin: { by: item.by, source: item.source, event: item.id },
              ...(item.onceKey !== undefined ? { onceKey: item.onceKey } : {}), check,
            });
            if (landed.message) await notify(plugs, { ...landed.message,
              event: { id: item.id, by: item.by, source: item.source } }, observers);
            return landed.delivered;
          });
        });
      },
    },
    timers: { list: () => timers.list(), status: () => timers.status(), resume: () => timers.resume(),
      inFlight: () => timers.inFlight() },
    models: {
      capabilities: () => ({
        primary: { vision: plugs.model.capabilities?.vision === true },
        ...(plugs.fallbackModel ? { fallback: { vision: plugs.fallbackModel.capabilities?.vision === true } } : {}),
      }),
      async probeVision(options = {}) {
        const target = options.target ?? "primary";
        if (target !== "primary" && target !== "fallback") throw new Error("target must be primary or fallback");
        const port = target === "primary" ? plugs.model : plugs.fallbackModel;
        if (!port) throw new Error("No fallbackModel configured");
        return { target, ...await probePortVision(port, options) };
      },
      probePortVision,
    },
    // 静态部分每次深拷一份：外层改交回值不影响 agent。
    describe() {
      const current = settings?.current();
      const view = structuredClone(described);
      if (plugs.readPromptOverride) {
        const byKey = new Map(prompts.entries().map(item => [item.entry.key, item]));
        for (const entry of view.prompts) {
          const item = byKey.get(entry.key);
          if (item) {
            entry.value = item.value;
            entry.overridden = item.overridden;
          }
        }
      }
      return { ...view, unregisteredMessageKinds: timeline.unregisteredKinds(), switches: switches.list(), ...(current ? { compress: current } : {}) };
    },
    close() {
      return lifecycle.close(() => timers.close(), async () => {
        // Registration already collected these hooks in reverse mount order.
        const failure = await runLifecycleHooks(cleanup.onClose, "onClose", plugs.onHookError);
        if (failure) throw failure.error;
      });
    },
    dispatch(event, options): TurnHandle {
      lifecycle.assertOpen();
      const stream = new TurnStream(options);
      const turn = lifecycle.turn(event.signal);
      try {
        event = { ...event, signal: turn.signal };
        const diagnosticRef = { eventId: event.id, conversation: event.conversation };
        const reply: unknown = event.reply;
        const check = typeof reply === "object" && reply !== null && "to" in reply && (reply.to === "deliver" || reply.to === "record") && "guard" in reply
          ? snapshotGuard(deliveryDeps, event.conversation, reply.guard) : undefined;
        let finish: (() => void) | undefined;
        const complete = async (started: number): Promise<TurnOutcome> => {
          const state: TurnState = { all: [], start: 0 };
          let result: TurnOutcome;
          try {
            let imagePolicy: Required<ImagePolicy>;
            try {
              imagePolicy = imageSettings.snapshot();
              finish = plugs.beginOperation?.({ kind: "turn", turnKind: event.turnKind });
            } finally {
              // 出队即算开始。先取本轮快照，启动失败也要让 started 与 settled 成对。
              if (turnDiagnostic) observeTurn({ phase: "started", ...diagnosticRef, source: event.source,
                turnKind: event.turnKind, parentEventId: options?.diagnosticParentEventId ?? options?.retryOf });
            }
            state.view = eventView(event);
            result = await run(event, stream, state, check, imagePolicy, options);
          } catch (error) {
            result = failureOf(error, state.commitFailed ? undefined : event.signal);
            if (state.accepted && result.kind === "failed" && !(error instanceof SupersededAttempt)) {
              const accepted = state.accepted;
              const failureReason = result.reason;
              try {
                writeAttempt(accepted, () => {
                  if (state.inputPayload) plugs.store.updateMessagePayload(event.conversation, accepted.messageId, state.inputPayload());
                  // 工具可能已经生效。提交本身失败时优先记录失败状态，避免再写一次同一批消息。
                  const keepsRounds = accepted.toolPipelineStarted && !state.commitFailed
                    && ["cancelled", "model", "mechanism", "internal"].includes(failureReason);
                  const rounds = keepsRounds ? state.interrupted?.() : undefined;
                  const origin = { by: event.by, source: event.source, event: event.id };
                  if (rounds?.rows.length) {
                    timeline.appendTurn(event.conversation, rounds.rows, origin, { toolOutcomes: rounds.toolOutcomes });
                  }
                  plugs.store.updateAcceptedInput(event.conversation, accepted.id, { ...accepted, state: "failed", failureReason });
                  clearRetryMarker(plugs.store, event.conversation);
                });
              } catch (finishError) {
                result = failureOf(finishError instanceof SupersededAttempt ? finishError
                  : new Error(`Failed to finalize input: ${errorText(finishError)}. Original error: ${errorText(error)}`));
              }
            }
          }
          if (state.accepted) result = { ...result, acceptedInput: inputRef(state.accepted) };
          // afterTurn 跑完才交回结局、才轮到同会话下一轮：它给下一轮留的东西才可靠。
          // 入口之前就失败（如已取消）时现读一次：关掉的机制的 afterTurn 照样不跑。
          try { if (state.view) await runAfterTurn((state.hooks ?? liveHooks(allHooks, switches.live().mechanism)).afterTurn, state.view, result, state.all.slice(state.start), plugs.onHookError); }
          finally { stream.push({ type: "done" }); stream.finish(); }
          if (turnDiagnostic) {
            const settled = { phase: "settled", ...diagnosticRef, outcome: result.kind,
              elapsedMs: Math.round(performance.now() - started) } as const;
            if (result.kind === "gated") observeTurn({ ...settled, reason: result.by, action: result.action });
            else if (result.kind === "failed") observeTurn({ ...settled, reason: result.reason });
            else if (result.kind === "silent") observeTurn({ ...settled, reason: state.silenceKind });
            else observeTurn({ ...settled, reason: result.delivered && "dropped" in result.delivered
              ? result.delivered.dropped : undefined });
          }
          return result;
        };
        const outcome = enqueue(event.conversation, async () => {
          const started = turnDiagnostic ? performance.now() : 0;
          try { return await complete(started); }
          finally { finish?.(); }
        });
        void outcome.then(turn.finish, turn.finish);
        return { stream, outcome };
      } catch (error) { turn.finish(); throw error; }
    },
  };
  timeline.unregisteredKinds();
  timers.start(liveOwners);
  messageReadings.save(described.messageKinds, plugs.clock, new Map(described.prompts.map(p => [p.key, p.value])));
  for (const slot of slots.unusedSlots()) {
    warn({ code: "UNUSED_SLOT", slot, message: `Slot ${slot} does not appear in any turn kind layout.` });
  }
  return { agent, lifecycle, warn };
}
