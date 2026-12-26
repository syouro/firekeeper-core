import type { ConversationSummary } from "./types.js";

// Legacy view forks used a zero cutoff. Later cuts can move without restoring the missing rows.
export function hasInheritedRecap(summary: ConversationSummary | undefined): boolean {
  return summary?.inherited === true || summary?.upto === 0;
}
