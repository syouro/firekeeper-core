import { report } from "./hooks.js";
import type { AgentStore, ConversationUsage, HookErrorInfo } from "./types.js";

// undefined也要缓存：删除持久值失败后，本进程不能把旧用量重新当成新触发依据。
export class ConversationUsages {
  private readonly values = new Map<string, ConversationUsage | undefined>();
  constructor(private readonly store: AgentStore, private readonly onError?: (info: HookErrorInfo) => void) {}

  get(conversation: string): ConversationUsage | undefined {
    if (!this.values.has(conversation)) {
      let value: ConversationUsage | undefined;
      try { value = this.store.loadConversationUsage(conversation); }
      catch (error) { this.report(error); }
      this.values.set(conversation, value);
    }
    const value = this.values.get(conversation);
    return value && { ...value };
  }

  set(conversation: string, usage: ConversationUsage | undefined): void {
    try { this.setOrThrow(conversation, usage); }
    catch (error) { this.report(error); }
  }

  // A guarded write must let the transaction see the original error before reporting it.
  setOrThrow(conversation: string, usage: ConversationUsage | undefined): void {
    this.values.set(conversation, usage && { ...usage });
    this.store.saveConversationUsage(conversation, usage);
  }

  forget(conversation: string): void { this.values.delete(conversation); }
  report(error: unknown): void { report(this.onError, { hook: "compress.usage", at: "onCompress", error }); }
}
