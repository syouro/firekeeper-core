import type { CacheBreak, LayoutItem, SlotGroupDeclaration } from "./types.js";

export const isCacheBreak = (entry: unknown): entry is CacheBreak =>
  typeof entry === "object" && entry !== null && "cacheBreak" in entry && entry.cacheBreak === true;

// 内部规划与外部describe都不共享组的可变slots数组。
export function copyLayoutItem<T extends LayoutItem | CacheBreak>(entry: T): T {
  return (typeof entry === "string" ? entry : isCacheBreak(entry)
    ? { cacheBreak: true } : { ...(entry as SlotGroupDeclaration), slots: [...(entry as SlotGroupDeclaration).slots] }) as T;
}
