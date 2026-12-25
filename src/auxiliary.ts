import type { LocalizedPrompts } from "./prompts/resolver.js";
import { randomUUID } from "node:crypto";
import { elideToolMessages } from "./tool-offload.js";
import { eventView, report, type HookSet } from "./hooks.js";
import { appendText, checkToolContent, newBudget, project, textOf } from "./images.js";
import { ModelRequestError } from "./model-error.js";
import type { ModelRequests } from "./model-requests.js";
import { livePlan, resolveMaxToolRounds, runToolCall, type PipelineContext, type TurnKindPlan } from "./tools.js";
import type { AgentStore, AuxiliaryRequest, AuxiliaryResult, Clock, HookErrorInfo, ImagePolicy, Message, ModelUsage, ToolCall, ToolContext, TurnEvent } from "./types.js";
import type { AgentPlugs, ModelSignatures, ToolAuxiliaryRequest, ToolAuxiliaryResult } from "./types.js";

export function addModelUsage(previous: ModelUsage | undefined, next: ModelUsage): ModelUsage {
  return { inputTokens: (previous?.inputTokens ?? 0) + next.inputTokens, outputTokens: (previous?.outputTokens ?? 0) + next.outputTokens,
    ...(previous?.cacheHitTokens === undefined && next.cacheHitTokens === undefined ? {} : { cacheHitTokens: (previous?.cacheHitTokens ?? 0) + (next.cacheHitTokens ?? 0) }) };
}

interface AuxiliaryDeps {
  readMaxToolRounds?: AgentPlugs["readMaxToolRounds"];
  offload?: boolean;
  agentId: string;
  event: TurnEvent;
  hooks: HookSet;
  enabled(owner: string): boolean;
  plans: Map<string, TurnKindPlan>;
  models: ModelRequests;
  store: AgentStore;
  prompts: LocalizedPrompts;
  clock: Clock;
  imagePolicy: Required<ImagePolicy>;
  onError?: (info: HookErrorInfo) => void;
  addUsage(usage: ModelUsage): void;
  fork: ToolContext["fork"];
}

interface ToolScope extends Pick<PipelineContext, "plan" | "view"> {
  caller: string;
  state: PipelineContext["state"];
}

interface ToolRun extends ToolScope {
  event: TurnEvent;
}

// 父操作已经持有会话队列，辅助请求在原回合内复用执行管线。
export class AuxiliaryRunner {
  private readonly operationId = randomUUID();
  private readonly state = { denied: false, counts: new Map<string, number>() };
  private rounds = 0;
  private ceiling?: number;
  private ordinal = 0;
  private busy = false;
  constructor(private readonly deps: AuxiliaryDeps) {}

  async run(request: AuxiliaryRequest): Promise<AuxiliaryResult> {
    if (this.busy) throw new Error("Auxiliary turns within a compression operation must run serially");
    this.busy = true;
    try {
      const result = await this.execute(request);
      if (result.kind === "confirmation-blocked") throw new Error("Unknown confirmation outcome in a compression auxiliary turn");
      return result;
    } finally { this.busy = false; }
  }

  async runFromTool(request: ToolAuxiliaryRequest, scope: ToolScope): Promise<ToolAuxiliaryResult> {
    const { signal, confirmation, ...input } = request;
    if (confirmation !== "inherit" && confirmation !== "unattended") throw new Error("Invalid auxiliary confirmation mode");
    const event = this.deps.event;
    const childSignal = signal && event.signal ? AbortSignal.any([signal, event.signal]) : signal ?? event.signal;
    return this.execute({ ...input, turnKind: event.turnKind }, {
      ...scope, event: {
        ...event, signal: childSignal, confirmer: confirmation === "inherit" ? event.confirmer : undefined,
      },
    });
  }

  private async execute(request: AuxiliaryRequest, scope?: ToolRun): Promise<ToolAuxiliaryResult> {
    const d = this.deps;
    const declared = scope?.plan ?? d.plans.get(request.turnKind);
    if (!declared) throw new Error(`Unregistered auxiliary turn kind: ${request.turnKind}`);
    if (!Array.isArray(request.tools) ||
      request.tools.some(name => typeof name !== "string" || (!scope && !declared.tools.has(name)))) {
      throw new Error("Auxiliary tools must belong to the registered tool projection");
    }
    if (new Set(request.tools).size !== request.tools.length) throw new Error("The auxiliary tool subset contains duplicate names");
    const declaredMax = scope ? declared.maxToolRounds : resolveMaxToolRounds(declared.maxToolRounds,
      d.readMaxToolRounds, { by: "system", replyTo: "caller", turnKind: request.turnKind });
    const requestedMax = request.maxToolRounds ?? declaredMax;
    if (!Number.isSafeInteger(requestedMax) || requestedMax < 1 || (!scope && requestedMax > declaredMax)) {
      throw new Error("Auxiliary tool rounds cannot exceed the existing limit");
    }
    const max = Math.min(requestedMax, declaredMax);
    const roundsExhausted = d.prompts.get(request.roundsExhaustedKey ?? "tools.roundsExhausted");
    this.ceiling = Math.min(this.ceiling ?? max, max);
    const live = scope?.plan ?? livePlan(declared, d.enabled);
    const selected = new Set(request.tools.filter(name => name !== scope?.caller
      && live.tools.get(name)?.tool.available === undefined));
    const specs = live.specs.filter(spec => selected.has(spec.name));
    if (scope) {
      const order = new Map(request.tools.map((name, index) => [name, index]));
      specs.sort((left, right) => (order.get(left.name) ?? 0) - (order.get(right.name) ?? 0));
    }
    const plan = {
      ...live, tools: new Map([...live.tools].filter(([name]) => selected.has(name))), specs,
    };
    const event: TurnEvent = scope?.event ?? {
      ...d.event, by: "system", source: "compress", turnKind: request.turnKind,
      input: { text: "" }, reply: { to: "caller" },
    };
    const state = scope?.state ?? this.state;
    const signal = event.signal;
    const messages = structuredClone(request.messages);
    let executing = false;
    let requestId = "";
    const context: ToolContext = {
      agentId: d.agentId, conversation: event.conversation, turnKind: request.turnKind,
      prompts: d.prompts, clock: d.clock, signal,
      fork: options => {
        if (scope) throw new Error("Auxiliary execution within a tool cannot fork");
        if (!executing) throw new Error("fork is available only during tool execution");
        return d.fork(options);
      },
    };
    Object.defineProperty(context, "acceptedInput", { get: () => undefined });
    const confirmation: { blocked?: ToolAuxiliaryResult } = {};
    const pipeline: PipelineContext = {
      event, view: scope?.view ?? eventView(event), plan, context, prompts: d.prompts,
      store: d.store, clock: d.clock, state,
      gates: d.hooks.toolGates.filter(({ hook }) => hook.turnKinds.includes(request.turnKind)),
      observers: d.hooks.toolObservers, onHookError: d.onError,
    };
    if (scope) {
      pipeline.onAuxiliaryBlocked = (tool, reason) => {
        confirmation.blocked = { kind: "confirmation-blocked", tool, reason };
      };
    } else {
      pipeline.execution = {
        start: call => d.store.startAuxiliaryExecution({
          conversation: event.conversation, operationId: this.operationId, requestId, ordinal: ++this.ordinal,
          callId: call.id, toolName: call.name, args: call.args, startedAt: d.clock.now(),
        }),
        finish: (id, state, result) => {
          try { d.store.finishAuxiliaryExecution(id, state, result, d.clock.now()); }
          catch (error) { report(d.onError, { at: "onCompress", hook: "compress.execution", error }); }
        },
      };
    }
    let usage: ModelUsage | undefined;
    const budget = newBudget();
    for (;;) {
      signal?.throwIfAborted();
      const roundLimitReached = this.rounds >= this.ceiling && plan.specs.length > 0 && !state.denied;
      const available = this.rounds < this.ceiling && plan.specs.length && !state.denied ? plan.specs : undefined;
      let input = messages;
      if (!available && this.rounds >= this.ceiling && messages.at(-1)?.role === "tool") {
        const last = messages[messages.length - 1];
        input = [...messages.slice(0, -1), { ...last, content: appendText(last.content, roundsExhausted) }];
      }
      if (available) this.rounds++;
      if (d.offload) input = elideToolMessages(input, d.prompts);
      let content = "", reasoning = "", model = "";
      let modelSignatures: ModelSignatures | undefined;
      const calls: ToolCall[] = [];
      for await (const chunk of d.models.stream({
        system: request.system, messages: input, tools: available, signal, turnKind: request.turnKind,
      },
        { eventId: event.id, conversation: event.conversation, purpose: scope ? "turn" : "compress",
          auxiliary: true, hooks: d.hooks }, () => {
          if (calls.length && !available) {
            if (!state.denied) throw new ModelRequestError("The model returned tool calls when no tools were offered", { kind: "response" });
            calls.length = 0;
          }
        }, port => project({ messages: input, start: 0, policy: d.imagePolicy, prompts: d.prompts }, port.capabilities?.vision === true).messages,
        id => { requestId = id; })) {
        signal?.throwIfAborted();
        if (chunk.type === "content") content += chunk.delta;
        else if (chunk.type === "reasoning") reasoning += chunk.delta;
        else if (chunk.type === "tool_call") calls.push(chunk.call);
        else if (chunk.type === "metadata") {
          model = chunk.model;
          modelSignatures = chunk.modelSignatures;
          if (chunk.usage) { usage = addModelUsage(usage, chunk.usage); d.addUsage(chunk.usage); }
        }
      }
      signal?.throwIfAborted();
      const result = (kind: AuxiliaryResult["kind"], text = content): AuxiliaryResult => ({
        kind, content: text, model, ...(roundLimitReached ? { roundLimitReached: true } : {}),
        ...(reasoning ? { reasoning } : {}), ...(usage ? { usage } : {}),
      });
      // 收成的空文本是合法“无收成”，由插件区别于近期摘要退化。
      if (!calls.length) return result("spoke");
      messages.push({ role: "assistant", content, toolCalls: calls,
        ...(reasoning ? { reasoningContent: reasoning } : {}),
        ...(modelSignatures ? { modelSignatures } : {}) });
      for (const call of calls) {
        signal?.throwIfAborted();
        executing = true;
        let ran: Awaited<ReturnType<typeof runToolCall>>;
        try { ran = await runToolCall(call, pipeline); }
        finally { executing = false; }
        signal?.throwIfAborted();
        if (confirmation.blocked) return confirmation.blocked;
        if (ran.result.end) return result("silent", textOf(ran.result.content));
        const content = checkToolContent(ran.result.content, budget, d.imagePolicy);
        if (content === undefined) throw new Error(`Auxiliary tool ${call.name} returned invalid content`);
        messages.push({ role: "tool", toolCallId: call.id, content, ...(ran.result.keep ? { elided: false } : {}) });
      }
    }
  }
}
