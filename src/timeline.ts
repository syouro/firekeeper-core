import type { MessageReadings, Reading } from "./message-readings.js";
import type { Warn } from "./warnings.js";
import { affixContent, checkUserParts, compressText, textOf } from "./images.js";
import { TurnError } from "./failure.js";
import { report } from "./hooks.js";
import { elideToolMessages } from "./tool-offload.js";
import { omitTextSignature } from "./model-signatures.js";
import type { ImageLimits, ModelViewItem, OffloadConfig } from "./types.js";
import type { AppendToUserReading, HookErrorInfo, MessageKindInfo } from "./types.js";
import type { StoredToolOutcome } from "./types.js";
import type { AgentStore, AppendResult, Clock, Message, MessageAuthor, MessageKindDeclaration, MessageOrigin, MessageRow, ModelReading, PromptResolver, StoredRow, TimelineEntry, TimelineHandle, TimelineListOptions, TimelineReader } from "./types.js";

interface KindRecord {
  owner: string;
  author: MessageAuthor;
  seen: boolean;
  role: Message["role"];
  model: ModelReading;
  becomes: Set<string>;
}

const KERNEL_OWNER = "kernel";
const KERNEL_KINDS: Message["role"][] = ["user", "assistant", "tool"];
const AUTHORS = new Set(["user", "agent", "system"]);
const ROLES = new Set(["user", "assistant"]);
const ORIGINS = new Set(["user", "self", "system"]);
const LATEST_USER_PAGE = 32;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function entry(row: StoredRow): TimelineEntry {
  let payload: Message & { data?: unknown; prefix?: string; suffix?: string };
  try { payload = JSON.parse(row.payload) as Message & { data?: unknown; prefix?: string; suffix?: string }; }
  catch (error) { throw new Error(`Corrupt timeline row ${row.id}: ${message(error)}`); }
  const { data, prefix, suffix, ...rest } = payload;
  return {
    id: row.id,
    conversation: row.conversation,
    kind: row.kind,
    message: rest,
    ...(data !== undefined ? { data } : {}),
    ...(row.origin ? { origin: row.origin } : {}),
    ...(row.onceKey !== undefined ? { onceKey: row.onceKey } : {}),
    ...(typeof prefix === "string" ? { prefix } : {}),
    ...(typeof suffix === "string" ? { suffix } : {}),
    createdAt: row.createdAt,
  };
}

function checkList(options: TimelineListOptions): void {
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) throw new Error("limit must be a positive integer");
  if (options.before !== undefined && !Number.isInteger(options.before)) throw new Error("before must be an integer");
  if (options.after !== undefined && !Number.isSafeInteger(options.after)) throw new Error("after must be a safe integer");
}

function checkOrigin(origin: MessageOrigin | undefined): void {
  if (!origin || !ORIGINS.has(origin.by)) throw new Error("origin.by must be user, self or system");
  if (typeof origin.source !== "string" || !origin.source.trim()) throw new Error("origin.source must not be empty");
}

export interface CompressRow {
  entry: TimelineEntry;
  seen: boolean;
  excluded: boolean;
  speaker: MessageAuthor | "tool";
  // 给模型看的内容。
  content: string;
  anchorId?: number;
}

// 投影、写入检查、retry与压缩共用这一个判定，机制user也能成为后续附加行的边界。
function isUserAnchor(item: TimelineEntry, model: Reading["model"]): boolean {
  return item.message.role === "user" && model.as !== "exclude" && model.as !== "appendToUser";
}

interface ResolvedEntry {
  item: TimelineEntry;
  canonicalEvent?: string;
  anchorId?: number;
}

function adjacentGroups(entries: readonly ResolvedEntry[]): ResolvedEntry[][] {
  const groups: ResolvedEntry[][] = [];
  for (const item of entries) {
    const last = groups[groups.length - 1];
    if (last?.[0].item.kind === item.item.kind && last[0].anchorId === item.anchorId) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

// 整轮落库与回合中途 fork 共用：第一条是本轮用户输入（原文），前后缀只挂在它上面。
interface TurnRowOptions {
  prefix?: string;
  suffix?: string;
  toolOutcomes?: readonly (StoredToolOutcome | undefined)[];
}

export function turnRows(messages: Message[], origin: MessageOrigin, affixes: TurnRowOptions = {}): MessageRow[] {
  return messages.map((item, index) => {
    const extra = index === 0 && item.role === "user"
      ? { ...(affixes.prefix ? { prefix: affixes.prefix } : {}), ...(affixes.suffix ? { suffix: affixes.suffix } : {}) }
      : {};
    const toolOutcome = item.role === "tool" ? affixes.toolOutcomes?.[index] : undefined;
    return { kind: item.role,
      payload: JSON.stringify({ ...item, ...extra, ...(toolOutcome ? { data: { toolOutcome } } : {}) }), origin };
  });
}

// 时间线写口：核的回合与机制都经这里落行；装配完成（seal）之前只能读。
export class Timeline {
  private kinds = new Map<string, KindRecord>(KERNEL_KINDS.map(role => [role, { owner: KERNEL_OWNER, author: role === "user" ? "user" : "agent", seen: true, role, model: { as: "raw" }, becomes: new Set() }]));
  private prompts?: PromptResolver;
  private readonly warnedOrphans = new Set<number>();

  constructor(
    private readonly store: AgentStore,
    private readonly clock: Clock,
    private readonly imageLimits: () => ImageLimits,
    private readonly warn: Warn,
    private readonly readings: MessageReadings,
    private readonly onError?: (info: HookErrorInfo) => void,
  ) {}

  // 装配校验也在这里做：种类登记要等所有机制 mount 完、文案解析器建好才能校验。
  seal(declared: { kind: MessageKindDeclaration; owner: string }[], prompts: PromptResolver & { placeholders(key: string): string[] | undefined }): void {
    const kinds = new Map(this.kinds);
    for (const { kind, owner } of declared) {
      const where = `Mechanism ${owner} message kind ${kind.id}`;
      if (!kind.id.startsWith(`${owner}.`) || kind.id.length === owner.length + 1) throw new Error(`Mechanism ${owner} requires message kind ids prefixed with ${owner}. (received ${kind.id})`);
      if (kinds.has(kind.id)) throw new Error(`Duplicate message kind registration: ${kind.id}`);
      if (!AUTHORS.has(kind.author)) throw new Error(`${where}: author must be user, agent or system`);
      if (!ROLES.has(kind.role)) throw new Error(`${where}: role must be user or assistant`);
      const model = kind.model ?? (kind.seen === false ? { as: "exclude" } : { as: "raw" });
      if (kind.seen === false && model.as !== "exclude") throw new Error(`${where}: seen set to false requires the exclude reading`);
      if (model.as === "wrap") {
        const placeholders = prompts.placeholders(model.promptKey);
        if (!placeholders) throw new Error(`${where}: unregistered wrapper prompt: ${model.promptKey}`);
        if ([...new Set(placeholders)].join(",") !== "content") throw new Error(`${where}: wrapper prompt ${model.promptKey} must use exactly the content placeholder`);
      }
      if (model.as === "appendToUser") {
        if (kind.author !== "system" || kind.role !== "user" || kind.seen === false) {
          throw new Error(`${where}: appendToUser requires author system, role user and seen set to true`);
        }
        if (typeof model.render !== "function") throw new Error(`${where}: appendToUser.render must be a function`);
      }
      kinds.set(kind.id, { owner, author: kind.author, seen: kind.seen !== false, role: kind.role, model, becomes: new Set(kind.becomes ?? []) });
    }
    for (const [id, record] of kinds) {
      for (const target of record.becomes) {
        const where = `Mechanism ${record.owner} message kind ${id}`;
        if (target === id) throw new Error(`${where}: becomes cannot target the same kind`);
        const to = kinds.get(target);
        if (!to) throw new Error(`${where}: unregistered becomes target: ${target}`);
        if (to.role !== record.role) throw new Error(`${where}: becomes target ${target} has a different role`);
      }
    }
    this.kinds = kinds;
    this.prompts = prompts;
  }

  reader(): TimelineReader {
    return {
      get: (conversation, messageId) => this.get(conversation, messageId),
      list: (conversation, options) => this.list(conversation, options),
      byOnceKey: onceKey => this.byOnceKey(onceKey),
    };
  }

  handle(owner: string): TimelineHandle {
    return {
      get: (conversation, messageId) => this.get(conversation, messageId),
      list: (conversation, options) => this.list(conversation, options),
      byOnceKey: onceKey => this.byOnceKey(onceKey),
      append: (conversation, write) => {
        this.ensureSealed();
        const record = this.kinds.get(write.kind);
        if (!record) throw new Error(`Unregistered message kind: ${write.kind}`);
        if (record.owner !== owner) throw new Error(`Mechanism ${owner} cannot write message kind ${write.kind} owned by ${record.owner}`);
        if (!this.store.hasConversation(conversation)) throw new Error(`Conversation not found: ${conversation}`);
        if (typeof write.content !== "string") {
          // 未见user先保存原图，释放只转kind；exclude仍不投影，文本外壳读法不能承载图片。
          if (record.role !== "user" || !["raw", "exclude"].includes(record.model.as)) {
            throw new Error(`Message kind ${write.kind} accepts only string content`);
          }
          checkUserParts(write.content, "content", undefined, this.imageLimits());
        }
        checkOrigin(write.origin);
        if (write.reasoningContent !== undefined
          && (record.role !== "assistant" || typeof write.reasoningContent !== "string")) {
          throw new Error("reasoningContent must be a string on an assistant message");
        }
        if (write.onceKey !== undefined && (typeof write.onceKey !== "string" || !write.onceKey.trim())) throw new Error("onceKey must not be empty");
        if (write.data !== undefined) {
          let encoded: string | undefined;
          try { encoded = JSON.stringify(write.data); }
          catch (error) { throw new Error(`Cannot encode data for message kind ${write.kind} as JSON: ${message(error)}`); }
          if (typeof encoded !== "string") throw new Error(`Cannot encode data for message kind ${write.kind} as JSON`);
        }
        const payload = JSON.stringify({
          role: record.role, content: write.content,
          ...(write.data !== undefined ? { data: write.data } : {}),
          ...(write.reasoningContent !== undefined ? { reasoningContent: write.reasoningContent } : {}),
        });
        const { by, source, event } = write.origin;
        return this.store.sql.transaction((): AppendResult => {
          if (write.onceKey !== undefined) {
            const existing = this.store.messageByOnceKey(write.onceKey);
            if (existing) return { duplicate: existing.id };
          }
          const [id] = this.store.insertMessages(conversation, [{
            kind: write.kind,
            payload,
            origin: { by, source, ...(event !== undefined ? { event } : {}) },
            ...(write.onceKey !== undefined ? { onceKey: write.onceKey } : {}),
          }], this.clock.now());
          return { id };
        });
      },
      transition: (conversation, ids, to) => {
        this.ensureSealed();
        const unique = [...new Set(ids)];
        if (!unique.length) return;
        if (!this.kinds.has(to)) throw new Error(`Unregistered message kind: ${to}`);
        this.store.sql.transaction(() => {
          const rows = this.store.messagesByIds(conversation, unique);
          const found = new Set(rows.map(row => row.id));
          const missing = unique.filter(id => !found.has(id));
          if (missing.length) throw new Error(`Conversation ${conversation} does not contain these messages: ${missing.join(", ")}`);
          for (const row of rows) {
            const record = this.kinds.get(row.kind);
            if (!record || record.owner !== owner) throw new Error(`Mechanism ${owner} cannot transition row ${row.id} because it does not own kind ${row.kind}`);
            if (!record.becomes.has(to)) throw new Error(`Message kind ${row.kind} cannot transition to ${to}`);
          }
          this.store.updateKind(conversation, unique, to);
        });
      },
    };
  }

  unregisteredKinds() {
    return this.readings.inventory(this.kinds);
  }

  private reading(kind: string, purpose?: "model" | "delete"): Reading {
    return this.kinds.get(kind) ?? this.readings.read(kind, purpose);
  }

  private wrap(reading: Reading, content: string): string {
    if (reading.model.as !== "wrap") return content;
    if (reading.template !== undefined) return reading.template.replaceAll("{{content}}", () => content);
    return this.sealedPrompts().get(reading.model.promptKey, { content });
  }

  // from：压缩切点，只载入 id ≥ from 的行。
  history(conversation: string, from?: number, before?: number, offload?: Required<OffloadConfig>): Message[] {
    return this.historyItems(conversation, from, before, offload).map(item => item.message);
  }

  historyItems(
    conversation: string, from?: number, before?: number, offload?: Required<OffloadConfig>,
    onReading?: (index: number, id: string, text: string) => void, messageIds?: (number | undefined)[],
  ): ModelViewItem[] {
    const rows = this.modelRows(conversation, from, before);
    const entries = rows.map(entry);
    if (!offload) return this.projectItems(entries, onReading, messageIds);
    // dispatch的新user位于整个历史之后；先卸载原正文，避免前后缀/引用改变计量和边界。
    const messages = elideToolMessages(
      entries.map(item => item.message), this.sealedPrompts(), offload, entries.length,
    );
    const projected = entries.map((item, index) => ({ ...item, message: messages[index] }));
    return this.projectItems(projected, onReading, messageIds);
  }

  visibleEntries(conversation: string, from?: number): TimelineEntry[] {
    return this.resolveAnchors(this.modelRows(conversation, from).map(entry)).map(row => row.item);
  }

  userAnchor(item: TimelineEntry): boolean {
    return isUserAnchor(item, this.reading(item.kind).model);
  }

  // Only accepted-input context claims an event. Mechanism events can identify independent jobs.
  resolveAnchors(entries: readonly TimelineEntry[], purpose?: "model" | "delete"): ResolvedEntry[] {
    const resolved: ResolvedEntry[] = [];
    let anchor: TimelineEntry | undefined;
    for (const item of entries) {
      const { model } = this.reading(item.kind, purpose);
      if (model.as !== "appendToUser") {
        if (isUserAnchor(item, model)) anchor = item;
        resolved.push({ item });
        continue;
      }
      const event = item.origin?.by === "user" ? item.origin.event : undefined;
      const original = anchor?.origin?.event;
      const mismatch = event !== undefined && original !== undefined && event !== original;
      if (anchor && mismatch) {
        const accepted = this.store.acceptedInput(anchor.conversation, original);
        if (accepted?.messageId === anchor.id && accepted.lastEventId === event) {
          resolved.push({ item, anchorId: anchor.id, canonicalEvent: original });
          continue;
        }
      }
      if (!anchor || mismatch) {
        if (this.warnedOrphans.has(item.id)) continue;
        this.warnedOrphans.add(item.id);
        const reason = anchor ? "the preceding user event does not match" : "no preceding user input";
        this.warn({ code: "ORPHAN_APPEND_TO_USER", kind: item.kind, messageId: item.id,
          conversation: item.conversation, message: `Skipping ${item.kind} row ${item.id}: ${reason}` });
        continue;
      }
      resolved.push({ item, anchorId: anchor.id });
    }
    return resolved;
  }

  // Resolve against the original window before a selective fork can remove an anchor.
  forkRows(conversation: string, upto?: number, selection?: { ids: ReadonlySet<number>; through: number }) {
    const rows = selection ? this.store.listMessages(conversation, { before: selection.through + 1 })
      : this.modelRows(conversation, upto);
    const byId = new Map(rows.map(row => [row.id, row]));
    const copies: StoredRow[] = [];
    let hasUncopiedSummarized = false;
    for (const { item, anchorId, canonicalEvent } of this.resolveAnchors(rows.map(entry))) {
      if (selection && (!selection.ids.has(item.id) || (anchorId !== undefined && !selection.ids.has(anchorId)))) {
        // Match the compression slice, including attached rows even if their renderer is unloaded.
        if (upto !== undefined && item.id < upto && this.reading(item.kind).model.as !== "exclude") {
          hasUncopiedSummarized = true;
        }
        continue;
      }
      // Forks have no accepted-input records. Preserve the verified link on the child copy.
      const row = byId.get(item.id)!;
      copies.push(canonicalEvent !== undefined && row.origin
        ? { ...row, origin: { ...row.origin, event: canonicalEvent } }
        : row);
    }
    return { rows: copies, hasUncopiedSummarized };
  }

  // 从末尾分页往回找：长会话的行里可能存着原图，不能为找最近一条把整个会话读出来。
  latestUser(conversation: string): TimelineEntry | undefined {
    let before: number | undefined;
    for (;;) {
      const page = this.store.listMessages(conversation, {
        limit: LATEST_USER_PAGE, ...(before !== undefined ? { before } : {}),
      });
      for (let index = page.length - 1; index >= 0; index--) {
        const item = entry(page[index]);
        if (this.userAnchor(item)) return item;
      }
      if (page.length < LATEST_USER_PAGE) return undefined;
      before = page[0].id;
    }
  }

  // 某一行之后的全部行；重试只需核对输入之后的尾部。
  entriesAfter(conversation: string, id: number): TimelineEntry[] {
    return this.store.listMessages(conversation, { from: id + 1 }).map(entry);
  }

  appendReading(kind: string): { owner: string; model: AppendToUserReading } | undefined {
    const record = this.kinds.get(kind);
    return record?.model.as === "appendToUser" ? { owner: record.owner, model: record.model } : undefined;
  }

  validateAppended(entries: readonly TimelineEntry[]): void {
    for (const group of adjacentGroups(entries.map(item => ({ item })))) this.renderAppended(group.map(row => row.item));
  }

  private renderAppended(group: readonly TimelineEntry[]): string {
    const kind = group[0].kind;
    const reading = this.appendReading(kind);
    if (!reading) throw new Error(`Message kind ${kind} does not use appendToUser`);
    try {
      const rendered: unknown = reading.model.render(structuredClone(group), this.sealedPrompts());
      if (typeof rendered !== "string") throw new Error("render must return a string synchronously");
      return rendered;
    } catch (error) {
      throw new TurnError("mechanism", `Mechanism ${reading.owner} failed to render message kind ${kind}: ${message(error)}`,
        { id: kind, mechanism: reading.owner });
    }
  }

  projectEntries(entries: readonly TimelineEntry[]): Message[] {
    return this.projectItems(entries).map(item => item.message);
  }

  projectItems(entries: readonly TimelineEntry[], onReading?: (index: number, id: string, text: string) => void,
    messageIds?: (number | undefined)[]) {
    // 来源与对应的拼接同时产生，避免重跑召回渲染。
    const messages: ModelViewItem[] = [];
    const positions = new Map<number, number>();
    for (const rows of adjacentGroups(this.resolveAnchors(entries))) {
      const group = rows.map(row => row.item);
      const { anchorId } = rows[0];
      if (anchorId !== undefined) {
        if (!this.appendReading(group[0].kind)) continue; // The unloaded renderer cannot safely be reconstructed.
        const anchor = positions.get(anchorId)!;
        let suffix: string;
        try { suffix = this.renderAppended(group); }
        catch (error) {
          report(this.onError, { at: "inputContext", hook: group[0].kind, error });
          throw error;
        }
        onReading?.(anchor, group[0].kind, suffix);
        const original = messages[anchor].message;
        const content = typeof original.content === "string" ? original.content + suffix
          : [...original.content, { type: "text" as const, text: suffix }];
        messages[anchor] = { ...messages[anchor], message: { ...original, content } };
        continue;
      }
      for (const item of group) {
        const reading = this.reading(item.kind);
        const model = reading.model;
        if (model.as === "exclude") continue;
        const stored = { ...item.message, content: affixContent(item.message.content, item.prefix, item.suffix) };
        if (model.as === "wrap") {
          stored.content = this.wrap(reading, textOf(stored.content));
        }
        if (stored.content !== item.message.content) omitTextSignature(stored);
        positions.set(item.id, messages.length);
        messageIds?.push(item.id);
        messages.push({ kind: item.kind, message: stored, ...(item.origin?.speaker ? { speaker: item.origin.speaker } : {}) });
      }
    }
    return messages;
  }

  private modelRows(conversation: string, from?: number, before?: number): StoredRow[] {
    const excludeKinds = [...this.kinds].filter(([, record]) => record.model.as === "exclude").map(([id]) => id);
    return this.store.listMessages(conversation, { excludeKinds, from, before })
      .filter(row => this.reading(row.kind).model.as !== "exclude");
  }

  // Include excluded rows here because unseen rows still block compression.
  compressRows(conversation: string, from?: number, offload?: Required<OffloadConfig>): CompressRow[] {
    const entries = this.store.listMessages(conversation, { from }).map(entry);
    return this.resolveAnchors(entries).map(({ item, anchorId }) => {
      const record = this.reading(item.kind);
      const role = item.message.role;
      const speaker: CompressRow["speaker"] = role === "tool" ? "tool" : record.author ?? (role === "user" ? "user" : "agent");
      const model = record.model;
      const prompts = this.sealedPrompts();
      // 切点只看行元数据；待折叠段全是往轮，material投影不影响slice与entry的证据原文。
      const projected = offload ? elideToolMessages([item.message], prompts, offload, 1)[0] : item.message;
      const content = model.as === "wrap"
        ? this.wrap(record, textOf(projected.content))
        : compressText(projected.content, prompts);
      return { entry: item, seen: record.seen, excluded: model.as === "exclude", speaker, content, anchorId };
    });
  }

  // guard 判「用户回来了」用：author 为 user 的种类，含机制登记的（如堆积）。
  userKinds(): string[] {
    return [...this.kinds].filter(([, record]) => record.author === "user").map(([id]) => id);
  }

  // describe 用：核的三种在前，然后按登记顺序。
  kindList(): MessageKindInfo[] {
    return [...this.kinds].map(([id, record]) => ({
      id, owner: record.owner, author: record.author, role: record.role, seen: record.seen,
      model: record.model.as === "appendToUser" ? { as: "appendToUser" } : { ...record.model },
      becomes: [...record.becomes],
    }));
  }

  // 回合里校验机制交回的种类（堆积、留痕）用。
  kindInfo(kind: string): { owner: string; role: Message["role"]; acceptsParts: boolean } | undefined {
    const record = this.kinds.get(kind);
    return record ? {
      owner: record.owner, role: record.role,
      acceptsParts: record.role === "user" && ["raw", "exclude"].includes(record.model.as),
    } : undefined;
  }

  // 第一条是本轮用户输入（原文），前后缀只挂在它上面。
  appendTurn(conversation: string, messages: Message[], origin: MessageOrigin, affixes: TurnRowOptions = {}): void {
    this.store.insertMessages(conversation, turnRows(messages, origin, affixes), this.clock.now());
  }

  accept(conversation: string, input: Message, origin: MessageOrigin, affixes: { prefix?: string; suffix?: string }, at: number): number {
    return this.store.insertMessages(conversation, turnRows([input], origin, affixes), at)[0];
  }

  inputPayload(input: Message, affixes: { prefix?: string; suffix?: string }): string {
    return JSON.stringify({ ...input, ...(affixes.prefix ? { prefix: affixes.prefix } : {}), ...(affixes.suffix ? { suffix: affixes.suffix } : {}) });
  }

  inputAffixes(conversation: string, id: number): { prefix?: string; suffix?: string } {
    const [row] = this.store.messagesByIds(conversation, [id]);
    if (!row) throw new Error("Accepted input row not found");
    const { prefix, suffix } = entry(row);
    return { prefix, suffix };
  }

  private byOnceKey(onceKey: string): TimelineEntry | undefined {
    if (typeof onceKey !== "string" || !onceKey.trim()) throw new Error("onceKey must not be empty");
    const row = this.store.messageByOnceKey(onceKey);
    return row && entry(row);
  }

  private list(conversation: string, options: TimelineListOptions = {}): TimelineEntry[] {
    checkList(options);
    return this.store.listMessages(conversation, options).map(entry);
  }

  private get(conversation: string, messageId: number): TimelineEntry | undefined {
    if (typeof conversation !== "string" || !conversation.trim()) throw new Error("conversation must not be empty");
    if (!Number.isSafeInteger(messageId) || messageId < 1) throw new Error("messageId must be a positive safe integer");
    const [row] = this.store.messagesByIds(conversation, [messageId]);
    return row && entry(row);
  }

  private ensureSealed(): void {
    if (!this.prompts) throw new Error("Cannot write to the timeline before assembly completes");
  }

  private sealedPrompts(): PromptResolver {
    this.ensureSealed();
    return this.prompts as PromptResolver;
  }
}
