[中文首页](../README.zh-CN.md) · [English reference](reference.md)

# 运行时参考

从本地会话和业务机制示例开始，或直接查阅[图片与预览](#图片与预览)、[可靠性与用量统计](#可靠性与用量统计)和[历史、压缩与缓存](#历史压缩与缓存)。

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

使用 **Node.js 22+**。所有 JavaScript 入口共用一份 ES 模块构建。
在已启用同步加载 ESM 的 Node.js 版本（如 22.22.0）上，CommonJS 可直接
使用 `require()`。其他情况下可使用动态 `import()`。
TypeScript 的 CommonJS 项目使用静态导入时，`module: "nodenext"` 可以通过编译，
`module: "node16"` 会报 TS1479。

```sh
npm install firekeeper-core
```

SQLite 适配器需要另装可选的原生依赖。即使数据库用 `:memory:`，也需要这个驱动。
下面两个本地示例都用到了它。

```sh
npm install "better-sqlite3@>=12.10.0 <14"
```

如果找不到原生绑定，检查安装日志和 `npm config get ignore-scripts`。若当前 npm
支持[安装脚本审批](https://docs.npmjs.com/cli/commands/npm-install-scripts/)，用
`npm install-scripts ls` 核对，只在项目中批准可信驱动，再运行 `npm rebuild better-sqlite3`。
**每个 SQLite 库只运行一个活跃的 agent 实例**。即使在同一进程，实例之间也没有会话队列或定时器互斥。

同一进程中，第二个使用同一 SQLite 文件的活跃实例会触发 `SQLITE_MULTIPLE_AGENTS`。
先 `await agent.close()` 再重开即可释放登记。两个实例即使共用同一个 `:memory:` 存储对象也不会触发此警告。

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
| `tools` | 让模型调用业务操作 | 工具和动作可用内联 `description` 或指向已登记提示词的 `descriptionKey`，二选一。 |
| `hooks` | 拦截或观察执行过程 | 只有 gate 才进 `gateOrder`，主压缩钩子除外。 |
| `slots` | 把上下文放进提示词 | 刷新方式决定槽可以放在哪个区域。 |
| `timerHandlers` | 按计划执行任务 | 设置定时器前要先登记处理函数。 |

1. `oneShot` 只能放在 `system`，`baselineDelta` 必须同时放在 `system` 和 `prefix`。
2. 除 `onCompress` 的主段外，每个 gate 都要在 `gateOrder` 里恰好出现一次。
3. 声明了 `actions` 的工具，其描述模板只能使用 `{{actions}}` 这一个占位符，且必须包含它。

**从 0.3.0 起，内置提示词默认使用英文。** 在 manifest 里设置 `locale: "zh-CN"`
即可保留原有的中文提示词、工具回执和压缩指令。机制提示词和宿主提供的文本保持原样。
单条提示词可用 `plugs.promptOverrides` 覆盖。
使用 TypeScript 时，可以从 `firekeeper-core` 导入类型 `BuiltinPromptKey`，
用 `satisfies Partial<Record<BuiltinPromptKey, string>>` 检查内置键的拼写，再合并机制自定义键。

使用 SQLite 时，可用 `new SqliteStore(path, { busyTimeoutMs: 5000 })` 设置锁等待时间，
默认 5,000 毫秒。`store.checkpoint()` 默认以 `PASSIVE` 模式执行 WAL 检查点操作。
备份时请先 `await store.backup(destinationPath)`，再关闭数据库。

SQLite 运维、装配、上下文、审批、定时器和投递的详细规则见[机制指南（英文）](mechanisms.md)。

### 装配与诊断

清单、回合类型、布局、`defineMechanism` 配置、`mount()` 返回值、工具授权、`compress`、
工具、动作和槽都拒绝未知字段。`mount()` 必须同步返回声明对象，类实例上的额外可枚举自有字段也会报错。
`plugs` 可以有额外字段。用 `plugs.onWarning` 收集警告，按 `AgentWarningCode` 分支处理。
默认使用 `process.emitWarning`，回调抛错或返回被拒绝的 Promise 不会中断回合。

模拟时间由宿主持久化。保存 `clock.now()`，重启时先读取该值并构造 `new FrozenClock(savedMs)`，
再调用 `createAgent`，因为调度器在启动时就会检查过期定时器。`advance(ms)` 同步触发到期回调，
需要另行等待回调启动的异步任务。

`manifest.system` 是内核管理的静态槽，默认排在每种回合的系统提示词最前面。
可在 `layout.system` 中显式放置 `"system"`，也可放在组内。内容为空或未设置时，
显式位置渲染为空，否则不自动插入。用 `agent.describe()` 和 `agent.context.ledger(conversation)` 查看布局和组装结果。

`PromptEntry` 只需提供 `key` 和 `default`，占位符从模板推导。`PromptInfo` 保持完整，
标题默认取键名，用途默认为 `Mechanism prompt`，级别默认为 `green`。
内联工具描述登记为 `<机制>.tool.<工具名>`，动作描述追加 `.action.<动作名>`。
普通工具可用 `descriptionVariables` 提供变量，传入 `{ var: "{{var}}" }` 可保留字面量。
含动作的工具描述只允许 `{{actions}}`，动作描述不允许变量。

### 组合机制

在 `needs` 里声明依赖，在 `mount(ctx)` 中用 `ctx.use(dep)` 读取导出，见[完整示例](mechanisms.md#sharing-a-dependency)。
各机制可用 `snapshot` 槽提供静态指引，在 `layout.system` 同组排列，共用规则交给独立的策略机制。
未放进布局的槽不会进入该回合的上下文或账本。机制槽在所有布局中都缺席时会触发 `UNUSED_SLOT` 警告。硬约束用 gate 或确认执行。
装配要等待 `provide`，应透传 `input.signal`，设置短超时或使用缓存。账本 `chars` 只反映文本长度，
精确用量以模型返回为准。开关槽可能降低前缀缓存命中率。

停用槽只影响上下文组装。读取相同数据的工具仍可调用。普通回合可用 `tool.available` 同步限制。
带此判断的工具会被外部调用和辅助请求排除。需要支持这些入口时，在门控或处理函数中检查共享机制状态。
`baselineDelta` 返回空值不会清除旧基线。需要立即清空时可改用仅放在系统区的 `perTurn`，
或在回合之间调用 `agent.context.invalidateSlots([id])` 让下次组装重建基线。已有历史不会被改写。

### 图片与预览

在支持看图的适配器上声明 `vision: true`。PNG、JPEG 和 WebP 使用纯 base64。
可从 `firekeeper-core` 导入 `IMAGE_MEDIA_TYPES` 和下表中的默认上限常量。
非法附件会导致输入被拒，非法工具图会变成占位。

| `manifest.images` 可选字段 | 默认值 | 适用范围 |
| --- | --- | --- |
| `maxUserImages` | `MAX_USER_IMAGES`（4） | 每次用户输入的附件图片张数 |
| `maxToolImages` | `MAX_TOOL_IMAGES`（4） | 每条工具回执的 `content` 图片张数，含坏图占用的位置 |
| `maxImageBase64` | `MAX_IMAGE_BASE64`（10,485,760） | 单张图的 base64 字符数 |
| `maxTurnBase64` | `MAX_TURN_BASE64`（20,971,520） | 本回合新增图片的 base64 字符总数 |

四项都须为正的安全整数，并满足 `maxTurnBase64 >= maxImageBase64`。
运行中可调用 `agent.images.configure({ maxUserImages: 6 })`，无需重启。
它只把传入的字段保存到 agent 级存储，返回全部四项生效值。
`agent.images.reset("maxUserImages")` 恢复单项清单默认值，
`agent.images.reset()` 恢复全部四项。无效修改会保留原设置。

每轮出队开始执行时取快照。排队中的回合使用新值，已开始的回合沿用旧值。
预检时用 `const limits = agent.images.settings()` 取当前值，再传给
`checkUserParts(parts, where, undefined, limits)` 和 `inputDigest(input, limits)`。
调低上限可能影响重试。重试条件和重启后覆盖值与新默认值的关系见
[运行中修改图片上限](mechanisms.md#changing-image-limits-at-runtime)。

每次工具续轮都会重发本回合仍可发送的图片。调大上限会随轮数增加请求体积和费用。
保留的图片以 base64 存入 SQLite，会话分叉时会再复制一份。
服务商限制更严时，拒绝请求按模型错误处理。预览图没有张数上限，
仅受单图大小与回合剩余额度约束，`maxToolImages` 对预览无效。

`tool_result.images` 只计正文中通过校验的图，`droppedImages` 只计校验损失。
在 `spoke` 或 `silent` 结局里查 `outcome.images?.unsent` 可了解未送达的图，含预览。
用户图默认按 `all`、工具图按 `current-turn` 投影。`currentTurnImages` 仅适用于校验后
归一为纯字符串的成功回执，含图片或 `note` 的块数组会让预览被忽略。
非 `inline` 回合需设 `toolImageBatch: "images-only"`。只有启用卸载并使用内核注入的
`keep: true` 参数才能请求保留预览。`ToolResult.keep` 只管普通正文。
详见[图片策略与示例](mechanisms.md#images-and-previews)。

### 工具调用

`maxToolRounds` 默认值为 10，可按回合类型覆盖。达到上限而强制收尾时，`TurnOutcome`
的 `spoke` 分支或 `AuxiliaryResult` 会带上 `roundLimitReached: true`。
参数类型是 `unknown`，内核不会按 JSON Schema 自动校验。可在处理函数内检查类型和取值范围。

同批调用串行执行。`parameters` 向模型描述参数，运行时请在最内层 `aroundTool` gate
[校验最终参数](mechanisms.md#validate-arguments-and-handle-failures)。
非法 JSON 和进入 gate 前就无效的动作不计入 `limit`。gate 拦截或改坏动作、审批未过、
抛错和 `isError` 都计次。预期失败请返回可操作的提示。`confirm` 或 `execute` 抛错时，
除已取消外，`onHookError` 会收到 `at: "tool"`。在 `next()` 后按敏感模式处理失败回执，保留有用的业务提示。

工具返回 `end: { kind: "silent" }` 会停止同批后续调用，触发沉默的整个工具轮不写入历史。
只有 `"deny"` 会收回本回合剩余工具，此后无法再靠工具沉默。确认超时只跳过当前调用。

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
辅助与压缩请求的去向见[备用模型路由表（英文）](mechanisms.md#model-fallback)。

[会话路由示例](mechanisms.md#adapters-and-conversation-headers)展示如何为不同会话缓存带独立请求头的端口，
用 `selectCompressionModel` 单独选择压缩模型，并在删除会话时清理缓存。

## 可靠性与用量统计

每次分发都用新的事件 ID。同一会话的回合依次执行。流式文本可能不完整，
最终以 `turn.outcome` 的 `spoke`、`silent`、`gated` 或 `failed` 为准。
只需要最终结果时，把 `{ stream: false }` 作为 `dispatch` 的第二个参数。

崩溃后重试前，宿主必须确认旧进程已退出，并在实例的整个生命周期内**独占存储**。
本地实例检查无法发现其他进程。对用户的 inline 输入，先调用
`agent.inputRetryStatus(conversation, originalId, lastEventId, source, turnKind)`。
返回 `"ready"` 时，用新的事件 ID、相同输入和 `{ retryOf: originalId }` 显式重试。
内核复用已提交的上下文。崩溃恢复需要上下文装配完成、首次模型请求发出前写入的标记。
一旦进入工具管线（包括等待确认），重试资格即失效。旧版未标记的 active 输入仍不可重试。
普通模型失败沿用原有重试规则。如果旧模型请求尚未结束，新实例已接手同一输入，
旧回合将无法启动工具或提交回复。

`ToolConfirmer` 返回的 Promise 只存在于内存。收到取消信号时，确认器应返回
`"interrupted"`。重启后仍挂起的审批应按中断处理。进程崩溃后，核无法补记决定或恢复等待。
确认器抛错或返回的 Promise 被拒绝时，工具不会执行，原始异常只交给宿主的 `onHookError`。

外部操作可能已成功，进程却在记账前崩溃。请用稳定业务键保证幂等。`ToolContext` 没有调用 ID，
`acceptedInput` 也并非每次都有。`onSpokeCommit` 只保护同库事务写入。
只有正式回复提交时才执行登记的回调。此类工具的回执应写“将随回复一起保存”，
提前写“已保存”可能误导后续判断。
宿主投递回调报错时 `onHookError` 收到 `at: "delivery"`，机制观察者报错则为 `at: "onDelivered"`。

回合中途收到 `SIGKILL` 时，内存中尚未提交的工具轮都会丢失，包括已完成的调用。
需要保留证据时可参考[崩溃日志示例](../examples/crash-journal.mjs)，另存调用意图和回执，
后续回合再补一条事实提示。示例无法恢复原生工具消息、模型签名或图片预览。
静默结束和 caller 回合可能在已完成、尚未清理日志时中断。详见[示例边界](mechanisms.md#tool-crash-journal)。

取消依赖工具配合。把可能阻塞或不受信任的工具放进可终止的子进程，确认子进程退出后再结束工具调用。
关闭时由宿主让 `agent.close()` 和超时定时器竞争。超时就退出工作进程，切勿关闭存储后继续运行。
事件循环也可能阻塞时，使用外部看门狗。见[关闭示例](mechanisms.md#shutdown)。

统计用量时，在宿主或一个机制里用 `onModelAttempt` 记一次账。主请求、辅助请求和压缩请求都按
`(requestId, attempt)` 尽力上报一次，覆盖重试、回退和失败。
成功请求的用量也可能出现在回合总计里，两边相加会重复计算。

核先调用宿主回调，再按挂载顺序调用已启用机制的观察钩子。
`onModelAttempt` 和 `onModelError` 同步触发，核不等待返回的 Promise，预算计数应在同步段更新。
只有宿主能收到模型原始异常。`deliver` 和 `delivery.post` 写入成功后会依次等待 `onDelivered`。

`deliver`、`record` 和 `delivery.post` 可以用 `guard: { since: "wake", scope: "conversation" }`。
从发起调用到写入之间，只有目标会话新增用户行才会取消写入。`guard: "since-wake"` 仍检查整个库。

`deliver`、`record`、`delivery.post` 和机制的 `timeline.append` 共用全库唯一的 `onceKey`，
与 guard 范围无关。按会话去重时可用 `${conversation}:${key}`，分隔符可能产生歧义时用
`JSON.stringify([conversation, key])`。删除占用该键的消息或会话后，键可复用。
请检查 `outcome.delivered` 中的 `messageId` 或 `dropped`。重复时 `text` 可能为空，
也可能已有完整回复，因为生成期间另一个会话可能抢先写入。

- `usage: null` 表示用量未知，缺少缓存命中数也表示未知。自定义端口可以用
  `request.reportUsage?.(usage, modelName)` 上报累计值，以此回调或元数据中最后收到的有效值为准。
- OpenAI 适配器遇到输出截断时，`onModelError` 收到的 `info.details.code` 为
  `MODEL_OUTPUT_LIMIT`，本次尝试的 `finishReason` 为 `"length"`。
  这次响应里的工具调用均不会执行，由宿主决定是否继续。

### 端点兼容性

`OpenAICompatibleModel` 不回传推理内容。`DeepSeekModel` 在开启思考并提供工具时回传推理内容，
需确认网关兼容 `thinking` 和 `reasoning_effort`。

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

`agent.editHistory` 使用同步事务。刚执行完 `await turn.outcome` 时，队列可能尚未释放。
如果收到 `{ ok: false, reason: "busy" }`，可用 `await new Promise(resolve => setImmediate(resolve))`
让出当前轮次，待会话空闲后重试。`deleteMessages([id])` 删除用户输入时也会删除关联的
`appendToUser`，包括按最近输入关联的手写上下文，避免误挂到前一条输入上。
同一事务内可分次删除工具调用和结果。提交前若发现新拆散的工具轮，会报告行号并回滚。

内核在装配成功后保存消息类型的读取规则和 `seen` 标记。卸载机制后，已排除的行仍不可见。
没有保存记录的类型按 `unregisteredMessageKind` 处理，默认 `"keep"` 并警告，也可选 `"exclude"`
或 `"error"`。可用 `agent.describe().unregisteredMessageKinds` 查看。损坏的记录按排除且未读处理并警告。
无有效锚点的附加行在投影、压缩和分叉时跳过，每个实例每行只警告一次。
卸载渲染机制后，已关联的 `appendToUser` 不进入历史投影，但后续摘要仍可能提到这些内容。
无论机制是否加载，压缩均读取原始 `content`，不调用 `render()`。

`await agent.conversations.fork("demo")` 从已有会话分出新会话，
复制当前摘要、可见消息和已缓存的槽基线。此后两条时间线各自演进。

分叉也复制槽已见版本和最近用量。仅在有摘要时触发 `summaryLifecycle.fork`。
会话 KV 与业务表要由机制显式复制。在工具内分叉当前会话请用 `ctx.fork()`，避免排队等待自身。
详见[状态复制示例](mechanisms.md#forks-and-mechanism-state)。

| 清单设置 | 对过去回合工具结果的影响 |
| --- | --- |
| 省略 `offload` | 不卸载工具结果。 |
| `offload: {}` | 未标记且长度大于 500 个字符的结果，在发给模型的历史和压缩材料中替换为占位文本。 |
| `offload: { autoMinChars: 0 }` | 关闭自动替换，保留显式控制。 |

用正安全整数 `turnMaxChars` 设置主回合内的工具正文预算。省略或设为 `undefined` 时不限制本轮。

- `offload: { turnMaxChars: 60000 }` 也会按默认的 `autoMinChars: 500` 自动卸载往轮工具结果。
- `offload: { turnMaxChars: 60000, autoMinChars: 0 }` 启用本轮预算，同时关闭往轮结果的自动卸载。

两种配置都会为工具注入可选的 `keep` 参数，除非工具已声明同名参数或设置了 `disableKeepParameter`。
运行时的 `readOffloadAutoMinChars` 只覆盖往轮阈值。

预算按 UTF-16 计入正文和省略、截断标记，先省略较早批次，再在最新批次内分配剩余空间。
重试和后续轮次不会恢复已省略的内容。`keep: true` 的结果和最小标记可能超额。
本回合首次超额时，`TURN_TOOL_BUDGET_EXCEEDED` 通过 `warning.toolBudget` 报告计数。
图片、预览、额外指令和辅助循环独立处理。历史、分叉和流事件保留原文。

卸载保留原始时间线。改写较早的工具结果可能降低前缀复用率。
`CACHE_BREAK` 为支持显式切点的适配器标记系统提示词的分界。
缓存是否命中取决于服务商和提示词，无法保证。

要启用压缩，可以设置 `compress: { thresholdTokens: 72000, keepRecentTurns: 2 }`，
并在每种回合的 `layout.system` 里放入 `"recap"`。下一次新回合开始时，
只有上次输入用量严格超过阈值且存在可压缩的历史，才会触发自动压缩。
它无法限制正在运行的工具循环。请控制单次工具返回的大小，为下一次请求留出空间。

自动压缩的切点会停在 `seen: false` 行之前，并保持输入与附加上下文完整。

压缩后，每个会话用首个上报的输入用量作基线，之后按回合比较首次上报值，即使只有最终回答上报用量也有效。
自动压缩会等到输入增长量达到阈值的 25%，或从不高于阈值的基线升到阈值以上。
基线超过阈值时触发 `COMPRESSION_THRESHOLD_BELOW_BASELINE`。基线仅保存在内存中，仍可手动压缩。

默认摘要器会去掉首尾空白、拒绝空文本。最低长度取 `maxSummaryChars` 的 5%
和上次摘要长度的三分之一中较大者，两者都向上取整。默认上限为 4,000，
因此首次摘要的长度至少为 200。超长时先截到上限，再追加省略号。长度按 JavaScript 字符串计算。

### 重建摘要

选择性分叉返回 `rebuild: true` 时，子会话没有复制摘要。可以调用
`await agent.compress.now(id, { rebuild: true })` 从现存的第一行重新计算。
重建沿用原有的保留轮数、可见性、锚点和卸载规则，不带入旧摘要。
`agent.compress.canRebuildFromStoredRows(id)` 检查当前条件，排队后会再检查。
没有切点或过滤后为空时返回 `nothing-to-compress`，不调用钩子和模型。
普通分叉继承的摘要依赖祖先会话中的原文。即使后续压缩、观察者替换摘要或选择性分叉复制了摘要，
检查仍返回 `false`，重建仍返回 `not-rebuildable`。自定义存储应在当前摘要和归档版本中保留
`inherited: true`。SQLite 迁移 `011` 会检查当前摘要和每个归档版本。只要其中一个切点为 0
或该切点之前没有本地消息（包括空会话），就会将当前摘要标记为继承。如果在 0.3.x 中先压缩普通分叉，
再从中选择性分叉，子会话可能已有切点之前的消息，却没有复制归档版本。这种情况下升级无法
识别继承的内容，重建前请核对原始历史。

默认摘要器一次请求发送全部符合条件的历史。如果超出模型上下文窗口，或在提交前因其他原因失败或取消，
旧摘要会保留。提交后观察者报错或取消不会撤销新摘要。
