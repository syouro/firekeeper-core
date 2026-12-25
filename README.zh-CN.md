[English](README.md)

# firekeeper-core

面向有状态 AI Agent 的 TypeScript 微内核。它运行在你的 Node.js 应用里，负责回合排队、上下文组装、工具调用和历史记录。模型、存储、时钟和界面由你提供。

业务规则封装在**机制（mechanism）**里。例如，试用资格检查、领取工具和领取记录可以放在同一个机制里。
宿主也能直接查询记录，无需调用模型。内核会在启动时检查声明，遇到未知字段就会报错。

## 无需 API 密钥，先在本地试用

需要 Node.js 22+。如果使用 SQLite 适配器，即便是内存数据库，也要安装下面的原生驱动。

```sh
npm install firekeeper-core "better-sqlite3@>=12.10.0 <14"
cp node_modules/firekeeper-core/examples/chat-tool.mjs .
node chat-tool.mjs "37 C"
node chat-tool.mjs last
node chat-tool.mjs --interactive
```

[单文件示例](examples/chat-tool.mjs)使用离线脚本模型，实际调用温度换算工具。
第二次启动时会从 `./chat-tool.db` 读出上次的结果 `37°C = 98.6°F`。
用 `FIREKEEPER_DB` 指定其他数据库，输入 `/quit` 退出交互模式。
加上 `--trace` 可以查看模型收到的系统提示词、工具参数定义和回执。

想用编程助手改写示例，可以直接复制这段话。

> 把 chat-tool.mjs 改成千米和英里换算助手。同步修改系统提示词、工具参数定义、参数校验和离线模型。
> 保留 SQLite 历史记录。分别启动两个进程，先测试换算，再用 last 验证上次的结果。

## 接入真实模型

设置 `OPENAI_API_KEY` 和 `OPENAI_MODEL`，选择支持工具调用的 Chat Completions 模型。
兼容网关可另设 `OPENAI_BASE_URL`。保存为 `time.mjs`，运行 `node time.mjs`。
会话内容会发送到指定端点。

```js
import { createAgent, defineMechanism } from "firekeeper-core";
import { OpenAICompatibleModel } from "firekeeper-core/adapters/openai";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";
import { SystemClock } from "firekeeper-core/clock";

const time = defineMechanism({
  id: "time",
  mount: ({ clock }) => ({
    tools: [{
      name: "utc_now", turnKinds: ["chat"],
      description: "读取当前 UTC 时间。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() { return { content: new Date(clock.now()).toISOString() }; },
    }],
  }),
});
const model = new OpenAICompatibleModel({
  apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL,
  baseURL: process.env.OPENAI_BASE_URL,
});
const store = new SqliteStore(":memory:");
const agent = createAgent({
  locale: "zh-CN", system: "回答时间问题前，务必调用 utc_now。",
  mechanisms: [time], turnKinds: { chat: {} },
}, { model, store, clock: new SystemClock() });
try {
  const turn = agent.dispatch({
    id: crypto.randomUUID(), by: "user", source: "cli", conversation: "demo",
    turnKind: "chat", input: { text: "现在几点了？" }, reply: { to: "inline" },
  }, { stream: false });
  const result = await turn.outcome;
  console.log(result.kind === "spoke" ? result.text : result);
} finally {
  try { await agent.close(); } finally { store.close(); }
}
```

## 核心概念

| 组成 | 宿主如何使用 |
| --- | --- |
| 清单（manifest） | 注册回合类型和机制。`system` 默认放在系统提示词最前面，也可以在 `layout.system` 中指定 `"system"` 的位置。 |
| 机制 | 从 `mount` 同步返回工具、门控钩子、上下文槽和导出接口。执行有副作用的操作前先校验工具参数。 |
| 接口（plugs） | 注入模型、存储和时钟，通过 `onWarning` 处理带错误码的警告。每个 SQLite 文件只运行一个活跃实例。 |
| 回合 | 提交事件，按需消费流并等待结果。因工具轮数达到上限而强制收尾时，结果会带上 `roundLimitReached: true`。 |
| 时间线 | 查阅历史、分叉会话和压缩早期回合。卸载机制后，内核仍会沿用已保存的消息读取规则。 |

**从旧版升级到 0.3.0 时，请在清单中设置 `locale: "zh-CN"` 来保留中文内置提示词、工具回执和压缩指令。**
默认语言已改为英文。声明中含有未知字段会报错，编辑历史时会联动删除关联上下文并检查工具调用与结果是否完整。
工具类型变更等兼容性细节见[更新日志](CHANGELOG.md)。

**从 0.3.1 起**，改写工具参数时须显式调用 `next(args)`。在 `aroundTool` 门控钩子中原地修改
`call.args` 后调用 `next()` 会导致整个回合失败。在 `confirm()` 中修改参数只会导致本次工具调用失败。

## 继续阅读

- [运行时参考](docs/reference.zh-CN.md)介绍安装、TypeScript、模型网关、图片预算、用量统计和压缩。
- [机制指南（英文）](docs/mechanisms.md)介绍依赖、提示词覆盖、审批、上下文、定时器和投递。
- 在源码目录依次运行 `npm install`、`npm run typecheck`、`npm test`、`npm run build` 和 `node tests/package-smoke.mjs`。测试无需密钥。

[Apache-2.0](LICENSE) · [NOTICE](NOTICE)
