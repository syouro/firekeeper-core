import type { Message } from "./types.js";

// 改写文字时，签名仍归原正文。工具调用和它们的签名可以原样保留。
export function omitTextSignature(message: Message): void {
  const signatures = message.modelSignatures;
  if (signatures?.text === undefined) return;
  if (signatures.toolCalls?.length) {
    message.modelSignatures = { scope: signatures.scope, toolCalls: signatures.toolCalls };
  } else {
    delete message.modelSignatures;
  }
}
