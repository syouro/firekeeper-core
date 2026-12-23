import type { AgentStore, Clock, Mechanism, SwitchLevel, SwitchResult, SwitchState, SwitchTarget } from "./types.js";

// 只存外层设过的项；机制的 id 不能是 kernel，不会撞键。
const KEY = { owner: "kernel", key: "switches" } as const;
const LEVELS = new Set<SwitchLevel>(["green", "yellow", "red"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function isSwitchLevel(value: unknown): value is SwitchLevel {
  return typeof value === "string" && LEVELS.has(value as SwitchLevel);
}

// 写库之前调。
export function checkSwitch(mechanism: Mechanism<unknown>): void {
  const declared: unknown = mechanism.switch;
  if (declared === undefined) return;
  const where = `Mechanism ${mechanism.id} switch`;
  if (!isRecord(declared)) throw new Error(`${where} must be an object`);
  if (typeof declared.default !== "boolean") throw new Error(`${where}.default must be a boolean`);
  if (!isSwitchLevel(declared.level)) throw new Error(`${where}.level must be green, yellow or red`);
}

// 一回合用的那一份：入口读一次，整回合不变。
export interface LiveSwitches {
  mechanism(id: string): boolean;
  slot(id: string): boolean;
}

interface Overrides { mechanisms: Record<string, unknown>; slots: Record<string, unknown> }

export interface SwitchableSlot { id: string; owner: string; switchLevel?: SwitchLevel }

export class Switches {
  constructor(
    private readonly store: AgentStore,
    private readonly clock: Clock,
    private readonly mechanisms: Mechanism<unknown>[],
    // 不含核的 recap：它没有开关。
    private readonly slots: SwitchableSlot[],
  ) {}

  live(): LiveSwitches {
    const states = this.compute(this.overrides());
    const mechanisms = new Set(states.filter(item => "mechanism" in item.target && item.effective).map(item => (item.target as { mechanism: string }).mechanism));
    const slots = new Set(states.filter(item => "slot" in item.target && !item.effective).map(item => (item.target as { slot: string }).slot));
    // 核自己的钩子、槽（owner kernel）不在表里，始终生效。
    return {
      mechanism: id => id === "kernel" || mechanisms.has(id),
      slot: id => !slots.has(id),
    };
  }

  list(): SwitchState[] {
    return this.compute(this.overrides());
  }

  set(target: SwitchTarget, on: boolean, options?: { confirmed?: boolean }): SwitchResult {
    if (typeof on !== "boolean") throw new Error("Switch value must be a boolean");
    return this.change(target, options, entries => { entries[this.key(target)] = on; });
  }

  reset(target: SwitchTarget, options?: { confirmed?: boolean }): SwitchResult {
    return this.change(target, options, entries => { delete entries[this.key(target)]; });
  }

  private change(target: SwitchTarget, options: { confirmed?: boolean } | undefined, edit: (entries: Record<string, unknown>) => void): SwitchResult {
    this.check(target);
    const current = this.overrides();
    const next: Overrides = { mechanisms: { ...current.mechanisms }, slots: { ...current.slots } };
    edit("mechanism" in target ? next.mechanisms : next.slots);
    const before = this.compute(current);
    const after = this.compute(next);
    // 看这次改动的后果：跟着关的、reset 回默认关的也算。
    // 没写就交回现在的状态，与 list() 一致。
    const needsConfirm = before.filter((state, index) => state.effective && !after[index].effective && state.level === "red");
    if (needsConfirm.length && options?.confirmed !== true) return { ok: false, needsConfirm };
    if (!Object.keys(next.mechanisms).length && !Object.keys(next.slots).length) this.store.deleteKv("agent", KEY);
    else this.store.writeKv("agent", KEY, JSON.stringify(next), this.clock.now());
    return { ok: true, changed: after.filter((state, index) => before[index].effective !== state.effective) };
  }

  private key(target: SwitchTarget): string {
    return "mechanism" in target ? target.mechanism : target.slot;
  }

  private check(target: unknown): void {
    if (!isRecord(target)) throw new Error("Switch target must be { mechanism } or { slot }");
    const keys = Object.keys(target);
    if (keys.length === 1 && typeof target.mechanism === "string") {
      const mechanism = this.mechanisms.find(item => item.id === target.mechanism);
      if (!mechanism) throw new Error(`Mechanism is not mounted: ${target.mechanism}`);
      if (!mechanism.switch) throw new Error(`Mechanism ${target.mechanism} has no runtime switch`);
      return;
    }
    if (keys.length === 1 && typeof target.slot === "string") {
      if (target.slot === "recap") throw new Error("The recap slot has no switch. Omit compress from the manifest to disable summaries");
      if (!this.slots.some(item => item.id === target.slot)) throw new Error(`Unregistered slot: ${target.slot}`);
      return;
    }
    throw new Error("Switch target must be { mechanism } or { slot }");
  }

  // 库里的值不合法（手改了库）就按没设过；卸掉的机制、改名的槽留着不删，装回来照旧生效。
  private overrides(): Overrides {
    const text = this.store.readKv("agent", KEY);
    if (text === undefined) return { mechanisms: {}, slots: {} };
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { mechanisms: {}, slots: {} }; }
    if (!isRecord(raw)) return { mechanisms: {}, slots: {} };
    return {
      mechanisms: isRecord(raw.mechanisms) ? raw.mechanisms : {},
      slots: isRecord(raw.slots) ? raw.slots : {},
    };
  }

  // 机制按清单顺序算：依赖必排在前，算到它时 needs 都已算好。
  private compute(overrides: Overrides): SwitchState[] {
    const effective = new Map<string, boolean>();
    const states: SwitchState[] = [];
    const own = (entries: Record<string, unknown>, id: string, fallback: boolean) => {
      const value = Object.hasOwn(entries, id) ? entries[id] : undefined;
      return typeof value === "boolean" ? value : fallback;
    };
    for (const mechanism of this.mechanisms) {
      const declared = mechanism.switch;
      const fallback = declared?.default ?? true;
      const on = declared ? own(overrides.mechanisms, mechanism.id, fallback) : true;
      const live = on && mechanism.needs.every(need => effective.get(need.id) === true);
      effective.set(mechanism.id, live);
      states.push({ target: { mechanism: mechanism.id }, ...(declared ? { level: declared.level } : {}), default: fallback, on, effective: live });
    }
    const levels = new Map(this.mechanisms.map(item => [item.id, item.switch?.level]));
    for (const slot of this.slots) {
      const on = own(overrides.slots, slot.id, true);
      states.push({
        target: { slot: slot.id },
        level: slot.switchLevel ?? levels.get(slot.owner) ?? "green",
        default: true, on,
        effective: on && effective.get(slot.owner) === true,
      });
    }
    return states;
  }
}
