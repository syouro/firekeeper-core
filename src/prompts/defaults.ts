export const DEFAULTS = {
  // 来源：Hearth core/prompts/defaults.ts、core/tool-resources.ts；卸载占位按切片48追加改为info提示。
  "tools.keepParam": "可选。工具返回默认只在本回合保留原文，之后较大的会被移出上下文以省空间（需要时可重新获取）；这条返回之后还要反复对照就填 true。",
  "tools.elidedResult": "[info] 工具结果已移出上下文，原文不再显示",
  "tools.turnElided": "[正文已省略]",
  "tools.turnTruncated": "…[正文已截断]",
  "tools.roundsExhausted": "本轮工具调用次数已用完。请根据已经取得的结果完成回复。",
  "tools.unknown": "本轮没有名为 {{name}} 的工具。",
  "tools.invalidArgs": "工具 {{name}} 未执行：参数不是合法 JSON（{{error}}）。收到的参数：{{raw}}\n请修正参数后重新调用。",
  "tools.actionUnavailable": "工具 {{name}} 这一轮不能用动作 {{action}}，可用的动作：{{actions}}。",
  "tools.limitReached": "工具 {{name}} 本轮最多调用 {{limit}} 次，已经用完。请根据已经取得的结果继续。",
  // 以下几条从 Hearth runner.ts / tool-loop.ts 原样抽取：几种「没执行」分开，让她能正确归因。
  "tools.confirmDenied": "用户拒绝了这次操作：{{describe}}。停下来，先回应用户的想法，不要换个方式继续尝试。",
  "tools.confirmTimeout": "确认请求超时无人响应（用户可能不在屏幕前），本次操作未执行：{{describe}}。这不代表用户拒绝，不必介怀，也不要重试。",
  // 发送回执缺失不等于用户没看见，单独描述无法确认送达的事实。
  "tools.confirmUndelivered": "未能确认审批通知已送达，本次操作未执行：{{describe}}。这不代表用户拒绝。",
  "tools.unattended": "无人值守场景，需确认的操作不可执行：{{describe}}。",
  "tools.interrupted": "用户打断了对话，本操作未执行。",
  "tools.deniedSkip": "用户已拒绝上一项操作，本操作一并跳过。",
  "tools.confirmUnknown": "确认结果无法识别（{{decision}}），本次操作未执行：{{describe}}。",
  // 回合取消后补进历史的占位：分开「可能已生效」与「没执行」，避免她直接重做有副作用的操作。
  "tools.outcomeUnknown": "这次调用开始后回合中断了，没有留下结果，操作可能已经生效。再做之前先确认实际情况，不要直接重复。",
  "tools.notRun": "回合在轮到这次调用之前中断了，这次调用没有执行。",
  // 以下压缩文案从 Hearth compress.ts / defaults.ts 抽取，改成中性口吻；Hearth 迁接时用覆盖换回她的写法。
  "compress.instruction":
    "对话快要超出上下文了，把更早的对话整理成一段前情提要。" +
    "只记录真实发生过的事，不要编造、不要补充对话里没有的内容；拿不准的照旧写成不确定，被纠正过的用纠正后的版本。" +
    "要点式，简洁。保留：对方的状态和需求、聊过什么、答应过的事、还没了结的话题、对方的偏好。" +
    "不要寒暄、不要逐句复述、不要回应这条指令，直接输出提要正文。" +
    "{{merge}}严格控制在 {{maxChars}} 字以内。",
  "compress.merge": "前面已有一段之前的提要，把新内容整体并入、改写，不要简单追加。",
  "compress.previous": "之前的前情提要：\n{{content}}",
  "compress.recapLead": "（更早的对话已折叠成这段前情提要）",
  "compress.speaker.user": "对方",
  "compress.speaker.agent": "我",
  "compress.speaker.system": "系统记录",
  "compress.speaker.tool": "工具结果",
  "compress.toolCalls": "[调用工具: {{names}}]",
  "compress.image": "[图片]",
  "compress.imageUnsent": "[图片，未交给模型]",
  // 以下是切片 25 的图片说明：让模型知道哪张图没看到、为什么，不至于茫然或编造画面。
  "images.noVision": "[第 {{index}} 张图片（{{mediaType}}）没有提供给你：当前模型不能看图。不要猜测图片内容；需要的话请对方用文字描述，或说明要换能看图的模型。]",
  "images.invalid": "[第 {{index}} 张图片（{{mediaType}}）没有提供给你：格式或数据不合法。不要猜测图片内容。]",
  "images.tooLarge": "[第 {{index}} 张图片没有提供给你：大小或数量超过上限（{{bytes}} 个 base64 字符）。不要猜测图片内容。]",
  "images.omitted": "[第 {{index}} 张图片：较早消息里的图片，这次没有附上。]",
  "images.offloaded": "[历史图片 #img:{{messageId}}:{{index}} 已省略，如需重新查看可调用取回工具]",
  "images.toolAttached": "[第 {{index}} 张图片见下一条消息。]",
  "images.bridge": "以下是上面工具结果附带的图片，由系统补发，不是对方新说的话。",
  "images.probe": "这张图左半边和右半边分别是什么颜色？只回答两个颜色，先说左边。",
  // fork 时这一批里没有结果的调用补占位：分支里不能有悬空调用，她发出的内容也不改。
  "fork.here": "这段对话是从这次调用分出来的。上面是分出时带过来的内容，从这里往下是新的。",
  "fork.notRun": "这次调用排在分出点之后，在这段对话里没有执行；需要的话可以重新调用。",
} satisfies Record<string, string>;

/** Keys accepted by the built-in prompt registry. */
export type BuiltinPromptKey = keyof typeof DEFAULTS;
