import { isSwitchLevel, type LiveSwitches, type SwitchableSlot } from "./switches.js";
import { report } from "./hooks.js";
import { copyLayoutItem, isCacheBreak as isBreak } from "./slot-layout.js";
import type { ContextSource, LayoutItem } from "./types.js";
import type { AgentStore, CacheBreak, Clock, ContextLedgerEntry, ContextLedgerRow, HookErrorInfo, MountContext, PromptResolver, SlotDeclaration, SlotRefresh, TurnEventView, TurnKindDeclaration } from "./types.js";

/** Mark an allowed system prompt split for adapters with explicit cache controls. */
export const CACHE_BREAK: CacheBreak = Object.freeze({ cacheBreak: true as const });

type Area = "system" | "prefix" | "suffix";
type Mode = SlotRefresh["mode"];
interface OwnedSlot { slot: SlotDeclaration; owner: string }
interface Layout { system: (LayoutItem | CacheBreak)[]; prefix: LayoutItem[]; suffix: LayoutItem[] }

const AREAS: Area[] = ["system", "prefix", "suffix"];
const MODES = new Set<Mode>(["snapshot", "perTurn", "persisted", "baselineDelta", "reentry", "oneShot"]);
// 每轮变的内容不进 system：它在最前面，一变就打断整段前缀缓存。
const ALLOWED: Record<Area, readonly Mode[]> = {
  system: ["snapshot", "perTurn", "baselineDelta", "oneShot"],
  prefix: ["persisted", "baselineDelta", "reentry"],
  suffix: ["persisted"],
};
const EMPTY: Layout = { system: [], prefix: [], suffix: [] };

const positiveInteger = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;

// 与 Hearth renderTurnPrefix / affixContent 的分隔一致；空的不占位。
export function affix(content: string, prefix?: string, suffix?: string): string {
  return [...(prefix ? [prefix] : []), content, ...(suffix ? [suffix] : [])].join("\n\n");
}

interface ConversationState {
  // snapshot 与 baselineDelta 的基线。
  frozen: Map<string, string | undefined>;
  // baselineDelta：基线初始化的去重基准，之后只随已落库的增量推进。
  seen: Map<string, string | undefined>;
  posts: Map<string, { content: string; version: number }>;
  // 快照与基线取于哪一天（本 agent 时区）；跨天首次装配重取。
  day?: string;
}

// 回合落地之后才生效的变化（取舍 12）。
export interface SlotPending {
  conversation: string;
  seen: Map<string, string | undefined>;
  cleared: { slot: string; version: number }[];
}

export interface Assembled {
  sources?: ContextSource[];
  system?: string;
  cacheBreaks: number[];
  prefix?: string;
  suffix?: string;
  pending: SlotPending;
}

export interface AssembleInput {
  captureSources?: boolean;
  conversation: string;
  turnKind: string;
  view: TurnEventView;
  prompts: PromptResolver;
  clock: Clock;
  store: AgentStore;
  signal?: AbortSignal;
  onError?: (info: HookErrorInfo) => void;
  // 今天的日历日；和快照的日子不同就当压缩后一样重取。
  day: string;
  historyLength: number;
  // 本回合入口读的那一份；不给 = 全开。
  switches?: LiveSwitches;
  // 显式重试只装配 system；前后缀已经属于原输入。
  savedAffixes?: { prefix?: string; suffix?: string };
}

type Provided = { ok: true; content?: string } | { ok: false };

export class Slots {
  private readonly slots = new Map<string, OwnedSlot>();
  private readonly layouts = new Map<string, Layout>();
  private readonly states = new Map<string, ConversationState>();
  private readonly ledgers = new Map<string, ContextLedgerEntry>();
  private sealed = false;
  private version = 0;

  // mount 时就要交给机制，所以先于登记存在；post 要等 seal。
  handle(owner: string): MountContext["slots"] {
    return {
      post: (conversation, id, content) => {
        if (!this.sealed) throw new Error("装配完成之前不能 post 槽");
        const owned = this.slots.get(id);
        if (!owned) throw new Error(`槽未登记：${id}`);
        if (owned.owner !== owner) throw new Error(`机制 ${owner} 不能 post 槽 ${id}，它归 ${owned.owner}`);
        if (owned.slot.refresh.mode !== "oneShot") throw new Error(`槽 ${id} 不是 oneShot，不能 post`);
        if (typeof conversation !== "string" || !conversation.trim()) throw new Error("conversation 不能为空");
        const state = this.state(conversation);
        if (content === undefined) { state.posts.delete(id); return; }
        if (typeof content !== "string") throw new Error(`槽 ${id} 的内容必须是字符串`);
        state.posts.set(id, { content, version: ++this.version });
      },
    };
  }
  register(declared: OwnedSlot[]): void {
    for (const { slot, owner } of declared) {
      if (typeof slot.id !== "string" || !slot.id.startsWith(`${owner}.`) || slot.id.length === owner.length + 1) throw new Error(`机制 ${owner} 的槽 id 必须以 ${owner}. 开头：${slot.id}`);
      if (this.slots.has(slot.id)) throw new Error(`槽重复登记：${slot.id}`);
      const where = `机制 ${owner} 的槽 ${slot.id}`;
      const mode = slot.refresh?.mode;
      if (!MODES.has(mode)) throw new Error(`${where}：刷新方式不合法：${String(mode)}`);
      if (slot.refresh.mode === "reentry" && !positiveInteger(slot.refresh.gapMs)) throw new Error(`${where}：gapMs 必须是正整数`);
      if (mode === "oneShot" && slot.provide !== undefined) throw new Error(`${where}：oneShot 的内容来自 post，不能写 provide`);
      if (mode !== "oneShot" && typeof slot.provide !== "function") throw new Error(`${where}：必须写 provide`);
      if (slot.switchLevel !== undefined && !isSwitchLevel(slot.switchLevel)) throw new Error(`${where}：switchLevel 必须是 green / yellow / red`);
      this.slots.set(slot.id, { slot, owner });
    }
  }

  // 核自己的槽（recap）不带机制前缀，是保留名。
  registerKernel(slot: SlotDeclaration): void {
    if (this.slots.has(slot.id)) throw new Error(`槽重复登记：${slot.id}`);
    this.slots.set(slot.id, { slot, owner: "kernel" });
  }

  // required：每类回合的 system 里都必须有的槽（装了压缩时的 recap）。
  planLayouts(kinds: Record<string, TurnKindDeclaration>, required?: string, prompts?: PromptResolver & { placeholders(key: string): string[] | undefined }): void {
    const resolving = new Set<string>();
    const resolve = (kind: string): Layout => {
      const done = this.layouts.get(kind);
      if (done) return done;
      if (resolving.has(kind)) throw new Error(`布局的 extends 成环：${[...resolving, kind].join(" → ")}`);
      resolving.add(kind);
      const declared = kinds[kind].layout;
      let base = EMPTY;
      if (declared?.extends !== undefined) {
        if (!Object.hasOwn(kinds, declared.extends)) throw new Error(`回合种类 ${kind} 的布局 extends 的种类未登记：${declared.extends}`);
        base = resolve(declared.extends);
      }
      const layout: Layout = {
        system: declared?.system ?? base.system,
        prefix: declared?.prefix ?? base.prefix,
        suffix: declared?.suffix ?? base.suffix,
      };
      this.check(kind, layout, required, prompts);
      const copied: Layout = { system: layout.system.map(copyLayoutItem), prefix: layout.prefix.map(copyLayoutItem), suffix: layout.suffix.map(copyLayoutItem) };
      resolving.delete(kind);
      this.layouts.set(kind, copied);
      return copied;
    };
    for (const kind of Object.keys(kinds)) resolve(kind);
  }

  private check(kind: string, layout: Layout, required?: string, prompts?: PromptResolver & { placeholders(key: string): string[] | undefined }): void {
    const where = `回合种类 ${kind} 的布局`;
    // 历史被截了、摘要却不在请求里，就是无声蒸发。
    const placed = new Map<string, Area[]>();
    const groups = new Set<string>();
    for (const area of AREAS) {
      const entries: unknown = layout[area];
      if (!Array.isArray(entries)) throw new Error(`${where}：${area} 必须是数组`);
      const inArea = new Set<string>();
      for (const entry of entries) {
        if (isBreak(entry)) {
          if ("group" in entry || "slots" in entry) throw new Error(`${where}：组不能混合缓存切点`);
          if (area !== "system") throw new Error(`${where}：缓存切点只能放在 system`);
          continue;
        }
        let ids: string[];
        if (typeof entry === "string") ids = [entry];
        else {
          if (!entry || typeof entry !== "object" || Array.isArray(entry) || !("group" in entry) || typeof entry.group !== "string" || !entry.group.trim()) throw new Error(`${where}：${area} 里只能是槽 id或合法布局组`);
          if ("cacheBreak" in entry) throw new Error(`${where}：组不能混合缓存切点`);
          if (groups.has(entry.group)) throw new Error(`${where}：组重名：${entry.group}`);
          groups.add(entry.group);
          if (!("slots" in entry) || !Array.isArray(entry.slots) || !entry.slots.length || entry.slots.some((id: unknown) => typeof id !== "string")) throw new Error(`${where}：组slots必须是非空槽id数组，不允许嵌套或缓存切点`);
          for (const field of ["open", "close", "separator", "leadKey"] as const) {
            if (field in entry && typeof entry[field] !== "string") throw new Error(`${where}：组${field}必须是字符串`);
          }
          if ("leadKey" in entry) {
            const key = entry.leadKey as string;
            if (!prompts?.has(key)) throw new Error(`${where}：组导语未登记：${key}`);
            if (prompts.placeholders(key)?.length) throw new Error(`${where}：组导语不能含占位符：${key}`);
            prompts.get(key);
          }
          ids = entry.slots;
        }
        for (const id of ids) {
          const owned = this.slots.get(id);
          if (!owned) throw new Error(`${where}：槽未登记：${id}`);
          if (inArea.has(id)) throw new Error(`${where}：${area} 里重复：${id}`);
          inArea.add(id);
          const mode = owned.slot.refresh.mode;
          if (!ALLOWED[area].includes(mode)) {
            const allowed = AREAS.filter(candidate => ALLOWED[candidate].includes(mode));
            throw new Error(`${where}：${mode} 的槽 ${id} 不能放在 ${area}，可用区域为 ${allowed.join("、")}`);
          }
          placed.set(id, [...(placed.get(id) ?? []), area]);
        }
      }
    }
    for (const [id, areas] of placed) {
      const mode = this.slots.get(id)?.slot.refresh.mode;
      const both = areas.includes("system") && areas.includes("prefix");
      if (mode === "baselineDelta" && !both) throw new Error(`${where}：baselineDelta 的槽 ${id} 必须同时放在 system 和 prefix`);
      if (mode !== "baselineDelta" && areas.length > 1) throw new Error(`${where}：槽 ${id} 只能出现在一个区域`);
    }
    if (required !== undefined && !placed.get(required)?.includes("system")) throw new Error(`${where}：装了压缩，system 里必须放 ${required}`);
  }

  seal(): void { this.sealed = true; }

  // describe 用：登记顺序，核的 recap 在最前。
  slotList(): { slot: SlotDeclaration; owner: string }[] {
    return [...this.slots.values()];
  }

  // describe 用：展开 extends 之后的布局；planLayouts 之后才有。
  layoutOf(kind: string): Layout | undefined {
    return this.layouts.get(kind);
  }

  // 机制登记的槽，按登记顺序；核的 recap 没有开关。
  switchable(): SwitchableSlot[] {
    return [...this.slots.values()].filter(({ owner }) => owner !== "kernel")
      .map(({ slot, owner }) => ({ id: slot.id, owner, ...(slot.switchLevel !== undefined ? { switchLevel: slot.switchLevel } : {}) }));
  }

  // 压缩之后：快照与基线下次装配重取，基线的「上次看到的版本」跟着重设。
  invalidate(conversation: string): void {
    this.states.get(conversation)?.frozen.clear();
  }

  invalidateSlots(ids: readonly string[]): void {
    for (const state of this.states.values()) {
      for (const id of ids) {
        state.frozen.delete(id);
        state.seen.delete(id);
      }
    }
  }

  // fork：拷快照、基线与「上次看到的版本」；seen 是回合中途分时本轮还没推进的增量。
  // 一次性内容是给父会话下一轮的，账本是父会话的，都不拷。父会话在本实例里没有状态就什么都不拷，分支自己重取。
  fork(from: string, to: string, seen?: ReadonlyMap<string, string | undefined>): void {
    const source = this.states.get(from);
    if (!source) return;
    const target = this.state(to);
    for (const [id, value] of source.frozen) target.frozen.set(id, value);
    for (const [id, value] of source.seen) target.seen.set(id, value);
    if (source.day !== undefined) target.day = source.day;
    if (seen) for (const [id, value] of seen) target.seen.set(id, value);
  }

  forget(conversation: string): void {
    this.states.delete(conversation);
    this.ledgers.delete(conversation);
  }

  ledger(conversation: string): ContextLedgerEntry | undefined {
    return this.ledgers.get(conversation);
  }

  private state(conversation: string): ConversationState {
    let state = this.states.get(conversation);
    if (!state) {
      state = { frozen: new Map(), seen: new Map(), posts: new Map() };
      this.states.set(conversation, state);
    }
    return state;
  }

  private async provide(id: string, input: AssembleInput, gapMs?: number): Promise<Provided> {
    const { slot } = this.slots.get(id) as OwnedSlot;
    input.signal?.throwIfAborted();
    let raw: unknown;
    try {
      raw = await slot.provide?.({
        conversation: input.conversation, turnKind: input.turnKind, event: input.view, prompts: input.prompts, clock: input.clock,
        ...(gapMs !== undefined ? { gapMs } : {}), ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      // 中止不是槽的错：交给回合，按取消处理。
      input.signal?.throwIfAborted();
      report(input.onError, { hook: id, at: "slot", error });
      return { ok: false };
    }
    input.signal?.throwIfAborted();
    if (raw !== undefined && typeof raw !== "string") {
      report(input.onError, { hook: id, at: "slot", error: new Error(`槽 ${id} 交回的不是字符串`) });
      return { ok: false };
    }
    return { ok: true, ...(raw !== undefined && raw.trim() ? { content: raw } : {}) };
  }

  async assemble(input: AssembleInput): Promise<Assembled> {
    const layout = this.layouts.get(input.turnKind) ?? EMPTY;
    const state = this.state(input.conversation);
    // 第 8 天的事进窗之后，冻结快照里还没有它（Hearth 日历设计 §5）：跨天首次装配重取。
    if (state.day !== input.day) { state.frozen.clear(); state.day = input.day; }
    const pending: SlotPending = { conversation: input.conversation, seen: new Map(), cleared: [] };
    // 多个区域共享同一次成功读取，避免基线与增量看到不同版本；失败仍让后续区域重试。
    const successfulResults = new Map<string, Extract<Provided, { ok: true }>>();
    const provideForAssembly = async (id: string, gapMs?: number): Promise<Provided> => {
      input.signal?.throwIfAborted();
      const cached = successfulResults.get(id);
      if (cached) return cached;
      const result = await this.provide(id, input, gapMs);
      if (result.ok) successfulResults.set(id, result);
      return result;
    };
    const rows: ContextLedgerRow[] = [];
    let group: string | undefined;
    const row = (slot: string, area: Area, result: ContextLedgerRow["result"], content?: string) => {
      const mode = (this.slots.get(slot) as OwnedSlot).slot.refresh.mode;
      rows.push({ slot, area, refresh: mode, result, ...(group !== undefined ? { group } : {}), ...(content !== undefined ? { chars: content.length } : {}) });
      return result === "included" ? content : undefined;
    };
    // 关着的槽不调 provide、不动内存状态：快照、基线、一次性内容都留到打开以后。
    const off = (slot: string) => {
      const { owner } = this.slots.get(slot) as OwnedSlot;
      return input.switches !== undefined && !(input.switches.mechanism(owner) && input.switches.slot(slot));
    };
    const fromProvided = (slot: string, area: Area, got: Provided) =>
      !got.ok ? row(slot, area, "error") : got.content === undefined ? row(slot, area, "empty") : row(slot, area, "included", got.content);

    const systemLeaf = async (entry: string) => {
      if (off(entry)) return row(entry, "system", "disabled");
      const mode = (this.slots.get(entry) as OwnedSlot).slot.refresh.mode;
      let content: string | undefined;
      if (mode === "snapshot" || mode === "baselineDelta") {
        if (state.frozen.has(entry)) {
          const frozen = state.frozen.get(entry);
          content = frozen === undefined ? row(entry, "system", "empty") : row(entry, "system", "included", frozen);
        } else {
          const got = await provideForAssembly(entry);
          content = fromProvided(entry, "system", got);
          // 出错不冻结；基线初始化去重，避免同一份内容再次进入 prefix。
          if (got.ok) {
            state.frozen.set(entry, got.content);
            if (mode === "baselineDelta") state.seen.set(entry, got.content);
          }
        }
      } else if (mode === "oneShot") {
        const post = state.posts.get(entry);
        if (post) { pending.cleared.push({ slot: entry, version: post.version }); content = row(entry, "system", "included", post.content); }
        else row(entry, "system", "notDue");
      } else content = fromProvided(entry, "system", await provideForAssembly(entry));
      return content;
    };

    const affixLeaf = async (area: "prefix" | "suffix", id: string) => {
      if (off(id)) return row(id, area, "disabled");
      const refresh = (this.slots.get(id) as OwnedSlot).slot.refresh;
      let content: string | undefined;
      if (refresh.mode === "baselineDelta") {
        const got = await provideForAssembly(id);
        if (!got.ok) return row(id, area, "error");
        if (got.content === state.seen.get(id)) return row(id, area, "unchanged");
        // 变成空不追加「已清空」：基线里的旧内容留到下次重建。
        pending.seen.set(id, got.content);
        content = got.content === undefined ? row(id, area, "empty") : row(id, area, "included", got.content);
      } else if (refresh.mode === "reentry") {
        const [last] = input.store.listMessages(input.conversation, { limit: 1 });
        const gapMs = last ? input.clock.now() - last.createdAt : undefined;
        if (gapMs === undefined || gapMs < refresh.gapMs) return row(id, area, "notDue");
        content = fromProvided(id, area, await provideForAssembly(id, gapMs));
      } else content = fromProvided(id, area, await provideForAssembly(id));
      return content;
    };
    const sources: ContextSource[] | undefined = input.captureSources ? [] : undefined;
    const offsets = { system: 0, prefix: 0, suffix: 0 };
    const render = async (area: Area, entry: LayoutItem, leaf: (id: string) => Promise<string | undefined>) => {
      input.signal?.throwIfAborted();
      const start = offsets[area];
      if (typeof entry === "string") {
        const text = await leaf(entry);
        if (sources && text !== undefined) {
          sources.push({ id: entry, area, start, end: start + text.length });
          offsets[area] += text.length + 2;
        }
        return text;
      }
      const contents: string[] = [];
      const ids: string[] = [];
      group = entry.group;
      try {
        for (const id of entry.slots) {
          input.signal?.throwIfAborted();
          const content = await leaf(id);
          if (content?.trim()) {
            contents.push(content);
            if (sources) ids.push(id);
          }
        }
      } finally { group = undefined; }
      if (!contents.length) return undefined;
      const lead = entry.leadKey === undefined ? "" : input.prompts.get(entry.leadKey);
      const separator = entry.separator ?? "\n\n";
      const text = (entry.open ?? "") + [...(lead !== "" ? [lead] : []), ...contents].join(separator)
        + (entry.close ?? "");
      if (!sources) return text;
      let offset = start + (entry.open?.length ?? 0) + (lead ? lead.length + separator.length : 0);
      let previous = start;
      contents.forEach((value, index) => {
        if (offset > previous) sources?.push({ id: entry.group, area, start: previous, end: offset });
        sources?.push({ id: ids[index], group: entry.group, area, start: offset, end: offset + value.length });
        previous = offset + value.length;
        offset = previous + separator.length;
      });
      if (start + text.length > previous) {
        sources?.push({ id: entry.group, area, start: previous, end: start + text.length });
      }
      offsets[area] += text.length + 2;
      return text;
    };
    // 组是完整渲染段；切点不进入组，也不改变叶槽的待提交记录。
    const parts: string[] = [];
    const breaks: number[] = [];
    for (const entry of layout.system) {
      if (isBreak(entry)) { breaks.push(parts.length); continue; }
      const content = await render("system", entry, systemLeaf);
      if (content !== undefined) parts.push(content);
    }
    const collect = async (area: "prefix" | "suffix", entries: LayoutItem[]) => {
      const out: string[] = [];
      for (const entry of entries) {
        const content = await render(area, entry, id => affixLeaf(area, id));
        if (content !== undefined) out.push(content);
      }
      return out.length ? out.join("\n\n") : undefined;
    };
    const prefix = input.savedAffixes ? input.savedAffixes.prefix : await collect("prefix", layout.prefix);
    const suffix = input.savedAffixes ? input.savedAffixes.suffix : await collect("suffix", layout.suffix);

    if (sources && input.savedAffixes) {
      if (prefix) sources.push({ area: "prefix", id: "已保存前缀", start: 0, end: prefix.length });
      if (suffix) sources.push({ area: "suffix", id: "已保存后缀", start: 0, end: suffix.length });
    }
    const system = parts.length ? parts.join("\n\n") : undefined;
    // 切点指向下一段的开头；前面或后面没有内容的不交。
    const cacheBreaks = [...new Set(breaks.filter(count => count > 0 && count < parts.length))]
      .map(count => parts.slice(0, count).reduce((sum, part) => sum + part.length + 2, 0));
    this.ledgers.set(input.conversation, {
      at: input.clock.now(), event: input.view.id, turnKind: input.turnKind, rows,
      systemChars: system?.length ?? 0, messages: input.historyLength + 1,
    });
    return { ...(sources ? { sources } : {}), ...(system !== undefined ? { system } : {}), cacheBreaks,
      ...(prefix !== undefined ? { prefix } : {}), ...(suffix !== undefined ? { suffix } : {}), pending };
  }

  // 本轮已经落进时间线之后调。
  commit(pending: SlotPending): void {
    const state = this.state(pending.conversation);
    this.commitSeen(pending);
    // 装配之后机制又 post 了新的，新的留着。
    for (const { slot, version } of pending.cleared) if (state.posts.get(slot)?.version === version) state.posts.delete(slot);
  }

  commitSeen(pending: SlotPending): void {
    const state = this.state(pending.conversation);
    for (const [id, value] of pending.seen) state.seen.set(id, value);
  }
}
