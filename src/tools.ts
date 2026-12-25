import { checkGrantFields } from "./assembly-fields.js";
import { MissingPromptVariable } from "./prompts/resolver.js";
import type { RegisteredTool } from "./mechanism.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SpokeWrite } from "./spoke-commit.js";
import { TurnError } from "./failure.js";
import { stripKeepParam } from "./tool-offload.js";
import { report, runToolObservers, type Owned, type ToolGateHook, type ToolObserveHook } from "./hooks.js";
import type { AgentStore, Clock, HookErrorInfo, PromptResolver, ToolCall, ToolConfirmation, ToolContext, ToolDefinition, ToolGrant, ToolResult, ToolSpec, TurnEvent, TurnEventView, TurnKindDeclaration } from "./types.js";
import type { ConfirmRequest, ToolAuxiliaryBlockReason, ToolAuxiliaryRequest, ToolAuxiliaryResult } from "./types.js";
import type { AgentPlugs, ExternalToolRequest, TurnMaxRoundsInput } from "./types.js";

type Prompts = PromptResolver & { placeholders(key: string): string[] | undefined };

export interface ProjectedTool extends RegisteredTool {
  hasKeepParameter?: true;
  source: "default" | "borrowed";
  // 门面工具本类回合开放的动作，按登记顺序。
  actions?: string[];
  limit?: number;
}

export interface TurnKindPlan {
  allowSpokeCommit: boolean;
  allowDynamicFallback: boolean;
  allowEmptyReply?: true;
  tools: Map<string, ProjectedTool>;
  // 启动时拼好，回合里只读。
  specs: ToolSpec[];
  maxToolRounds: number;
}

export function resolveMaxToolRounds(baseline: number, read: AgentPlugs["readMaxToolRounds"],
  input: TurnMaxRoundsInput): number {
  try {
    const value = read?.(input);
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  } catch { /* 读取覆盖失败不应打断当前任务，沿用回合种类原值。 */ }
  return baseline;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const positiveInteger = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
const failure = (content: string): ToolResult => ({ content, isError: true });

function variableHint(name: string): string {
  return `Set descriptionVariables on an ordinary tool. To show {{${name}}} literally, pass descriptionVariables: { ${name}: "{{${name}}}" }`;
}

function checkTool({ tool, owner, descriptionKey, actionKeys }: RegisteredTool, prompts: Prompts, kinds: ReadonlySet<string>): void {
  const where = `Tool ${tool.name} (mechanism ${owner})`;
  if (!Array.isArray(tool.turnKinds)) throw new Error(`${where}: turnKinds must be an array. Use an empty array for a grant-only tool`);
  for (const kind of tool.turnKinds) if (!kinds.has(kind)) throw new Error(`${where}: unregistered turn kind: ${kind}`);
  if (tool.actions === undefined) return;
  const names = Object.keys(tool.actions);
  if (!names.length) throw new Error(`${where}: actions must not be empty`);
  const properties = isRecord(tool.parameters.properties) ? tool.parameters.properties : undefined;
  if (!properties || !isRecord(properties.action)) throw new Error(`${where}: tools with actions must declare an action parameter`);
  const placeholders = [...new Set(prompts.placeholders(descriptionKey) ?? [])];
  if (placeholders.join(",") !== "actions") {
    const extra = placeholders.find(name => name !== "actions");
    const hint = extra ? ` Write out the text for {{${extra}}}. Action descriptions cannot use placeholders.` : "";
    throw new Error(`${where}: description ${descriptionKey} must include {{actions}} as its only placeholder.${hint}`);
  }
  for (const [name, action] of Object.entries(tool.actions)) {
    const placeholdersOf = prompts.placeholders(actionKeys[name]);
    if (!placeholdersOf) throw new Error(`${where}: unregistered prompt for action ${name}: ${actionKeys[name]}`);
    if (placeholdersOf.length) {
      throw new Error(`${where}: action ${name} prompt ${actionKeys[name]} cannot contain placeholders. Write out the text for {{${placeholdersOf[0]}}}.`);
    }
    for (const param of action.params ?? []) {
      if (param === "action" || !Object.hasOwn(properties, param)) throw new Error(`${where}: action ${name} references undeclared parameter ${param}`);
    }
  }
}

function checkGrant(grant: ToolGrant, kind: string, tool: RegisteredTool | undefined): void {
  const where = `Turn kind ${kind} tool ${grant.tool}`;
  if (!tool) throw new Error(`${where} is not registered`);
  if (grant.actions !== undefined) {
    if (!tool.tool.actions) throw new Error(`${where} has no actions and cannot accept an actions grant`);
    if (!Array.isArray(grant.actions) || !grant.actions.length) throw new Error(`${where}: actions must not be empty`);
    const unknown = grant.actions.filter(action => !Object.hasOwn(tool.tool.actions ?? {}, action));
    if (unknown.length) throw new Error(`${where}: unregistered actions: ${unknown.join(", ")}`);
  }
  if (grant.limit !== undefined && !positiveInteger(grant.limit)) throw new Error(`${where}: limit must be a positive integer`);
}

// 门面工具：描述按开放的动作逐行拼，枚举换成子集，只给没开放动作用的参数去掉。
function rawSpec(projected: ProjectedTool, prompts: PromptResolver): ToolSpec {
  const { tool, actions, descriptionKey, actionKeys } = projected;
  if (!tool.actions || !actions) {
    try {
      return { name: tool.name, description: prompts.get(descriptionKey, tool.descriptionVariables), parameters: tool.parameters };
    } catch (error) {
      if (tool.description === undefined || !(error instanceof MissingPromptVariable)) throw error;
      throw new Error(`${error.message}. ${variableHint(error.variable)}`, { cause: error });
    }
  }
  const declared = tool.actions;
  const lines = actions.map(action => `- ${prompts.get(actionKeys[action])}`).join("\n");
  const kept = new Set(actions.flatMap(action => declared[action].params ?? []));
  const dropped = new Set(Object.values(declared).flatMap(action => action.params ?? []).filter(param => !kept.has(param)));
  const properties = Object.fromEntries(Object.entries(tool.parameters.properties as Record<string, unknown>).filter(([name]) => !dropped.has(name)));
  properties.action = { ...(properties.action as Record<string, unknown>), enum: actions };
  const parameters: Record<string, unknown> = { ...tool.parameters, properties };
  if (Array.isArray(tool.parameters.required)) parameters.required = tool.parameters.required.filter(name => !dropped.has(name as string));
  return { name: tool.name, description: prompts.get(descriptionKey, { actions: lines }), parameters };
}

function spec(projected: ProjectedTool, prompts: PromptResolver): ToolSpec {
  const result = rawSpec(projected, prompts);
  if (!projected.hasKeepParameter) return result;
  const properties = isRecord(result.parameters.properties) ? result.parameters.properties : {};
  return { ...result, parameters: { ...result.parameters, properties: {
    ...properties, keep: { type: "boolean", description: prompts.get("tools.keepParam") },
  } } };
}

// 投影 = 工具自己声明的默认种类 + 回合种类点名的；顺序按登记顺序，各回合的相对顺序稳定。
// 关掉的机制的工具从这一回合的表里去掉，含借来的；描述与参数表启动时已拼好，顺序不变。
export function livePlan(
  plan: TurnKindPlan, enabled: (mechanism: string) => boolean, event?: TurnEventView,
): TurnKindPlan {
  const entries = [...plan.tools.values()];
  const eligible = entries.map(({ owner, tool }) => enabled(owner)
    && (tool.available === undefined || (event !== undefined && tool.available(event) === true)));
  if (eligible.every(Boolean)) return plan;
  const tools = new Map<string, ProjectedTool>();
  const specs: ToolSpec[] = [];
  entries.forEach((item, index) => {
    if (!eligible[index]) return;
    tools.set(item.tool.name, item);
    specs.push(plan.specs[index]);
  });
  return { ...plan, tools, specs };
}

export function planTurnKinds(
  declared: Record<string, TurnKindDeclaration>, tools: RegisteredTool[], prompts: Prompts,
  defaultRounds: number, offload = false,
): Map<string, TurnKindPlan> {
  const kinds = new Set(Object.keys(declared));
  for (const kind of kinds) if (!kind.trim()) throw new Error("Turn kind name must not be empty");
  for (const tool of tools) checkTool(tool, prompts, kinds);
  const byName = new Map(tools.map(item => [item.tool.name, item]));
  const plans = new Map<string, TurnKindPlan>();
  for (const [kind, declaration] of Object.entries(declared)) {
    for (const key of ["allowSpokeCommit", "allowDynamicFallback"] as const) {
      if (declaration[key] !== undefined && typeof declaration[key] !== "boolean") {
        throw new Error(`Turn kind ${kind} field ${key} must be a boolean`);
      }
    }
    if (declaration.allowEmptyReply !== undefined && declaration.allowEmptyReply !== true) {
      throw new Error(`Turn kind ${kind} requires allowEmptyReply to be true when specified`);
    }
    if (declaration.maxToolRounds !== undefined && !positiveInteger(declaration.maxToolRounds)) throw new Error(`Turn kind ${kind} requires maxToolRounds to be a positive integer`);
    const grants = new Map<string, ToolGrant>();
    for (const grant of declaration.tools ?? []) {
      if (grants.has(grant.tool)) throw new Error(`Turn kind ${kind} grants the same tool twice: ${grant.tool}`);
      checkGrant(grant, kind, byName.get(grant.tool));
      grants.set(grant.tool, grant);
    }
    const projected = new Map<string, ProjectedTool>();
    for (const item of tools) {
      const grant = grants.get(item.tool.name);
      if (!grant && !item.tool.turnKinds.includes(kind)) continue;
      const all = item.tool.actions && Object.keys(item.tool.actions);
      const actions = all && grant?.actions ? all.filter(action => grant.actions?.includes(action)) : all;
      const source = item.tool.turnKinds.includes(kind) ? "default" as const : "borrowed" as const;
      const properties = item.tool.parameters.properties;
      // W08：归属看原schema，不能因为动作子集暂时藏掉业务keep就把它抢作核参数。
      const hasKeepParameter = offload && !item.tool.disableKeepParameter
        && !(properties && typeof properties === "object" && "keep" in properties);
      projected.set(item.tool.name, {
        ...item, source, ...(actions ? { actions } : {}),
        ...(hasKeepParameter ? { hasKeepParameter: true } : {}),
        ...(grant?.limit !== undefined ? { limit: grant.limit } : {}),
      });
    }
    plans.set(kind, {
      // 仅在声明缺省时保留 0.1.x 的按名称约定。
      allowSpokeCommit: declaration.allowSpokeCommit ?? (kind === "chat"),
      allowDynamicFallback: declaration.allowDynamicFallback ?? (kind === "chat" || kind === "group-chat"),
      tools: projected, specs: [...projected.values()].map(item => spec(item, prompts)),
      maxToolRounds: declaration.maxToolRounds ?? defaultRounds,
      ...(declaration.allowEmptyReply ? { allowEmptyReply: true } : {}),
    });
  }
  return plans;
}

export function narrowToolPlan(
  plan: TurnKindPlan, prompts: PromptResolver, grants?: readonly ToolGrant[],
): TurnKindPlan {
  if (grants !== undefined) checkGrantFields(grants, "grants");
  const byName = grants && new Map(grants.map(grant => [grant.tool, grant]));
  const tools = new Map<string, ProjectedTool>();
  for (const [name, entry] of plan.tools) {
    const grant = byName?.get(name);
    if (byName && !grant) continue;
    if (!entry.actions && grant?.actions !== undefined) continue;
    const actions = entry.actions && (grant
      ? entry.actions.filter(action => grant.actions?.includes(action))
      : entry.actions);
    if (actions?.length === 0) continue;
    // 回合外没有工具回执卸载，keep 只在工具本来就定义该参数时保留。
    tools.set(name, { ...entry, actions, hasKeepParameter: undefined });
  }
  return { ...plan, tools, specs: [...tools.values()].map(entry => spec(entry, prompts)) };
}

export interface PipelineContext {
  spokeWrites?: SpokeWrite[];
  externalGuard?: ExternalToolRequest["guard"];
  runAuxiliary?: (request: ToolAuxiliaryRequest, caller: string) => Promise<ToolAuxiliaryResult>;
  onAuxiliaryBlocked?: (tool: string, reason: ToolAuxiliaryBlockReason) => void;
  execution?: {
    start(call: ToolCall): number;
    finish(id: number, state: "returned" | "failed", result: unknown): void;
  };
  event: TurnEvent;
  view: TurnEventView;
  plan: TurnKindPlan;
  context: ToolContext;
  prompts: PromptResolver;
  store: AgentStore;
  clock: Clock;
  onHookError?: (info: HookErrorInfo) => void;
  // 只含本回合种类的，按 gateOrder 由外到内。
  gates: Owned<ToolGateHook>[];
  observers: Owned<ToolObserveHook>[];
  // 只活在一个回合里，不落库。
  state: { denied: boolean; counts: Map<string, number> };
}

// gate 是机制代码，返回值按 unknown 收窄。
function readResult(raw: unknown): ToolResult | undefined {
  // 块数组里的图片在整条管线之后统一校验，这里只看形状。
  if (!isRecord(raw) || (typeof raw.content !== "string" && !Array.isArray(raw.content))) return undefined;
  if (raw.isError !== undefined && typeof raw.isError !== "boolean") return undefined;
  if (raw.keep !== undefined && raw.keep !== true) return undefined;
  return raw as unknown as ToolResult;
}

function readConfirmation(raw: unknown): ToolConfirmation | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return "invalid";
  const { describe, grantKey } = raw;
  if (typeof describe !== "string") return "invalid";
  if (grantKey !== undefined && (typeof grantKey !== "string" || !grantKey.trim())) return "invalid";
  return { describe, grantKey };
}

const DECISIONS = new Set(["once", "always", "deny", "timeout", "interrupted", "undelivered"]);

interface ToolExecution {
  open: boolean;
  body?: Promise<ToolResult>;
  ran: boolean;
  writes?: SpokeWrite[];
  end?: ToolResult["end"];
  currentTurnImages?: ToolResult["currentTurnImages"];
}

function toolReceipt(result: ToolResult): ToolResult {
  if (!("currentTurnImages" in result)) return result;
  const { currentTurnImages: _previews, ...receipt } = result;
  return receipt;
}

async function executeTool(tool: ToolDefinition, args: unknown, p: PipelineContext,
  writes: SpokeWrite[] | undefined, lease: ToolExecution): Promise<ToolResult> {
  const run = p.runAuxiliary;
  const scope = new AbortController();
  let pending: Promise<void> | undefined;
  const context: ToolContext = {
    ...p.context,
    fork(options) {
      if (!lease.open || scope.signal.aborted) throw new Error("fork is available only during tool execution");
      return p.context.fork(options);
    },
    ...(writes ? { onSpokeCommit(write: SpokeWrite) {
      if (!lease.open || scope.signal.aborted) throw new Error("Register reply commit callbacks only during the current tool call");
      writes.push(write);
    } } : {}),
    ...(run ? { runAuxiliary(request: ToolAuxiliaryRequest) {
      if (!lease.open || scope.signal.aborted) return Promise.reject(new Error("Auxiliary requests are allowed only during the current tool execution"));
      if (pending) return Promise.reject(new Error("Auxiliary requests from the same tool must run serially"));
      const signal = request.signal ? AbortSignal.any([scope.signal, request.signal]) : scope.signal;
      const work = run({ ...request, signal }, tool.name);
      const release = () => { pending = undefined; };
      pending = work.then(release, release);
      return work;
    } } : {}),
  };
  Object.defineProperty(context, "acceptedInput", { enumerable: true, get: () => p.context.acceptedInput });
  try {
    p.event.signal?.throwIfAborted();
    if (!lease.open) throw new Error("Tool call was already settled");
    return await tool.execute(args, context);
  } finally {
    // 插件提前退出也不能留下仍持有父回合资源的节点。
    scope.abort();
    await pending;
  }
}

function confirmRequest(
  p: PipelineContext, call: ToolCall, args: unknown, confirmation: ToolConfirmation,
): ConfirmRequest {
  const { describe, grantKey } = confirmation;
  const id = p.onAuxiliaryBlocked ? `${p.event.id}:aux:${randomUUID()}` : `${p.event.id}:${call.id}`;
  return {
    id,
    conversation: p.event.conversation, tool: call.name, describe,
    ...(grantKey !== undefined ? { grantKey } : {}),
    ...(p.event.signal ? { signal: p.event.signal } : {}),
    ...(p.onAuxiliaryBlocked ? { call: { id: call.id, name: call.name, args: structuredClone(args) } } : {}),
  };
}

// 最里层：确认（看 gate 改过的参数）再执行。
async function confirmAndExecute(
  entry: ProjectedTool, call: ToolCall, approved: unknown, p: PipelineContext, executed: ToolExecution,
): Promise<ToolResult> {
  p.event.signal?.throwIfAborted();
  const { tool } = entry;
  const toolFailure = (error: unknown): ToolResult => {
    // A cancelled execution that threw never returned a receipt. Preserve the unknown outcome.
    p.event.signal?.throwIfAborted();
    const content = errorText(error);
    report(p.onHookError, { at: "tool", hook: tool.name, error });
    return failure(content);
  };
  // next 里的新参数照样过动作检查。
  if (entry.actions) {
    const action = isRecord(approved) ? approved.action : undefined;
    if (typeof action !== "string" || !entry.actions.includes(action)) {
      return failure(p.prompts.get("tools.actionUnavailable", { name: tool.name, action: String(action), actions: entry.actions.join(" / ") }));
    }
  }
  if (p.externalGuard && p.externalGuard(Object.freeze({
    id: call.id, name: call.name, args: structuredClone(approved),
  })) !== true) {
    return failure(p.prompts.get("tools.unknown", { name: call.name }));
  }
  if (tool.confirm) {
    const block = (reason: ToolAuxiliaryBlockReason, message: string): ToolResult => {
      p.onAuxiliaryBlocked?.(tool.name, reason);
      return failure(message);
    };
    let confirmation: ReturnType<typeof readConfirmation>;
    try {
      const own = structuredClone(approved);
      confirmation = readConfirmation(tool.confirm(own));
      if (!isDeepStrictEqual(own, approved)) {
        return block("invalid", `Tool ${tool.name} confirm() changed its arguments in place. Rewrite them in an aroundTool gate with next(args).`);
      }
    } catch (error) { return toolFailure(error); }
    p.event.signal?.throwIfAborted();
    if (confirmation === "invalid") return block("invalid", `Tool ${tool.name} returned an invalid confirmation declaration. The operation was not executed.`);
    if (confirmation) {
      const { describe, grantKey } = confirmation;
      const permitted = grantKey !== undefined && p.store.listToolPermits().some(permit => permit.tool === tool.name && permit.key === grantKey);
      if (!permitted) {
        const confirmer = p.event.confirmer;
        if (!confirmer) return block("unattended", p.prompts.get("tools.unattended", { describe }));
        let decision: unknown;
        try {
          decision = await confirmer(confirmRequest(p, call, approved, confirmation));
        } catch (error) {
          // 异常文本可能包含宿主信息，甚至恰好是 "once" 或 "always"。
          report(p.onHookError, { at: "confirmer", hook: tool.name, error });
          decision = "undelivered";
        }
        p.event.signal?.throwIfAborted();
        // A gate may have returned while approval was pending. Even a persistent grant is stale now.
        if (!executed.open) throw new Error("Tool call was already settled");
        // 确认器是外层实现：不认识的值一律按没执行（fail-closed）。
        if (typeof decision !== "string" || !DECISIONS.has(decision)) {
          return block("invalid", p.prompts.get("tools.confirmUnknown", { decision: String(decision), describe }));
        }
        if (decision === "deny") {
          p.state.denied = true;
          return block("deny", p.prompts.get("tools.confirmDenied", { describe }));
        }
        if (decision === "timeout") return block("timeout", p.prompts.get("tools.confirmTimeout", { describe }));
        if (decision === "undelivered") {
          return block("undelivered", p.prompts.get("tools.confirmUndelivered", { describe }));
        }
        if (decision === "interrupted") return block("interrupted", p.prompts.get("tools.interrupted"));
        // 单条 upsert，不进整轮事务：这一轮失败了，用户点过的「总是允许」也算数。
        if (decision === "always" && grantKey !== undefined) p.store.addToolPermit({ tool: tool.name, key: grantKey, grantedAt: p.clock.now() });
      }
    }
  }
  p.event.signal?.throwIfAborted();
  const executionId = p.execution?.start({ ...call, args: structuredClone(approved) });
  executed.ran = true;
  const writes: SpokeWrite[] | undefined = p.spokeWrites ? [] : undefined;
  let output: ToolResult;
  try {
    executed.body = executeTool(tool, structuredClone(approved), p, writes, executed);
    output = await executed.body;
    if (!isRecord(output)) throw new TypeError(`Tool ${tool.name} returned an invalid result`);
  } catch (error) {
    if (executionId !== undefined) p.execution?.finish(executionId, "failed", { error: errorText(error) });
    return toolFailure(error);
  }
  const result = toolReceipt(output);
  executed.end = result.end;
  if (!result.isError && !result.end) {
    executed.writes = writes;
    executed.currentTurnImages = output.currentTurnImages;
  }
  if (executionId !== undefined) p.execution?.finish(executionId, "returned", result);
  return result;
}

function wrap(entry: ProjectedTool, call: ToolCall, p: PipelineContext, executed: ToolExecution) {
  const layer = async (index: number, args: unknown): Promise<ToolResult> => {
    p.event.signal?.throwIfAborted();
    if (!executed.open) throw new Error("Tool call was already settled");
    // Snapshot synchronously on entry. A gate can retain and mutate its next(args) input at any time.
    let snapshot: unknown;
    try { snapshot = structuredClone(args); }
    catch (cause) {
      const error = new TypeError(`Arguments for tool ${call.name} must be structured-cloneable`, { cause });
      report(p.onHookError, { at: "tool", hook: call.name, error });
      return failure(error.message);
    }
    if (index === p.gates.length) return confirmAndExecute(entry, call, snapshot, p, executed);
    const { hook, owner } = p.gates[index];
    const by = { id: hook.id, mechanism: owner };
    let used = false;
    let raw: unknown;
    try {
      const own = structuredClone(snapshot);
      raw = await hook.run({
        event: p.view,
        call: Object.freeze({ id: call.id, name: call.name, args: own }),
        ...(p.event.signal ? { signal: p.event.signal } : {}),
        next: nextArgs => {
          if (used) throw new Error("next can be called only once");
          used = true;
          if (nextArgs === undefined && !isDeepStrictEqual(own, snapshot)) {
            throw new Error("call.args was changed in place. Pass the rewrite with next(args)");
          }
          const work = layer(index + 1, nextArgs === undefined ? snapshot : nextArgs);
          // A gate may abandon next(). Keep its rejection observable to awaiters without an unhandled rejection.
          void work.catch(() => {});
          return work;
        },
      });
    } catch (error) {
      const signal = p.event.signal;
      if (signal?.aborted && (Object.is(error, signal.reason) || (error instanceof Error && error.name === "AbortError"))) {
        throw signal.reason;
      }
      // 里层 gate 的错经 next 传上来：文字照旧带外层前缀，by 指向真正出错的那个。
      throw new TurnError("mechanism", `aroundTool hook ${hook.id} failed: ${errorText(error)}`, error instanceof TurnError && error.by ? error.by : by);
    }
    const result = readResult(raw);
    // end 只能由 execute 带出：gate 加、改、去掉都不合法。
    if (!result || result.end !== executed.end) throw new TurnError("mechanism", `aroundTool hook ${hook.id} returned an invalid result`, by);
    return toolReceipt(result);
  };
  return layer(0, call.args);
}

// 一条执行管线：每个调用都产出一条结果；gate 抛错时整轮 failed。
export async function runToolCall(call: ToolCall, p: PipelineContext): Promise<{
  result: ToolResult;
  entry?: ProjectedTool;
  preview?: { images: NonNullable<ToolResult["currentTurnImages"]>; keep: boolean };
}> {
  const executed: ToolExecution = { open: true, ran: false };
  const entry = p.plan.tools.get(call.name);
  const stripped = entry?.hasKeepParameter ? stripKeepParam(call) : { call, keep: false };
  call = stripped.call;
  let result: ToolResult;
  if (p.state.denied) result = failure(p.prompts.get("tools.deniedSkip"));
  // 借用以外的工具，在这类回合里就是不存在。
  else if (!entry) result = failure(p.prompts.get("tools.unknown", { name: call.name }));
  else if (call.invalidArgs) result = failure(p.prompts.get("tools.invalidArgs", { name: call.name, error: call.invalidArgs.error, raw: call.invalidArgs.raw.slice(0, 500) }));
  else {
    const action = isRecord(call.args) ? call.args.action : undefined;
    if (entry.actions && (typeof action !== "string" || !entry.actions.includes(action))) {
      result = failure(p.prompts.get("tools.actionUnavailable", { name: call.name, action: String(action), actions: entry.actions.join(" / ") }));
    } else {
      const count = (p.state.counts.get(call.name) ?? 0) + 1;
      p.state.counts.set(call.name, count);
      if (entry.limit !== undefined && count > entry.limit) result = failure(p.prompts.get("tools.limitReached", { name: call.name, limit: entry.limit }));
      else {
        try { result = await wrap(entry, call, p, executed); }
        finally {
          // Stop pending approvals, but drain any body already started. Its errors go through toolFailure.
          executed.open = false;
          if (executed.body) await executed.body.catch(() => {});
        }
      }
    }
  }
  await runToolObservers(p.observers, { event: p.view, call: Object.freeze({ id: call.id, name: call.name, args: call.args }), result, ran: executed.ran }, p.onHookError);
  if (stripped.keep && !result.isError) result = { ...result, keep: true };
  const preview = !result.isError && executed.currentTurnImages !== undefined
    ? { images: executed.currentTurnImages, keep: stripped.keep } : undefined;
  if (!result.isError && !result.end && executed.writes) p.spokeWrites?.push(...executed.writes);
  return { result, ...(entry ? { entry } : {}), ...(preview ? { preview } : {}) };
}
