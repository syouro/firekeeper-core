// Register first in gateOrder: ["journal.recover", "journal.call", ...].
// Only return short, non-sensitive, model-safe text from summarize.
import { randomUUID } from "node:crypto";
import { defineMechanism } from "firekeeper-core";

export function crashJournal(turnKinds, summarize = () => "") {
  return defineMechanism({
    id: "journal",
    storage: { keys: { pending: { category: "state", scope: "session" } } },
    mount({ storage: { kv, sql }, timeline }) {
      const turns = new WeakMap();
      function recover(conversation) {
        const saved = kv.get("pending", conversation);
        if (saved === undefined) return;
        // A final reply might have committed just before afterTurn. Require fresh event IDs.
        const committed = saved.finalKind && timeline.list(conversation, { after: saved.after }).some(row =>
          row.origin?.event === saved.eventId && row.kind === saved.finalKind && !row.message.toolCalls?.length);
        if (!committed) {
          timeline.append(conversation, {
            kind: "journal.notice", origin: { by: "system", source: "journal", event: saved.eventId },
            onceKey: "journal:" + saved.id,
            content: [
              "Tool receipts from an unfinished journal. Verify effects before repeating work.",
              ...saved.calls.map(({ name, receipt }, i) => `${i + 1}. ${name}: ${receipt ?? "OUTCOME UNKNOWN"}`),
            ].join("\n"),
          });
        }
        kv.delete("pending", conversation);
      }
      return {
        messageKinds: [{ id: "journal.notice", author: "system", role: "assistant" }],
        hooks: [
          // Recovery errors fail the turn. The next dispatch tries again.
          { id: "journal.recover", at: "beforeTurn", kind: "gate", turnKinds, run({ event }) {
            sql.transaction(() => recover(event.conversation));
            turns.set(event, { id: randomUUID(), eventId: event.id, calls: [],
              finalKind: event.reply.to === "caller" ? undefined : event.reply.kind ?? "assistant" });
            return { pass: true };
          } },
          { id: "journal.call", at: "aroundTool", kind: "gate", turnKinds, async run({ event, call, next }) {
            const turn = turns.get(event);
            const pending = kv.get("pending", event.conversation);
            if (pending !== undefined && pending.id !== turn?.id) throw new Error("Unreconciled tool journal");
            if (!turn) return next(); // Direct host tools have no dispatch lifecycle.
            if (!turn.calls.length) turn.after = timeline.list(event.conversation, { limit: 1 })[0]?.id ?? 0;
            const item = { name: call.name };
            turn.calls.push(item); // Call IDs can repeat in later batches.
            kv.set("pending", turn, event.conversation);
            const result = await next();
            const detail = summarize(call, result);
            item.receipt = [result.isError ? "error receipt" : "returned", detail].filter(Boolean).join(" ");
            kv.set("pending", turn, event.conversation);
            return result;
          } },
          { id: "journal.finish", at: "afterTurn", kind: "observe", turnKinds, run({ event, outcome }) {
            const turn = turns.get(event);
            turns.delete(event);
            // Keep evidence on failure, including a failed final write or failed recovery.
            if (turn?.calls.length && (outcome.kind === "spoke" || outcome.kind === "silent")
              && kv.get("pending", event.conversation)?.id === turn.id) kv.delete("pending", event.conversation);
          } },
        ],
      };
    },
  });
}
