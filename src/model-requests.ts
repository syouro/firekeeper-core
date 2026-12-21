import { randomUUID } from "node:crypto";
import { errorText, TurnError } from "./failure.js";
import { report, type HookSet } from "./hooks.js";
import { modelErrorDetails, validateModelErrorDetails } from "./model-error.js";
import type { AgentPlugs, Clock, ContextAttempt, ModelChunk, ModelErrorDetails, ModelErrorInfo, ModelPort, ModelRetryDecision,
  ModelRetryPolicy, ModelAttemptInfo, ModelUsage } from "./types.js";

type Request = Omit<Parameters<ModelPort["stream"]>[0], "reportUsage">;
type Context = Pick<ModelErrorInfo, "eventId" | "conversation" | "purpose"> & {
  auxiliary?: boolean;
  hooks?: Pick<HookSet, "onModelAttempt" | "onModelError">;
};
const retryable = new Set(["network", "timeout", "rate-limit", "server", "interrupted"]);

// 按顺序进入每个观察者的同步段。异步失败只报告，不阻塞重试或下一轮请求。
function observe(onError: AgentPlugs["onHookError"], at: "onModelAttempt" | "onModelError",
  hook: string, invoke: () => void | Promise<void>): void {
  const failed = (error: unknown) => report(onError, { at, hook, error });
  try { void Promise.resolve(invoke()).catch(failed); }
  catch (error) { failed(error); }
}

// 自定义端口可能在 details 上附带原始异常等额外属性，只投影已校验的分类字段。
function observerDetails({ kind, status, code, retryAfterMs, diagnostic }: ModelErrorDetails): Readonly<ModelErrorDetails> {
  return Object.freeze({
    kind,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(diagnostic ? { diagnostic: structuredClone(diagnostic) } : {}),
  });
}

function policyOf(value: ModelRetryPolicy | undefined, fallback: ModelPort | undefined): Required<ModelRetryPolicy> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("modelRetry 必须是对象");
  for (const key of Object.keys(value)) {
    if (!["primaryAttempts", "fallbackAttempts", "retryDelayMs", "maxWaitMs"].includes(key)) throw new TypeError(`未知 modelRetry 字段：${key}`);
  }
  const result = {
    primaryAttempts: value.primaryAttempts === undefined ? 2 : value.primaryAttempts,
    fallbackAttempts: value.fallbackAttempts === undefined ? 0 : value.fallbackAttempts,
    retryDelayMs: value.retryDelayMs === undefined ? 1000 : value.retryDelayMs,
    maxWaitMs: value.maxWaitMs === undefined ? 10000 : value.maxWaitMs,
  } as Required<ModelRetryPolicy>;
  if (![1, 2].includes(result.primaryAttempts) || ![0, 1].includes(result.fallbackAttempts)) throw new RangeError("modelRetry 尝试次数不合法");
  for (const key of ["retryDelayMs", "maxWaitMs"] as const) {
    if (!Number.isSafeInteger(result[key]) || result[key] < 1) throw new RangeError(`modelRetry.${key} 必须是正的安全整数`);
  }
  if (result.retryDelayMs > result.maxWaitMs) throw new RangeError("retryDelayMs 不能超过 maxWaitMs");
  if (result.fallbackAttempts && !fallback) throw new TypeError("启用回退需要 fallbackModel");
  return result;
}

function wait(clock: Clock, delay: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let cancel: (() => void) | undefined;
    let settled = false;
    let installing = true;
    let requested = false;
    const finish = () => {
      if (settled) return;
      // 注入时钟可能同步回调；先拿到撤销函数，避免成功后才发现清理失败。
      if (installing) { requested = true; return; }
      settled = true;
      signal?.removeEventListener("abort", abort);
      try { cancel?.(); }
      catch (error) { reject(signal?.aborted ? signal.reason : error); return; }
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    };
    const abort = () => finish();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      cancel = clock.setTimer(clock.now() + delay, finish);
      installing = false;
      if (requested || signal?.aborted) finish();
    } catch (error) {
      settled = true;
      signal?.removeEventListener("abort", abort);
      reject(signal?.aborted ? signal.reason : error);
    }
  });
}

export class ModelRequests {
  private readonly policy: Required<ModelRetryPolicy> | undefined;
  private readonly readRetry: AgentPlugs['readModelRetry'];
  private readonly forRequestFallback?: () => ModelPort | undefined;
  private readonly primary: ModelPort;
  private readonly fallback: ModelPort | undefined;
  private readonly report: AgentPlugs["onModelError"];
  private readonly reportAttempt: AgentPlugs["onModelAttempt"];
  private readonly onHookError: AgentPlugs["onHookError"];
  private readonly reportResponse: AgentPlugs["onModelResponseDiagnostic"];
  private readonly reportTurn: AgentPlugs["onTurnDiagnostic"];
  private readonly capture: AgentPlugs["onContextAttempt"];
  private readonly clock: Clock;

  constructor(policy: ModelRetryPolicy | undefined,
    plugs: Pick<AgentPlugs, "model" | "fallbackModel" | "onModelError" | "onModelResponseDiagnostic"
      | "onTurnDiagnostic" | "onContextAttempt" | "clock" | "readModelRetry" | "onModelAttempt" | "onHookError">,
    forRequestFallback?: () => ModelPort | undefined) {
    this.readRetry = plugs.readModelRetry;
    this.forRequestFallback = forRequestFallback;
    this.policy = policyOf(policy, plugs.fallbackModel);
    this.primary = plugs.model;
    this.fallback = plugs.fallbackModel;
    this.capture = plugs.onContextAttempt;
    this.report = plugs.onModelError;
    this.reportAttempt = plugs.onModelAttempt;
    this.onHookError = plugs.onHookError;
    this.reportResponse = plugs.onModelResponseDiagnostic;
    this.reportTurn = plugs.onTurnDiagnostic;
    this.clock = plugs.clock;
  }

  forTurn(port: ModelPort | undefined, fallback?: () => ModelPort | undefined): ModelRequests {
    if (!port && !fallback) return this;
    // 已选预设的历史和附件不能在失败后静默发送到其他供应商。
    const policy: ModelRetryPolicy | undefined = this.policy && { ...this.policy, fallbackAttempts: 0 };
    return new ModelRequests(policy, { model: port ?? this.primary, clock: this.clock, onModelError: this.report,
      onModelResponseDiagnostic: this.reportResponse, onContextAttempt: this.capture,
      onModelAttempt: this.reportAttempt, onHookError: this.onHookError,
      onTurnDiagnostic: this.reportTurn, readModelRetry: this.readRetry }, fallback);
  }

  private observeModel(context: Context, target: ModelErrorInfo["target"], port: ModelPort,
    actualModel?: string): void {
    try {
      this.reportTurn?.({ phase: "model", ...context, target, selection: port.diagnosticSelection, actualModel });
    } catch { /* 诊断字段缺失或观察出口失败不改变实际模型请求。 */ }
  }

  // prepare 按这次尝试所用的端口重新生成消息：图片按端口能力投影，主 / 备用各自判断。
  async *stream(request: Request, context: Context, validate?: () => void,
    prepare?: (port: ModelPort) => Request["messages"], onRequest?: (id: string) => void,
    detail?: Pick<ContextAttempt, "round" | "anchor" | "sources" | "system" | "current">,
  ): AsyncIterable<ModelChunk> {
    const { signal, ...data } = request;
    const { auxiliary = false, hooks, ...identity } = context;
    const matches = ({ hook }: { hook: { turnKinds?: string[] } }) => hook.turnKinds === undefined
      || (request.turnKind !== undefined && hook.turnKinds.includes(request.turnKind));
    const attempts = hooks?.onModelAttempt.filter(matches) ?? [];
    const errors = hooks?.onModelError.filter(matches) ?? [];
    const hasAttemptObservers = Boolean(this.reportAttempt || attempts.length);
    signal?.throwIfAborted();
    // 每次给端口一份副本，失败端口不能污染下一次的输入或原历史。
    // 有独立投影时，各次请求会复制投影结果，原消息无需同时复制。
    const snapshot = structuredClone(prepare ? { ...data, messages: [] } : data);
    const requestId = randomUUID();
    onRequest?.(requestId);
    let p = this.policy;
    let fallback = this.fallback;
    if (this.readRetry) {
      // 一次逻辑请求连同工具续轮各自冻结策略；缺失显式备用时仍允许主端口重试。
      try {
        const options = this.readRetry();
        try { fallback = options?.fallbackAttempts === 1 ? this.forRequestFallback?.() : undefined; }
        catch {
          // 备用目录损坏时，仍按已核实的主端口策略完成本请求。
          fallback = undefined;
        }
        if (fallback === this.primary) fallback = undefined;
        const configured = options && !fallback && options.fallbackAttempts === 1
          ? { ...options, fallbackAttempts: 0 as const } : options;
        p = policyOf(configured, fallback);
      } catch {
        // 损坏的设置不能妨碍首次发送，也不能让本次请求意外转发到其他端口。
        p = undefined;
        fallback = undefined;
      }
    }
    const primaryAttempts = p?.primaryAttempts ?? 1;
    const total = primaryAttempts + (p?.fallbackAttempts ?? 0);
    let waited = 0;
    for (let attempt = 1; attempt <= total; attempt++) {
      signal?.throwIfAborted();
      const target = attempt <= primaryAttempts ? "primary" : "fallback";
      const observation = { ...identity, requestId, attempt, target,
        ...(request.turnKind !== undefined ? { turnKind: request.turnKind } : {}) } as const;
      const port = target === "primary" ? this.primary : fallback!;
      const input = { ...structuredClone(snapshot), ...(prepare ? { messages: structuredClone(prepare(port)) } : {}), ...(signal ? { signal } : {}) };
      let iterator: AsyncIterator<ModelChunk> | undefined;
      let finished = false;
      let outputStarted = false;
      let metadata: Extract<ModelChunk, { type: "metadata" }> | undefined;
      let decision: ModelRetryDecision | undefined;
      let status: ModelAttemptInfo["status"] = "cancelled";
      let truncated = false;
      let model: string | undefined;
      let usage: ModelUsage | null = null;
      const reportUsage = (value: ModelUsage, name: string) => {
        model = name;
        usage = { ...value };
      };
      try {
        if (this.reportTurn) this.observeModel(identity, target, port);
        let transportObserver;
        if (detail && this.capture) {
          try { transportObserver = this.capture({ ...detail, requestId, attempt, target,
            conversation: context.conversation, eventId: context.eventId }); }
          catch { /* 观察失败不能替代模型结果。 */ }
        }
        iterator = port.stream({
          ...input,
          ...(transportObserver ? { transportObserver } : {}),
          ...(hasAttemptObservers ? { reportUsage } : {}),
        })[Symbol.asyncIterator]();
        while (true) {
          const next = await iterator.next();
          if (hasAttemptObservers && !next.done && next.value.type === "metadata") {
            model = next.value.model;
            if (next.value.usage) usage = { ...next.value.usage };
          }
          signal?.throwIfAborted();
          if (next.done) { finished = true; break; }
          const chunk = next.value;
          if (chunk.type === "metadata") { metadata = structuredClone(chunk); continue; }
          if (chunk.type === "tool_call" || chunk.delta.length > 0) outputStarted = true;
          yield chunk;
        }
        validate?.();
        status = "succeeded";
      } catch (error) {
        if (signal?.aborted) throw error;
        status = "failed";
        const base = modelErrorDetails(error);
        truncated = base.code === "MODEL_OUTPUT_LIMIT";
        const details = base.kind === "response" && !base.diagnostic && metadata?.responseDiagnostic
          ? validateModelErrorDetails({ ...metadata.responseDiagnostic.details, ...base }) : base;
        const stop = (reason: Extract<ModelRetryDecision, { action: "stop" }>["reason"]): ModelRetryDecision => ({ action: "stop", reason });
        if (outputStarted) decision = stop("output-started");
        else if (!retryable.has(details.kind)
          && !(details.kind === "response" && details.code === "MODEL_TOOLLESS_EMPTY")) {
          decision = stop("non-retryable");
        }
        else if (!p) decision = stop("disabled");
        else if (attempt >= total) decision = stop("attempts-exhausted");
        else {
          const delayMs = Math.max(p.retryDelayMs, details.retryAfterMs ?? 0);
          decision = delayMs > p.maxWaitMs - waited ? stop("wait-budget")
            : { action: attempt < primaryAttempts ? "retry" : "fallback", nextAttempt: attempt + 1, delayMs };
        }
        const info = { ...observation, outputStarted, decision };
        if (this.report) observe(this.onHookError, "onModelError", "onModelError", () => this.report?.({
          ...info, error, decision: { ...info.decision },
          details: Object.freeze({ ...details,
            ...(details.diagnostic ? { diagnostic: structuredClone(details.diagnostic) } : {}) }),
        }));
        for (const { hook } of errors) {
          observe(this.onHookError, hook.at, hook.id, () => hook.run(Object.freeze({
            ...info, decision: { ...info.decision }, details: observerDetails(details),
          })));
        }
        if (decision.action === "stop") throw new TurnError("model", errorText(error));
      } finally {
        if (!finished) {
          try { await iterator?.return?.(); } catch { /* 清理错误不覆盖原错误或取消原因。 */ }
        }
        // 帧、metadata 与校验错误共用退出点。重复帧为累计值，不逐帧相加。
        if (hasAttemptObservers) {
          const info: ModelAttemptInfo = {
            ...observation, auxiliary, status, model, usage,
            ...(truncated ? { finishReason: "length" } : {}),
          };
          if (this.reportAttempt) observe(this.onHookError, "onModelAttempt", "onModelAttempt",
            () => this.reportAttempt?.(attempts.length ? structuredClone(info) : info));
          for (const { hook } of attempts) {
            observe(this.onHookError, hook.at, hook.id, () => hook.run(Object.freeze(structuredClone(info))));
          }
        }
      }
      signal?.throwIfAborted();
      if (!decision) {
        if (metadata) {
          const { responseDiagnostic, ...publicMetadata } = metadata;
          if (this.reportTurn && metadata.model) this.observeModel(identity, target, port, metadata.model);
          try {
            if (responseDiagnostic?.abnormal) {
              const details = validateModelErrorDetails(responseDiagnostic.details);
              void Promise.resolve(this.reportResponse?.({ ...observation, details })).catch(() => {});
            }
          } catch { /* 可接受的收尾不受诊断观察影响。 */ }
          yield publicMetadata;
        }
        return;
      }
      if (decision.action !== "stop") {
        waited += decision.delayMs;
        await wait(this.clock, decision.delayMs, signal);
      }
    }
  }
}
