import type { Warn } from "./warnings.js";
import { report, type HookSet } from "./hooks.js";
import { withoutElided } from "./images.js";
import { ModelRequestError } from "./model-error.js";
import type { ModelRequests } from "./model-requests.js";
import type { Slots } from "./slots.js";
import { hasInheritedRecap } from "./summary.js";
import type { CompressRow, Timeline } from "./timeline.js";
import type { SummaryLifecycle } from "./types.js";
import type { OffloadSettings } from "./tool-offload.js";
import type { AgentPlugs } from "./types.js";
import type { AgentStore, Clock, CompressConfig, CompressContext, CompressNowResult, CompressSettings, ConversationSummary, HookErrorInfo, Message, ModelUsage, PromptResolver, TurnChunk } from "./types.js";

// 改过的配置存在核的 agent 级 KV 里；机制的 id 不能是 kernel，不会撞键。
const KEY = { owner: "kernel", key: "compress" } as const;
const FIELDS = ["thresholdTokens", "keepRecentTurns", "maxSummaryChars"] as const;
const MAX_BACKOFF_TURNS = 8;
const BASELINE_GROWTH = 0.25;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;

// 写库之前调：清单里的值是默认值。
export function checkCompress(config: CompressConfig | undefined): CompressSettings | undefined {
  if (config === undefined) return undefined;
  if (!isRecord(config)) throw new Error("compress must be an object");
  const defaults: CompressSettings = {
    thresholdTokens: config.thresholdTokens,
    keepRecentTurns: config.keepRecentTurns ?? 6,
    maxSummaryChars: config.maxSummaryChars ?? 4000,
    automatic: config.automatic ?? true,
  };
  if (typeof defaults.automatic !== "boolean") throw new Error("compress.automatic must be a boolean");
  for (const field of FIELDS) if (!positiveInteger(defaults[field])) throw new Error(`compress.${field} must be a positive integer`);
  return defaults;
}

// 每回合入口现读，改了下一回合生效（照 Hearth effectiveCompress：配置给底，override 叠上去）。
export class CompressSettingsStore {
  constructor(private readonly store: AgentStore, private readonly clock: Clock, private readonly defaults: CompressSettings) {}

  current(): CompressSettings {
    return { ...this.defaults, ...this.overrides() };
  }

  configure(patch: unknown): CompressSettings {
    if (!isRecord(patch)) throw new Error("Compression settings must be an object");
    for (const key of Object.keys(patch)) if (key !== "automatic" && !(FIELDS as readonly string[]).includes(key)) throw new Error(`Unknown compression setting: ${key}`);
    const next = this.overrides();
    if (patch.automatic !== undefined) {
      if (typeof patch.automatic !== "boolean") throw new Error("Compression setting automatic must be a boolean");
      next.automatic = patch.automatic;
    }
    for (const field of FIELDS) {
      const value = patch[field];
      if (value === undefined) continue;
      if (!positiveInteger(value)) throw new Error(`Compression setting ${field} must be a positive integer`);
      next[field] = value;
    }
    this.store.writeKv("agent", KEY, JSON.stringify(next), this.clock.now());
    return this.current();
  }

  reset(field?: keyof CompressSettings): CompressSettings {
    if (field === undefined) this.store.deleteKv("agent", KEY);
    else {
      if (field !== "automatic" && !FIELDS.includes(field)) throw new Error("Unknown compression setting");
      const next = this.rawOverrides();
      delete next[field];
      if (Object.keys(next).length) this.store.writeKv("agent", KEY, JSON.stringify(next), this.clock.now());
      else this.store.deleteKv("agent", KEY);
    }
    return this.current();
  }

  private rawOverrides(): Record<string, unknown> {
    const text = this.store.readKv("agent", KEY);
    if (text === undefined) return {};
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return {}; }
    return isRecord(raw) ? raw : {};
  }

  // 库里的值读出来不合法（手改了库），那一项按默认。
  private overrides(): Partial<CompressSettings> {
    const raw = this.rawOverrides();
    const result: Partial<CompressSettings> = {};
    if (typeof raw.automatic === "boolean") result.automatic = raw.automatic;
    for (const field of FIELDS) {
      const value = raw[field];
      if (positiveInteger(value)) result[field] = value;
    }
    return result;
  }
}

// 保留最近 keep 个用户轮；只按核的 user 种类算轮次（Hearth 审计 core-7），不越过没看见的行（core-3）。
export function pickUpto(rows: CompressRow[], keep: number): number | undefined {
  const users = rows.filter(row => row.entry.kind === "user");
  if (users.length <= keep) return undefined;
  let upto = users[users.length - keep].entry.id;
  const blocked = rows.find(row => row.entry.id < upto && !row.seen);
  if (blocked) upto = blocked.entry.id;
  // 未见屏障可以位于user与附加行之间，切点须回退到整个输入组之前。
  for (const { entry, anchorId } of rows) {
    if (anchorId !== undefined && anchorId < upto && entry.id >= upto) upto = anchorId;
  }
  return rows.some(row => row.entry.id < upto) ? upto : undefined;
}

export interface CompressRun {
  rebuild?: true;
  auxiliary(models: ModelRequests): CompressContext["run"];
  committed(): void;
  eventId: string;
  conversation: string;
  // 本会话上次对话请求报的 inputTokens。
  lastInput?: number;
  signal?: AbortSignal;
  // 本回合按开关滤过的钩子。
  hooks: HookSet;
  push(chunk: TurnChunk): void;
  addUsage(usage: ModelUsage): void;
}

interface ActiveCompressRun extends Omit<CompressRun, "auxiliary"> {
  auxiliary: CompressContext["run"];
  models: ModelRequests;
}

export interface CompressorDeps {
  summaryLifecycles: readonly SummaryLifecycle[];
  warn: Warn;
  currentOffload(): OffloadSettings | undefined;
  store: AgentStore;
  timeline: Timeline;
  slots: Slots;
  prompts: PromptResolver;
  clock: Clock;
  models: ModelRequests;
  selectModel?: AgentPlugs["selectCompressionModel"];
  beginOperation?: AgentPlugs["beginOperation"];
  settings: CompressSettingsStore;
  onError?: (info: HookErrorInfo) => void;
}

function checkVersion(stored: ConversationSummary | undefined, expected: ConversationSummary | undefined) {
  if (stored?.upto !== expected?.upto || stored?.content !== expected?.content || stored?.updatedAt !== expected?.updatedAt
    || hasInheritedRecap(stored) !== hasInheritedRecap(expected)) {
    throw new Error("Cannot overwrite a summary whose version has changed");
  }
}

function requireVoid(result: unknown, hook: string) {
  if (result === undefined) return;
  if (result instanceof Promise) void result.catch(() => {});
  throw new Error(`${hook} must return void synchronously`);
}

// 本回合内部流程：在同会话队列里做完，不重新 dispatch。
export class Compressor {
  // 自动压缩连续出错后先跳过几个回合：失败不清用量，不退避就会每个回合开头都重发一次摘要请求。
  // 只在内存；成功或重启清零，手动压缩不受限。
  private readonly backoff = new Map<string, { failures: number; skip: number }>();

  private readonly baselines = new Map<string, { threshold: number; input?: number; latest?: number }>();

  constructor(private readonly deps: CompressorDeps) {}

  canRebuildFromStoredRows(conversation: string): boolean {
    return this.deps.store.hasConversation(conversation)
      && this.plan(conversation, this.deps.settings.current(), true).ok;
  }

  private plan(conversation: string, settings: CompressSettings, rebuild?: true) {
    const original = this.deps.store.loadSummary(conversation);
    // forkView stores only the visible suffix. Its inherited recap has no local source rows.
    if (rebuild && hasInheritedRecap(original)) return { ok: false, reason: "not-rebuildable" } as const;
    const rows = this.deps.timeline.compressRows(conversation, rebuild ? undefined : original?.upto, this.deps.currentOffload());
    const upto = pickUpto(rows, settings.keepRecentTurns);
    if (upto === undefined) return { ok: false, reason: "nothing-to-compress" } as const;
    const slice = rows.filter(row => row.entry.id < upto && !row.excluded);
    if (rebuild && !slice.length) return { ok: false, reason: "nothing-to-compress" } as const;
    return { ok: true, original, slice, upto } as const;
  }

  forget(conversation: string): void {
    this.backoff.delete(conversation);
    this.baselines.delete(conversation);
  }

  // Only main-model usage counts. Capture the first request before tool receipts inflate the turn.
  observeInput(conversation: string, input: number): void {
    const baseline = this.baselines.get(conversation);
    if (!baseline) return;
    baseline.latest = input;
    if (baseline.input !== undefined) return;
    baseline.input = input;
    if (input <= baseline.threshold) return;
    this.deps.warn({ code: "COMPRESSION_THRESHOLD_BELOW_BASELINE", conversation,
      message: `thresholdTokens (${baseline.threshold}) is below the post-compression baseline (${input}). `
        + `Automatic compression will wait for ${Math.ceil(baseline.threshold * BASELINE_GROWTH)} more input tokens.` });
  }

  // end.ok反映A是否提交；A后取消仍向调用方抛出，调用方可读summary确认已生效内容。
  async maybe(run: CompressRun, manual = false): Promise<CompressNowResult> {
    const settings = this.deps.settings.current();
    const baseline = this.baselines.get(run.conversation);
    if (!run.rebuild && baseline && baseline.threshold !== settings.thresholdTokens) this.baselines.delete(run.conversation);
    else if (!manual && baseline) {
      const { input, latest, threshold } = baseline;
      // The last request may include large tool receipts that disappear on the next turn.
      if (input === undefined || latest === undefined) return { ok: false, reason: "nothing-to-compress" };
      const crossed = input <= threshold && latest > threshold;
      if (!crossed && latest < input + threshold * BASELINE_GROWTH) return { ok: false, reason: "nothing-to-compress" };
    }
    if (!manual && (!settings.automatic || (run.lastInput ?? 0) <= settings.thresholdTokens)) return { ok: false, reason: "nothing-to-compress" };
    const waiting = this.backoff.get(run.conversation);
    if (!manual && waiting && waiting.skip > 0) {
      waiting.skip--;
      return { ok: false, reason: "failed" };
    }
    const plan = this.plan(run.conversation, settings, run.rebuild);
    if (!plan.ok) return plan;
    const finish = this.deps.beginOperation?.({ kind: "compress" });
    let ok = false;
    let errored = false;
    try {
      run.push({ type: "compress", phase: "start" });
      const committed = () => {
        ok = true;
        // 后段取消不撤销已提交摘要，退避也必须在提交时清零，不能等后段返回。
        this.backoff.delete(run.conversation);
        this.baselines.set(run.conversation, { threshold: settings.thresholdTokens });
        run.committed();
      };
      run.signal?.throwIfAborted();
      const port = this.deps.selectModel?.({
        conversation: run.conversation, trigger: manual ? "manual" : "automatic",
      });
      const models = this.deps.models.forTurn(port);
      const active = { ...run, committed, models, auxiliary: run.auxiliary(models) };
      await this.compress(active, settings, plan.slice, plan.upto, plan.original, () => { errored = true; });
      // 钩子主动取消不是出错，不退避；手动触发的失败也不影响自动节奏。
      if (!ok && errored && !manual) {
        const failures = (waiting?.failures ?? 0) + 1;
        // 单次失败多半是瞬时的，下一回合照常再试；连续失败才跳过 1、2、4、8 个回合。
        const skip = failures < 2 ? 0 : Math.min(2 ** (failures - 2), MAX_BACKOFF_TURNS);
        this.backoff.set(run.conversation, { failures, skip });
      }
      return ok ? { ok: true } : { ok: false, reason: "failed" };
    }
    finally {
      finish?.();
      run.push({ type: "compress", phase: "end", ok });
    }
  }

  private calls(run: ActiveCompressRun) {
    let active = true;
    const pending = new Set<Promise<unknown>>();
    const track = <T>(fn: () => Promise<T>): Promise<T> => {
      if (!active) return Promise.reject(new Error("The compression context has expired"));
      const task = Promise.resolve().then(fn);
      pending.add(task);
      void task.then(() => pending.delete(task), () => pending.delete(task));
      return task;
    };
    return {
      complete: (request: Parameters<CompressContext["complete"]>[0]) => track(() => this.complete(request, run)),
      run: (request: Parameters<CompressContext["run"]>[0]) => track(() => run.auxiliary(request)),
      assert: () => { if (!active) throw new Error("The compression context has expired"); run.signal?.throwIfAborted(); },
      close: async () => { active = false; await Promise.allSettled([...pending]); },
    };
  }

  private async compress(
    run: ActiveCompressRun, settings: CompressSettings, slice: CompressRow[], upto: number,
    original: ConversationSummary | undefined, onFailure: () => void,
  ): Promise<boolean> {
    const { store, prompts, clock, onError } = this.deps;
    const { conversation, signal, hooks } = run;
    const previous = run.rebuild ? undefined : original;
    const mode = run.rebuild ? { rebuild: true as const } : {};
    // 中止不是压缩的错：交给回合，按取消处理。
    const fail = (hook: string, error: unknown): false => {
      signal?.throwIfAborted();
      onFailure();
      report(onError, { hook, at: "onCompress", error });
      return false;
    };
    const base = {
      ...mode,
      settings: Object.freeze({ ...settings }),
      conversation, ...(previous ? { previous } : {}), slice: slice.map(row => row.entry), upto, prompts, clock,
      material: slice.map(row => ({ entry: row.entry, speaker: row.speaker, content: row.content })),
      ...(signal ? { signal } : {}),
    };
    const snapshot = () => ({ ...base, ...structuredClone({ ...(previous ? { previous } : {}), slice: base.slice, material: base.material }) });
    const commits: { id: string; run: () => void }[] = [];
    for (const { hook } of hooks.compressBefore) {
      signal?.throwIfAborted();
      let raw: unknown;
      const calls = this.calls(run);
      try { raw = await hook.run({ ...snapshot(), complete: calls.complete, run: calls.run }); }
      catch (error) { return fail(hook.id, error); }
      finally { await calls.close(); }
      signal?.throwIfAborted();
      if (raw === undefined) continue;
      if (isRecord(raw) && raw.cancel === true && Object.keys(raw).length === 1) return false;
      if (isRecord(raw) && !("cancel" in raw) && (raw.commit === undefined || typeof raw.commit === "function")) {
        const holder = raw as { commit?: () => void };
        if (holder.commit) commits.push({ id: hook.id, run: () => holder.commit?.() });
        continue;
      }
      return fail(hook.id, new Error(`onCompress hook ${hook.id} returned an invalid result`));
    }
    signal?.throwIfAborted();
    let content: string;
    const main = hooks.compressMain;
    if (main) {
      let raw: unknown;
      const calls = this.calls(run);
      try { raw = await main.hook.run({ ...snapshot(), complete: calls.complete, run: calls.run }); }
      catch (error) { return fail(main.hook.id, error); }
      finally { await calls.close(); }
      if (!isRecord(raw) || typeof raw.content !== "string" || !raw.content.trim() || (raw.commit !== undefined && typeof raw.commit !== "function")) {
        return fail(main.hook.id, new Error(`Main onCompress hook ${main.hook.id} returned invalid content`));
      }
      content = raw.content;
      const holder = raw as { commit?: () => void };
      if (holder.commit) commits.push({ id: main.hook.id, run: () => holder.commit?.() });
    } else {
      try { content = await this.summarize({ ...base, complete: request => this.complete(request, run), run: run.auxiliary }, slice, previous, settings.maxSummaryChars); }
      catch (error) { return fail("compress", error); }
    }
    signal?.throwIfAborted();
    const summary: ConversationSummary = { upto, content, updatedAt: clock.now() };
    if (hasInheritedRecap(previous)) summary.inherited = true;
    // 全部成功才一起落：摘要与各段的写入在一个事务里，任何一步抛错整个回滚、切点不动。
    let current = "compress";
    try {
      store.sql.transaction(() => {
        if (run.rebuild) {
          checkVersion(store.loadSummary(conversation), original);
          current = "summaryLifecycle.invalidate";
          for (const lifecycle of this.deps.summaryLifecycles) {
            signal?.throwIfAborted();
            requireVoid(lifecycle.invalidate?.(conversation, false), current);
          }
          current = "compress";
        }
        signal?.throwIfAborted();
        store.saveSummary(conversation, summary);
        for (const item of commits) {
          current = item.id;
          signal?.throwIfAborted();
          const result = item.run();
          if (run.rebuild) requireVoid(result, item.id);
        }
        signal?.throwIfAborted();
      });
    } catch (error) { return fail(current, error); }
    run.committed();
    this.deps.slots.invalidate(conversation);
    let latest = summary;
    for (const { hook, owner } of hooks.compressObservers) {
      signal?.throwIfAborted();
      const calls = this.calls(run);
      try {
        await hook.run({ ...mode, conversation, summary: structuredClone(latest), ...(previous ? { previous: structuredClone(previous) } : {}), signal,
          complete: calls.complete, run: calls.run,
          ...(owner === main?.owner ? { replaceSummary: (next: { content: string; commit?: () => void }) => {
            calls.assert();
            if (!next || typeof next.content !== "string" || !next.content.trim() || (next.commit !== undefined && typeof next.commit !== "function")) throw new Error("Invalid summary replacement");
            const replacement = { ...latest, content: next.content, updatedAt: clock.now() };
            store.sql.transaction(() => {
              checkVersion(store.loadSummary(conversation), latest);
              store.saveSummary(conversation, replacement);
              const result = next.commit?.();
              if (run.rebuild) requireVoid(result, hook.id);
            });
            latest = replacement;
            this.deps.slots.invalidate(conversation);
          } } : {}),
        });
      } catch (error) { signal?.throwIfAborted(); report(onError, { hook: hook.id, at: "onCompress", error }); }
      finally { await calls.close(); }
      signal?.throwIfAborted();
    }
    return true;
  }

  // 来源：Hearth compress.ts summarize；说话人按种类的 author 分，修掉「压缩不分种类」。
  private async summarize(ctx: CompressContext, slice: CompressRow[], previous: ConversationSummary | undefined, maxChars: number): Promise<string> {
    const { prompts } = this.deps;
    const text = slice.map(row => {
      const calls = row.entry.message.toolCalls?.length ? ` ${prompts.get("compress.toolCalls", { names: row.entry.message.toolCalls.map(call => call.name).join(", ") })}` : "";
      return `${prompts.get(`compress.speaker.${row.speaker}`)}: ${row.content}${calls}`;
    }).join("\n");
    const messages: Message[] = [];
    if (previous) messages.push({ role: "user", content: prompts.get("compress.previous", { content: previous.content }) });
    messages.push({ role: "user", content: text });
    const instruction = prompts.get("compress.instruction", { maxChars, merge: previous ? prompts.get("compress.merge") : "" });
    messages.push({ role: "user", content: `<system_event>${instruction}</system_event>` });
    const out = (await ctx.complete({ messages })).content.trim();
    // 拒绝空结果和过短的回复，避免模型误把摘要请求当成对话而覆盖旧提要。
    if (!out) throw new Error("Compression stopped because the summarizer returned an empty result");
    const floor = Math.max(Math.ceil(maxChars * 0.05), previous ? Math.ceil(previous.content.length / 3) : 0);
    if (out.length < floor) throw new Error(`Compression stopped because the summary has ${out.length} characters, below the minimum of ${floor}`);
    return out.length > maxChars ? `${out.slice(0, maxChars)}…` : out;
  }

  private async complete(
    request: { system?: string; messages: Message[] }, run: ActiveCompressRun,
  ): Promise<{ content: string; reasoning?: string; model: string }> {
    let content = "";
    let reasoning = "";
    let model = "";
    const stream = run.models.stream({
      messages: request.messages.map(withoutElided),
      ...(request.system !== undefined ? { system: request.system } : {}),
      ...(run.signal ? { signal: run.signal } : {}),
    }, { eventId: run.eventId, conversation: run.conversation, purpose: "compress", hooks: run.hooks }, () => {
      if (!content.trim()) throw new ModelRequestError("Compression stopped because the summarizer returned an empty result", { kind: "response" });
    });
    for await (const chunk of stream) {
      run.signal?.throwIfAborted();
      if (chunk.type === "content") content += chunk.delta;
      else if (chunk.type === "reasoning") reasoning += chunk.delta;
      else if (chunk.type === "metadata") { model = chunk.model; if (chunk.usage) run.addUsage(chunk.usage); }
    }
    return { content, model, ...(reasoning ? { reasoning } : {}) };
  }
}
