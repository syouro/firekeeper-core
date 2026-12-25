import type { HookDeclaration, HookErrorInfo, Message, TurnEvent, TurnEventView, TurnOutcome } from "./types.js";

type GateHook = Extract<HookDeclaration, { at: "beforeTurn" }>;
export type ToolGateHook = Extract<HookDeclaration, { at: "aroundTool"; kind: "gate" }>;
export type ToolObserveHook = Extract<HookDeclaration, { at: "aroundTool"; kind: "observe" }>;
type AfterTurnHook = Extract<HookDeclaration, { at: "afterTurn" }>;
type SessionLoadHook = Extract<HookDeclaration, { at: "onSessionLoad" }>;
export type CompressBeforeHook = Extract<HookDeclaration, { at: "onCompress"; kind: "gate"; stage: "before" }>;
export type CompressMainHook = Extract<HookDeclaration, { at: "onCompress"; kind: "gate"; stage: "main" }>;
export type CompressObserveHook = Extract<HookDeclaration, { at: "onCompress"; kind: "observe" }>;
export interface Owned<H> { hook: H; owner: string }

export interface HookSet {
  // 已按 gateOrder 排好。
  gates: Owned<GateHook>[];
  // 已按 gateOrder 排好，由外到内。
  toolGates: Owned<ToolGateHook>[];
  toolObservers: Owned<ToolObserveHook>[];
  afterTurn: Owned<AfterTurnHook>[];
  onSessionLoad: Owned<SessionLoadHook>[];
  onModelAttempt: Owned<Extract<HookDeclaration, { at: "onModelAttempt" }>>[];
  onModelError: Owned<Extract<HookDeclaration, { at: "onModelError" }>>[];
  onDelivered: Owned<Extract<HookDeclaration, { at: "onDelivered" }>>[];
  // 已按 gateOrder 排好。
  compressBefore: Owned<CompressBeforeHook>[];
  compressMain?: Owned<CompressMainHook>;
  compressObservers: Owned<CompressObserveHook>[];
}

const KINDS_OF: Record<HookDeclaration["at"], readonly string[]> = {
  beforeTurn: ["gate"],
  aroundTool: ["gate", "observe"],
  afterTurn: ["observe"],
  onSessionLoad: ["observe"],
  onModelAttempt: ["observe"],
  onModelError: ["observe"],
  onDelivered: ["observe"],
  onCompress: ["gate", "observe"],
};

function checkTurnKinds(hook: { turnKinds?: unknown }, where: string, registered: ReadonlySet<string>): void {
  if (!Array.isArray(hook.turnKinds) || hook.turnKinds.length === 0) throw new Error(`${where}: turnKinds must not be empty`);
  for (const kind of hook.turnKinds) {
    if (typeof kind !== "string" || !kind.trim()) throw new Error(`${where}: turnKinds contains an empty turn kind`);
    if (!registered.has(kind)) throw new Error(`${where}: unregistered turn kind: ${kind}`);
  }
}

type AnyGate = { at: "beforeTurn"; owned: Owned<GateHook> } | { at: "aroundTool"; owned: Owned<ToolGateHook> } | { at: "onCompress"; owned: Owned<CompressBeforeHook> };

// beforeTurn、aroundTool 与压缩前段共用 gateOrder，各阶段保持相对顺序。
export function collectHooks(declared: { hook: HookDeclaration; owner: string }[], gateOrder: string[] = [], registered: ReadonlySet<string> = new Set()): HookSet {
  const seen = new Set<string>();
  const gates = new Map<string, AnyGate>();
  const toolObservers: Owned<ToolObserveHook>[] = [];
  const afterTurn: Owned<AfterTurnHook>[] = [];
  const onSessionLoad: Owned<SessionLoadHook>[] = [];
  const onModelAttempt: HookSet["onModelAttempt"] = [];
  const onModelError: HookSet["onModelError"] = [];
  const onDelivered: HookSet["onDelivered"] = [];
  const compressObservers: Owned<CompressObserveHook>[] = [];
  let compressMain: Owned<CompressMainHook> | undefined;
  for (const { hook, owner } of declared) {
    const where = `Mechanism ${owner} hook ${hook.id}`;
    if (typeof hook.id !== "string" || !hook.id.startsWith(`${owner}.`) || hook.id.length === owner.length + 1) throw new Error(`Mechanism ${owner} requires hook ids prefixed with ${owner}. (received ${hook.id})`);
    if (seen.has(hook.id)) throw new Error(`Duplicate hook id: ${hook.id}`);
    seen.add(hook.id);
    const allowed = Object.hasOwn(KINDS_OF, hook.at) ? KINDS_OF[hook.at] : undefined;
    if (!allowed) throw new Error(`${where}: at must be ${Object.keys(KINDS_OF).join(" / ")}`);
    if (!allowed.includes(hook.kind)) throw new Error(`${where}: ${hook.at} must be ${allowed.join(" / ")}`);
    if (hook.at === "beforeTurn") { checkTurnKinds(hook, where, registered); gates.set(hook.id, { at: "beforeTurn", owned: { hook, owner } }); }
    else if (hook.at === "aroundTool") {
      checkTurnKinds(hook, where, registered);
      if (hook.kind === "gate") gates.set(hook.id, { at: "aroundTool", owned: { hook, owner } });
      else toolObservers.push({ hook, owner });
    }
    else if (hook.at === "afterTurn") { checkTurnKinds(hook, where, registered); afterTurn.push({ hook, owner }); }
    else if (hook.at === "onSessionLoad") onSessionLoad.push({ hook, owner });
    else if (hook.at === "onModelAttempt" || hook.at === "onModelError") {
      if (hook.turnKinds !== undefined) checkTurnKinds(hook, where, registered);
      if (hook.at === "onModelAttempt") onModelAttempt.push({ hook, owner });
      else onModelError.push({ hook, owner });
    }
    else if (hook.at === "onDelivered") {
      if ("turnKinds" in hook) throw new Error(`${where}: onDelivered cannot declare turnKinds`);
      onDelivered.push({ hook, owner });
    }
    else if (hook.kind === "gate") {
      const stage: unknown = hook.stage;
      if (stage === "before") gates.set(hook.id, { at: "onCompress", owned: { hook: hook as CompressBeforeHook, owner } });
      else if (stage === "main") {
        if (compressMain) throw new Error(`Only one main onCompress hook is allowed: ${compressMain.hook.id} and ${hook.id}`);
        compressMain = { hook: hook as CompressMainHook, owner };
      } else throw new Error(`${where}: onCompress gates require stage before or main`);
    } else {
      if ((hook as { stage?: unknown }).stage !== undefined) throw new Error(`${where}: onCompress observers cannot declare stage`);
      compressObservers.push({ hook, owner });
    }
  }
  const ordered: Owned<GateHook>[] = [];
  const toolGates: Owned<ToolGateHook>[] = [];
  const compressBefore: Owned<CompressBeforeHook>[] = [];
  const listed = new Set<string>();
  for (const id of gateOrder) {
    if (listed.has(id)) throw new Error(`Duplicate gateOrder entry: ${id}`);
    if (id === compressMain?.hook.id) throw new Error(`gateOrder cannot include the main onCompress hook (stage: "main"): ${id}`);
    listed.add(id);
    const gate = gates.get(id);
    if (!gate) throw new Error(`gateOrder entry ${id} is not a registered gate`);
    if (gate.at === "beforeTurn") ordered.push(gate.owned);
    else if (gate.at === "aroundTool") toolGates.push(gate.owned);
    else compressBefore.push(gate.owned);
  }
  const missing = [...gates.keys()].filter(id => !listed.has(id));
  if (missing.length) throw new Error(`Gates missing from gateOrder: ${missing.join(", ")}`);
  return { gates: ordered, toolGates, toolObservers, afterTurn, onSessionLoad, onModelAttempt, onModelError,
    onDelivered, compressBefore, ...(compressMain ? { compressMain } : {}), compressObservers };
}

// 一回合用的钩子：关掉的机制的全部跳过；主段关了就跑核的默认做法。
export function liveHooks(hooks: HookSet, enabled: (mechanism: string) => boolean): HookSet {
  const keep = <H>(list: Owned<H>[]) => list.filter(({ owner }) => enabled(owner));
  const main = hooks.compressMain && enabled(hooks.compressMain.owner) ? hooks.compressMain : undefined;
  return {
    gates: keep(hooks.gates), toolGates: keep(hooks.toolGates), toolObservers: keep(hooks.toolObservers),
    afterTurn: keep(hooks.afterTurn), onSessionLoad: keep(hooks.onSessionLoad),
    onModelAttempt: keep(hooks.onModelAttempt), onModelError: keep(hooks.onModelError), onDelivered: keep(hooks.onDelivered),
    compressBefore: keep(hooks.compressBefore), ...(main ? { compressMain: main } : {}), compressObservers: keep(hooks.compressObservers),
  };
}

export function eventView(event: TurnEvent): TurnEventView {
  const { signal: _signal, confirmer: _confirmer, ...rest } = event;
  return Object.freeze({ ...rest, input: Object.freeze({ ...rest.input }), reply: Object.freeze({ ...rest.reply }) });
}

export function report(onError: ((info: HookErrorInfo) => void) | undefined, info: HookErrorInfo): void {
  // 报告不属于回合收尾，但同步异常与异步拒绝都不能拖垮宿主。
  try { void Promise.resolve(onError?.(info)).catch(() => {}); } catch { /* 吞掉 */ }
}

export async function runToolObservers(hooks: Owned<ToolObserveHook>[], ctx: Parameters<ToolObserveHook["run"]>[0], onError?: (info: HookErrorInfo) => void): Promise<void> {
  for (const { hook } of hooks) {
    if (!hook.turnKinds.includes(ctx.event.turnKind)) continue;
    try {
      const call = Object.freeze({ ...ctx.call, args: structuredClone(ctx.call.args) });
      await hook.run({ ...ctx, call, result: { ...ctx.result } });
    }
    catch (error) { report(onError, { hook: hook.id, at: "aroundTool", error }); }
  }
}

export async function runAfterTurn(hooks: Owned<AfterTurnHook>[], view: TurnEventView, outcome: TurnOutcome, messages: Message[], onError?: (info: HookErrorInfo) => void): Promise<void> {
  for (const { hook } of hooks) {
    if (!hook.turnKinds.includes(view.turnKind)) continue;
    try { await hook.run({ event: view, outcome, messages: [...messages] }); }
    catch (error) { report(onError, { hook: hook.id, at: "afterTurn", error }); }
  }
}

export async function runSessionLoad(hooks: Owned<SessionLoadHook>[], conversation: string, created: boolean, onError?: (info: HookErrorInfo) => void): Promise<void> {
  // 会话初始化只执行一次，不能因单轮取消而永久漏掉剩余观察钩子。
  for (const { hook } of hooks) {
    try { await hook.run({ conversation, created }); }
    catch (error) { report(onError, { hook: hook.id, at: "onSessionLoad", error }); }
  }
}

export async function runCompressObservers(hooks: Owned<CompressObserveHook>[], ctx: Parameters<CompressObserveHook["run"]>[0], onError?: (info: HookErrorInfo) => void): Promise<void> {
  for (const { hook } of hooks) {
    try { await hook.run(ctx); }
    catch (error) { report(onError, { hook: hook.id, at: "onCompress", error }); }
  }
}
