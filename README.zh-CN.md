[English](https://github.com/syouro/firekeeper-core/blob/main/README.md) | [简体中文](https://github.com/syouro/firekeeper-core/blob/main/README.zh-CN.md)

# Firekeeper

核只管工具循环、时间线和上下文装配。业务写成机制，模型、存储、时钟由你注入。

Firekeeper 是用 TypeScript 写的 Agent 微内核。**机制**是注册到核里的业务模块。
例如，发放试用资格时，你可以把领取记录、资格检查和领取工具写在同一个机制里。
宿主应用想查领取时间，直接读取机制的导出即可，无需请求模型。

| 核负责 | 你负责 |
| --- | --- |
| 按会话排队，执行工具循环 | 决定哪些事件触发回合、任务如何编排 |
| 检查工具授权，调用拦截钩子 | 制定权限规则、实现审批界面、处理工具的实际副作用 |
| 拼装提示词，选取发给模型的历史 | 决定带上哪些业务数据、何时刷新 |
| 写入时间线，执行迁移 | 选择存储实现，设计业务表和数据保留策略 |
| 调用模型端口，报告每次尝试 | 选择服务商、适配网关、配置重试和计算费用 |
| 记录投递结果，调用回调 | 部署服务、鉴权、界面、MCP 传输和通知渠道 |

```text
宿主 -- dispatch(event) --> Firekeeper -- stream / outcome --> 宿主
                                |
                  +-------------+-------------+
                  |                           |
               业务机制                    注入的端口
             工具、钩子、槽              模型、存储、时钟
```

## 安装

使用 **Node.js 22+ 和 ES 模块（ESM）**。在应用目录下安装核心包。

```sh
npm install firekeeper-core
```

SQLite 适配器需要另装可选的原生依赖。即使数据库用 `:memory:`，也需要这个驱动。
下面两个本地示例都用到了它。

```sh
npm install better-sqlite3@12.10.0
```

使用 TypeScript 时，请安装 `@types/node`，在 `compilerOptions` 里加入
`"types": ["node"]`，把 `module` 和 `moduleResolution` 都设为 `NodeNext`。

## 快速开始

### 离线恢复会话

保存为 `example.mjs`，连续执行两次 `node example.mjs`，无需 API 密钥。
从空数据库开始，第一次会看到 `Messages in context: 1`，第二次是
`Messages in context: 3`，最后一行都是 `spoke`。多出来的两条消息就是上次的输入和回复。

```js
import { createAgent } from "firekeeper-core";
import { SystemClock } from "firekeeper-core/clock";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";

const store = new SqliteStore("./example.db");
const model = {
  async *stream({ messages }) {
    yield { type: "content", delta: `Messages in context: ${messages.length}` };
    yield { type: "metadata", model: "local" };
  },
};
const agent = createAgent({ turnKinds: { chat: {} } }, {
  model, store, clock: new SystemClock(),
  promptOverrides: { "tools.unknown": "Tool {{name}} is unavailable." },
});

try {
  const turn = agent.dispatch({
    id: crypto.randomUUID(), by: "user", source: "example",
    conversation: "demo", turnKind: "chat",
    input: { text: "Hello" }, reply: { to: "inline" },
  });
  for await (const chunk of turn.stream) {
    if (chunk.type === "content") process.stdout.write(chunk.delta);
  }
  const result = await turn.outcome;
  process.stdout.write(`\n${result.kind}\n`);
} finally {
  await agent.close();
  store.close();
}
```

### 把一条业务规则写成机制

保存为 `trial.mjs`，执行 `node trial.mjs`。每个会话只能领取一次试用资格。
第一次调用时，工具把领取时间写入会话存储。第二次调用时，钩子在工具执行前拦截。
宿主通过 `agent.use` 读出第一次的领取时间。

```js
import { createAgent, defineMechanism } from "firekeeper-core";
import { FrozenClock } from "firekeeper-core/clock";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";

const trial = defineMechanism({
  id: "trial", storage: { keys: { claimed: { category: "state", scope: "session" } } },
  mount({ storage, clock }) {
    const claimedAt = id => storage.kv.get("claimed", id);
    return {
      exports: { claimedAt },
      prompts: [{ key: "trial.claim", title: "Claim", purpose: "Tool description",
        level: "green", placeholders: [], default: "Start a trial." }],
      tools: [{ name: "claim", turnKinds: ["chat"], descriptionKey: "trial.claim",
        parameters: { type: "object" }, async execute(_, { conversation }) {
          storage.kv.set("claimed", clock.now(), conversation);
          return { content: "claimed" };
        } }],
      hooks: [{ id: "trial.once", at: "aroundTool", kind: "gate", turnKinds: ["chat"],
        run({ event, call, next }) {
          return call.name === "claim" && claimedAt(event.conversation) !== undefined
            ? { content: "already claimed", isError: true } : next();
        } }],
    };
  },
});
const store = new SqliteStore(":memory:");
const agent = createAgent({ mechanisms: [trial], turnKinds: { chat: {} }, gateOrder: ["trial.once"] },
  { store, clock: new FrozenClock(42), model: { async *stream() {} } });
try {
  const conversation = agent.conversations.create().id;
  const claim = () => agent.tools.run({ conversation, turnKind: "chat", source: "demo",
    grants: [{ tool: "claim" }], call: { name: "claim", args: {} } });
  console.log((await claim()).content, (await claim()).content);
  console.log(agent.use(trial).claimedAt(conversation));
} finally { await agent.close(); store.close(); }
```

第一行输出 `claimed already claimed`，第二行输出 `42`，就是时钟固定的毫秒数。
`agent.tools.run` 按显式授权直接调用工具，经过工具钩子，全程无需模型参与。
这里的领取限制只对当前存储里的同一会话生效。

### 换用远程模型

设置环境变量 `OPENAI_API_KEY` 和 `OPENAI_MODEL`，把 `example.mjs` 里的
`const model = …` 声明替换成下面这段。再次运行时，程序会把会话历史发送给远程端点。
若不想发送之前的内容，请换用空数据库。

```js
import { OpenAICompatibleModel } from "firekeeper-core/adapters/openai";

const { OPENAI_API_KEY, OPENAI_MODEL } = process.env;
if (!OPENAI_API_KEY || !OPENAI_MODEL) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL");
const model = new OpenAICompatibleModel({
  apiKey: OPENAI_API_KEY, model: OPENAI_MODEL,
  defaultHeaders: { "User-Agent": "TrialDemo/1.0", "x-client-id": "demo" },
});
```

适配器使用 Chat Completions 协议，提供 DeepSeek 和 Gemini Vertex 选项。
没有原生 Anthropic 适配器。要接入 Anthropic，请自行实现 `ModelPort` 或使用兼容网关。

`OpenAICompatibleModel` 和 `DeepSeekModel` 在构造时复制 `defaultHeaders`。
非法请求头会被拒绝，也不能用任何大小写形式覆盖 `Authorization` 或 `x-goog-api-key`。
设置自定义请求头后，适配器会关闭 SDK 日志和自动重定向。
诊断信息按值匹配并隐藏长度至少为 8 个字符的自定义头值。较短的值可能原样出现。
API 密钥的脱敏不受长度限制。

## 原语速查

`createAgent(manifest, plugs)` 的第一个参数声明要装配的能力，第二个参数提供具体实现和回调。

| 原语 | 解决什么 | 使用约束 |
| --- | --- | --- |
| `ModelPort` | 流式返回模型输出 | 返回异步可迭代对象，响应 `request.signal` 的取消信号。 |
| `AgentStore` | 持久化历史和机制状态 | 先 `await agent.close()`，再关闭存储。 |
| `Clock` | 提供时间和定时能力 | 测试时调用 `advance(ms)` 推进 `FrozenClock`。 |
| `turnKinds` | 为不同回合选择工具和布局 | 分发前先登记回合种类。 |
| `defineMechanism` | 组织业务功能和依赖 | 依赖要写进 `needs`，并在清单里排在当前机制之前。 |
| `exports` | 对外提供机制接口 | 调用 `agent.use` 时传入清单里的原对象。 |
| `storage` | 按机制隔离键值，声明业务表 | 读写会话级键时要传会话 ID。 |
| `tools` | 让模型调用业务操作 | 每个 `descriptionKey` 都要指向已登记的提示词。 |
| `hooks` | 拦截或观察执行过程 | 只有 gate 才进 `gateOrder`，主压缩钩子除外。 |
| `slots` | 把上下文放进提示词 | 刷新方式决定槽可以放在哪个区域。 |
| `timerHandlers` | 按计划执行任务 | 设置定时器前要先登记处理函数。 |

1. `oneShot` 只能放在 `system`，`baselineDelta` 必须同时放在 `system` 和 `prefix`。
2. 除 `onCompress` 的主段外，每个 gate 都要在 `gateOrder` 里恰好出现一次。
3. 声明了 `actions` 的工具，其描述模板只能使用 `{{actions}}` 这一个占位符，且必须包含它。

内置提示词默认大多是中文。要换成英文，从 `firekeeper-core/prompts/en` 导入
`PROMPTS_EN`，在第二个参数里传入 `promptOverrides: { ...PROMPTS_EN, ...custom }`。
使用 TypeScript 时，可以从 `firekeeper-core` 导入类型 `BuiltinPromptKey`，
用 `satisfies Partial<Record<BuiltinPromptKey, string>>` 检查内置键的拼写，再合并机制自定义键。

使用 SQLite 时，可用 `new SqliteStore(path, { busyTimeoutMs: 5000 })` 设置锁等待时间，
默认 5,000 毫秒。`store.checkpoint()` 默认以 `PASSIVE` 模式执行 WAL 检查点操作。
备份时请先 `await store.backup(destinationPath)`，再关闭数据库。

SQLite 运维、装配、上下文、审批、定时器和投递的详细规则见[机制指南（英文）](https://github.com/syouro/firekeeper-core/blob/main/docs/mechanisms.md)。

### 回合能力

用 `turnKinds: { work: { allowSpokeCommit: true, allowDynamicFallback: true } }`
给自定义回合开启两项能力。两项都要求用户发起且原路回复（`by: "user"`、`reply.to: "inline"`）。
前者允许工具在输入接纳后通过 `ctx.onSpokeCommit` 登记写入，后者允许动态选择备用模型。
`chat` 默认都开启，`group-chat` 默认只开动态备用，其他种类默认都关闭。可分别设为 `false` 关闭。

### 备用模型

在清单里设置 `modelRetry: { primaryAttempts: 1, fallbackAttempts: 1 }`，
并用 `plugs.fallbackModel` 指定固定备用。允许动态备用的回合可改用
`selectFallbackModel(input)` 选择备用，返回 `undefined` 即禁用本次备用。
`selectTurnModel` 选定主端口后，内核不会自动使用全局备用。

配置 `readModelRetry()` 后，每次请求都用它的返回值替代清单策略。
返回 `undefined`、设置损坏或抛错时，只尝试一次主端口。
未配选择器时，热读策略只能在允许动态备用的用户原路回复主请求（含工具续轮）中使用全局备用。
辅助与压缩请求的去向见[备用模型路由表（英文）](docs/mechanisms.md#model-fallback)。

## 可靠性与用量统计

每次分发都用新的事件 ID。同一会话的回合依次执行。流式文本可能不完整，
最终以 `turn.outcome` 的 `spoke`、`silent`、`gated` 或 `failed` 为准。
只需要最终结果时，把 `{ stream: false }` 作为 `dispatch` 的第二个参数。

`ToolConfirmer` 返回的 Promise 只存在于内存。收到取消信号时，确认器应返回
`"interrupted"`。重启后仍挂起的审批应按中断处理。进程崩溃后，核无法补记决定或恢复等待。
确认器抛错或返回的 Promise 被拒绝时，工具不会执行，原始异常只交给宿主的 `onHookError`。

统计用量时，在宿主或一个机制里用 `onModelAttempt` 记一次账。主请求、辅助请求和压缩请求都按
`(requestId, attempt)` 尽力上报一次，覆盖重试、回退和失败。
成功请求的用量也可能出现在回合总计里，两边相加会重复计算。

核先调用宿主回调，再按挂载顺序调用已启用机制的观察钩子。
`onModelAttempt` 和 `onModelError` 同步触发，核不等待返回的 Promise，预算计数应在同步段更新。
只有宿主能收到模型原始异常。`deliver` 和 `delivery.post` 写入成功后会依次等待 `onDelivered`。

- `usage: null` 表示用量未知，缺少缓存命中数也表示未知。自定义端口可以用
  `request.reportUsage?.(usage, modelName)` 上报累计值，以此回调或元数据中最后收到的有效值为准。
- OpenAI 适配器遇到输出截断时，`onModelError` 收到的 `info.details.code` 为
  `MODEL_OUTPUT_LIMIT`，本次尝试的 `finishReason` 为 `"length"`。
  这次响应里的工具调用均不会执行，由宿主决定是否继续。

### 端点兼容性

下面三个选项默认都是 `false`。

- `stripPriorTurnReasoning` 只在发出的副本上去掉最后一条用户消息之前的推理内容。
  DeepSeek 开启思考并使用工具时，请保持默认值。
- `toolChoiceNone` 在无工具请求里发送 `tool_choice: "none"`，同时省略 `tools`。
  只对支持这个组合的端点启用，标准 OpenAI 端点可能拒绝该请求。
- `ignoreUnexpectedToolCalls` 丢弃无工具请求里意外返回的工具调用。
  在非空白正文出现前，暂存开头的推理和空白。最终没有正文仍会失败。
  清单里设置 `modelRetry: { primaryAttempts: 2 }` 可让符合条件的失败再试一次，
  包括可重试的传输错误。适配器本身不会额外重试。

## 历史、压缩与缓存

`await agent.conversations.fork("demo")` 从已有会话分出新会话，
复制当前摘要、可见消息和已缓存的槽基线。此后两条时间线各自演进。

| 清单设置 | 对过去回合工具结果的影响 |
| --- | --- |
| 省略 `offload` | 不卸载工具结果。 |
| `offload: {}` | 未标记且长度大于 500 个字符的结果，在发给模型的历史和压缩材料中替换为占位文本。 |
| `offload: { autoMinChars: 0 }` | 关闭自动替换，保留显式控制。 |

卸载保留原始时间线。改写较早的工具结果可能降低前缀复用率。
`CACHE_BREAK` 为支持显式切点的适配器标记系统提示词的分界。
缓存是否命中取决于服务商和提示词，无法保证。

要启用压缩，可以设置 `compress: { thresholdTokens: 72000, keepRecentTurns: 2 }`，
并在每种回合的 `layout.system` 里放入 `"recap"`。下一次新回合开始时，
只有上次输入用量严格超过阈值且存在可压缩的历史，才会触发自动压缩。
它无法限制正在运行的工具循环。请控制单次工具返回的大小，为下一次请求留出空间。

默认摘要器会去掉首尾空白、拒绝空文本。最低长度取 `maxSummaryChars` 的 5%
和上次摘要长度的三分之一中较大者，两者都向上取整。默认上限为 4,000，
因此首次摘要的长度至少为 200。超长时先截到上限，再追加省略号。长度按 JavaScript 字符串计算。

## 开发与许可

在源码目录依次执行 `npm install`、`npm run typecheck`、`npm test` 和
`npm run build`。测试无需 API 密钥。

[Apache-2.0](https://github.com/syouro/firekeeper-core/blob/main/LICENSE) · [NOTICE](https://github.com/syouro/firekeeper-core/blob/main/NOTICE)
