import type {
  AgentStore, Clock, MessageAuthor, MessageKindInfo, UnregisteredMessageKindInfo, UnregisteredMessageKindPolicy,
} from "./types.js";
import type { Warn } from "./warnings.js";

const address = (id: string) => ({ owner: "kernel", key: `message-kind:${id}` });

export interface Reading {
  author?: MessageAuthor;
  seen: boolean;
  model: MessageKindInfo["model"];
  template?: string;
}

function decode(text: string): Reading | undefined {
  let saved: Reading;
  try { saved = JSON.parse(text) as Reading; }
  catch { return undefined; }
  if (typeof saved?.seen !== "boolean" || !["user", "agent", "system"].includes(saved.author ?? "")
    || !["raw", "exclude", "wrap", "appendToUser"].includes(saved.model?.as)
    || (!saved.seen && saved.model.as !== "exclude")
    || (saved.model.as === "appendToUser" && saved.author !== "system")
    || (saved.model.as === "wrap" && (typeof saved.template !== "string" || typeof saved.model.promptKey !== "string"))) {
    return undefined;
  }
  return saved;
}

// Registration controls writes. These snapshots only affect reads after a mechanism is removed.
export class MessageReadings {
  private readonly missing = new Map<string, { info: UnregisteredMessageKindInfo; reading: Reading }>();

  constructor(
    private readonly store: AgentStore,
    private readonly policy: UnregisteredMessageKindPolicy = "keep",
    private readonly warn: Warn,
  ) {
    if (!["keep", "exclude", "error"].includes(policy)) throw new Error("unregisteredMessageKind must be keep, exclude or error");
  }

  save(kinds: MessageKindInfo[], clock: Clock, templates: ReadonlyMap<string, string>): void {
    this.store.sql.transaction(() => {
      for (const { id, author, seen, model } of kinds) {
        const reading: Reading = { author, seen, model };
        if (model.as === "wrap") reading.template = templates.get(model.promptKey);
        const value = JSON.stringify(reading);
        const key = address(id);
        if (this.store.readKv("agent", key) !== value) this.store.writeKv("agent", key, value, clock.now());
      }
    });
  }

  private discover(id: string) {
    const known = this.missing.get(id);
    if (known) return known;
    const text = this.store.readKv("agent", address(id));
    const saved = text === undefined ? undefined : decode(text);
    const reading: Reading = text === undefined
      ? { seen: true, model: { as: this.policy === "keep" ? "raw" : "exclude" } }
      : saved ?? { seen: false, model: { as: "exclude" } };
    const info: UnregisteredMessageKindInfo = {
      id, source: text === undefined ? "policy" : "saved", seen: reading.seen,
      reading: text === undefined ? this.policy : reading.model.as,
    };
    const record = { info, reading };
    this.missing.set(id, record);
    if (text !== undefined && !saved) {
      this.warn({ code: "CORRUPT_MESSAGE_KIND_READING", kind: id,
        message: `Invalid saved reading for unregistered message kind ${id}. Using exclude with seen: false.` });
      return record;
    }
    const detail = info.reading === "appendToUser" ? " (renderer unavailable, omitted from model projection)" : "";
    this.warn({ code: "UNREGISTERED_MESSAGE_KIND", kind: id,
      message: `Unregistered message kind ${id}: ${info.source} reading ${info.reading}${detail}` });
    return record;
  }

  read(id: string, purpose: "model" | "delete" = "model"): Reading {
    const { reading, info } = this.discover(id);
    if (purpose === "model" && info.reading === "error") throw new Error(`Unregistered message kind ${id} has no saved reading`);
    return reading;
  }

  inventory(registered: ReadonlyMap<string, unknown>): UnregisteredMessageKindInfo[] {
    const ids = new Set(this.store.listMessageKinds?.());
    if (!this.store.listMessageKinds) {
      for (const conversation of this.store.listConversations()) {
        let after = 0;
        for (;;) {
          const rows = this.store.listMessages(conversation.id, { after, limit: 32 });
          for (const row of rows) ids.add(row.kind);
          if (rows.length < 32) break;
          after = rows[rows.length - 1].id;
        }
      }
    }
    return [...ids].filter(id => !registered.has(id)).sort().map(id => ({ ...this.discover(id).info }));
  }
}
