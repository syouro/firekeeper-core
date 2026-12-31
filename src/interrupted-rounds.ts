import type { Message, PromptResolver, StoredToolOutcome } from "./types.js";

// 回合失败时已经形成的工具轮。工具可能已有副作用，下一轮她得知道自己做过什么；
// 没有结果的调用补占位，历史里不留悬空调用。最后一个工具轮之后的半截内容不带。
export function interruptedRounds(
  messages: readonly Message[], started: ReadonlySet<string>, prompts: PromptResolver,
  outcomes?: Map<Message, StoredToolOutcome>,
): Message[] {
  let last = -1;
  messages.forEach((message, index) => {
    if (message.role === "assistant" && message.toolCalls?.length) last = index;
  });
  if (last < 0) return [];
  const rounds = messages.slice(0, last + 1);
  const answered = new Set<string>();
  for (const message of messages.slice(last + 1)) {
    if (message.role !== "tool" || message.toolCallId === undefined) continue;
    rounds.push(message);
    answered.add(message.toolCallId);
  }
  for (const call of messages[last].toolCalls ?? []) {
    if (answered.has(call.id)) continue;
    // 已进入管线的调用不能说成没执行：钩子、确认或工具本身可能已经生效。
    const hasStarted = started.has(call.id);
    const key = hasStarted ? "tools.outcomeUnknown" : "tools.notRun";
    const message: Message = { role: "tool", toolCallId: call.id, elided: false, content: prompts.get(key) };
    outcomes?.set(message, hasStarted ? "unknown" : "not_run");
    rounds.push(message);
  }
  return rounds;
}
