export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  // 参数不是合法 JSON 时由适配器标出，核不执行工具，把错误交回模型修正。
  invalidArgs?: { raw: string; error: string };
}

// 切片 25：纯文字仍是字符串；带图片或附件时是内容块数组。
export interface TextPart { type: "text"; text: string; note?: string }
export interface ImagePart {
  type: "image";
  // 用户附件只收 png / jpeg / webp；工具交回的非法类型原样记下，供说明文案用。
  mediaType: string;
  // 纯 base64，不带 data: 前缀；unsent 为 invalid / too-large 时省略。
  data?: string;
  // 省略 data 时记 base64 长度。
  bytes?: number;
  // 只由核写入：本回合没有交给模型。
  unsent?: UnsentReason;
}
export type ContentPart = TextPart | ImagePart;
export type MessageContent = string | ContentPart[];
export type UnsentReason = "no-vision" | "invalid" | "too-large";
// index 是该图在所在消息里的序号，从 1 起。
export interface UnsentImage { source: "user" | "tool"; toolCallId?: string; index: number; reason: UnsentReason }

export interface Message {
  role: "user" | "assistant" | "tool";
  content: MessageContent;
  reasoningContent?: string;
  modelSignatures?: ModelSignatures;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  // 与 Hearth 三态同义：省略为自动，false 为留，true 为卸；本片只写 false。发给端口前去掉。
  elided?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens?: number;
}

// 适配器只在相同请求范围内回送，核将它与生成它的 assistant 行一起保存。
export interface ModelSignatures {
  scope: string;
  text?: string;
  toolCalls?: readonly { id: string; value: string; argumentsJson: string }[];
}

type ModelMetadata = { type: "metadata"; model: string; usage?: ModelUsage };

export type ModelChunk =
  | { type: "content" | "reasoning"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | (ModelMetadata & {
      modelSignatures?: ModelSignatures;
      // 核在校验输出时消费，公开 metadata 不携带诊断。
      responseDiagnostic?: { details: Readonly<ModelErrorDetails>; abnormal?: true };
    });

// 由装配显式声明，核不按模型名猜；省略视为不能看图。
export interface ModelCapabilities { vision?: boolean }

export interface ContextSource {
  id: string;
  area: "system" | "prefix" | "suffix" | "reading";
  start: number;
  end: number;
  group?: string;
  message?: number;
  // 仅供发送边界核对投影位置，不写入来源目录。
  sample?: string;
}

export interface ContextAttempt {
  conversation: string;
  eventId: string;
  anchor: string;
  requestId: string;
  round: number;
  attempt: number;
  target: "primary" | "fallback";
  system?: string;
  current: number;
  sources: readonly ContextSource[];
}

export interface TransportObserver {
  preparing(): void;
  submit(body: string | undefined, credential: string): void;
  response(): void;
  model(name: string): void;
}

export interface ModelPort {
  readonly capabilities?: ModelCapabilities;
  readonly diagnosticSelection?: Readonly<ModelSelectionDiagnostic>;
  stream(request: {
    messages: Message[];
    system?: string;
    // system 里允许切缓存块的位置（字符下标，升序）；自动前缀缓存的适配器不用它。
    cacheBreaks?: number[];
    tools?: ToolSpec[];
    signal?: AbortSignal;
    // 给端口选路由用；适配器不把它写进服务商请求。
    readonly turnKind?: string;
    readonly transportObserver?: TransportObserver;
    // 服务端可能在流失败前已报告累计用量，不能等到成功 metadata 才记录。
    readonly reportUsage?: (usage: ModelUsage, model: string) => void;
  }): AsyncIterable<ModelChunk>;
}

export interface ModelRetryPolicy {
  primaryAttempts?: 1 | 2;
  fallbackAttempts?: 0 | 1;
  retryDelayMs?: number;
  maxWaitMs?: number;
}

export type ModelErrorKind = "network" | "timeout" | "rate-limit" | "server" | "interrupted"
  | "auth" | "quota" | "request" | "response" | "unknown";

export interface ModelDiagnostic {
  provider?: "gemini" | "deepseek" | "openai-compatible";
  model?: string;
  httpStatus?: number;
  providerCode?: string | number;
  providerStatus?: string;
  message?: string;
  providerRequestId?: string;
  finishReason?: string;
  blockReason?: string;
  empty?: "no-candidates" | "no-content";
  safety?: ReadonlyArray<{ category: string; probability?: string; blocked?: boolean }>;
  localType?: "network" | "dns" | "tls" | "request-timeout" | "first-progress-timeout"
    | "stream-idle-timeout" | "stream-interrupted" | "invalid-response" | "unknown";
}

export interface ModelErrorDetails {
  kind: ModelErrorKind;
  status?: number;
  code?: string;
  retryAfterMs?: number;
  diagnostic?: Readonly<ModelDiagnostic>;
}

export type ModelRetryDecision =
  | { action: "retry" | "fallback"; nextAttempt: number; delayMs: number }
  | { action: "stop"; reason: "disabled" | "non-retryable" | "output-started" | "attempts-exhausted" | "wait-budget" };

export interface ModelResponseDiagnosticInfo {
  eventId: string;
  conversation: string;
  requestId: string;
  purpose: "turn" | "compress";
  attempt: number;
  target: "primary" | "fallback";
  details: Readonly<ModelErrorDetails>;
  turnKind?: string;
}

export interface ModelErrorInfo extends ModelResponseDiagnosticInfo {
  error: unknown;
  outputStarted: boolean;
  decision: ModelRetryDecision;
}

export interface ModelAttemptInfo extends Omit<ModelResponseDiagnosticInfo, "details"> {
  auxiliary: boolean;
  status: "succeeded" | "failed" | "cancelled";
  model?: string;
  usage: Readonly<ModelUsage> | null;
  finishReason?: "length";
}

export interface Clock {
  now(): number;
  // 到 at（毫秒时刻）调一次 fire；at 不晚于现在就尽快调。交回的函数取消它，重复调没有副作用。
  // 进行中的请求可以要求等待期间保持进程存活；自定义时钟可忽略此选项。
  setTimer(at: number, fire: () => void, options?: { keepAlive?: boolean }): () => void;
}

// 机制看到的时间：只读，日历按清单的时区算。
export interface TimeView {
  now(): number;
  readonly timezone: string;
  // 本 agent 时区的日历日 "YYYY-MM-DD"。
  dayKey(at?: number): string;
  // 5 段 cron 在 from 之后（不含 from）的下一次；表达式不合法抛错。
  nextCron(expression: string, from?: number): number | undefined;
}

export type TimerSchedule =
  // 一次性，跑完删掉。
  | { at: number }
  // 间隔，毫秒。
  | { every: number }
  // 按清单时区。
  | { cron: string };

// 只在启动、重新生效时发现已过期才看；默认 at 补、every / cron 跳过。
export type TimerMissed = "skip" | { catchUp: true; withinMs?: number };

export interface TimerSpec {
  // 本机制内唯一；同 key 再 set 就是替换。
  key: string;
  // 本机制登记的处理函数 id。
  handler: string;
  schedule: TimerSchedule;
  // 必须能编码成 JSON，原样交给处理函数。
  payload?: unknown;
  missed?: TimerMissed;
}

export interface TimerInfo {
  owner: string;
  key: string;
  handler: string;
  schedule: TimerSchedule;
  payload?: unknown;
  missed: TimerMissed;
  nextAt: number;
  lastRunAt?: number;
  // 调度运行、机制生效、处理函数在，且当前版本未因完成状态失败而暂停。
  active: boolean;
}

export interface TimerHandle {
  // 装配完成之后才能调；只能动本机制的定时器。
  set(spec: TimerSpec): TimerInfo;
  get(key: string): TimerInfo | undefined;
  list(): TimerInfo[];
  cancel(key: string): void;
  // 外层存储事务回滚后，按已提交的行重新挂钟，保留 nextAt 和调度错误。
  rearm(): void;
}

export interface TimerRunContext {
  prompts: PromptResolver;
  key: string;
  payload?: unknown;
  // 本该到点的时刻。
  scheduledAt: number;
  // 现在比它晚了多少毫秒。
  late: number;
  time: TimeView;
  dispatch(event: TurnEvent, options?: DispatchOptions): TurnHandle;
  // 复用 agent 的投递入口；关闭开始后返回拒绝的 Promise。
  delivery: { post(item: DeliveryPost): Promise<Delivered> };
  // agent.close() 时触发。
  signal: AbortSignal;
}

export interface TimerHandlerDeclaration {
  // 以 `<机制 id>.` 开头。
  id: string;
  run(ctx: TimerRunContext): void | Promise<void>;
}

// 存储插头里的一行；schedule、payload、missed 是 JSON 文本，校验和编码在核里做。
export interface TimerRow {
  owner: string;
  key: string;
  handler: string;
  schedule: string;
  payload?: string;
  missed: string;
  nextAt: number;
  lastRunAt?: number;
  // set 一次加一：处理函数改过自己这一条时，核跑完不覆盖。
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type SqlValue = string | number | bigint | Buffer | null;
export type SqlRow = Record<string, SqlValue>;

// 第一阶段只有 SQLite：同步，和 better-sqlite3 对齐。
export interface SqlHandle {
  exec(sql: string): void;
  run(sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number | bigint };
  get(sql: string, ...params: SqlValue[]): SqlRow | undefined;
  all(sql: string, ...params: SqlValue[]): SqlRow[];
  // 嵌套调用走 savepoint。
  transaction<T>(fn: () => T): T;
}

export interface SchemaObject {
  type: "table" | "index" | "trigger" | "view";
  name: string;
  // 所属的表；索引、触发器归到它挂的表。
  table: string;
  sql: string | null;
}

export type KvSpace = "agent" | "session" | "secret";
export interface KvAddress { owner: string; key: string; conversation?: string }

export interface Speaker {
  id: string;
  name?: string;
  previousName?: string;
}

export interface MessageOrigin {
  by: "user" | "self" | "system";
  source: string;
  // 引起它的事件 id；回合外的写入可以没有。
  event?: string;
  speaker?: Speaker;
}

export interface MessageRow {
  kind: string;
  // Message 的 JSON；种类自己的字段在其中的 data 里。
  payload: string;
  origin?: MessageOrigin;
  onceKey?: string;
  // 不写 = 用 insertMessages 的 at；fork 复制行时保留原时间。
  createdAt?: number;
}

export interface StoredRow extends MessageRow {
  id: number;
  conversation: string;
  createdAt: number;
}

export interface AcceptedInputRef {
  id: string;
  conversation: string;
  messageId: number;
  acceptedAt: number;
}

export interface AcceptedInputState {
  lastEventId: string;
  state: "active" | "spoke" | "silent" | "failed";
  failureReason?: FailureReason;
  toolPipelineStarted: boolean;
}

export interface AcceptedInputRow extends AcceptedInputRef, AcceptedInputState {
  source: string;
  turnKind: string;
  inputDigest: string;
}

export interface ConversationRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  forkFrom?: string;
  forkAt?: number;
}

export interface MessageFilter {
  // 只要 id ≥ from 的行；压缩后载入历史从切点开始。
  from?: number;
  kinds?: string[];
  excludeKinds?: string[];
  limit?: number;
  before?: number;
  after?: number;
}

export interface AgentStore {
  getAgentId(): string;
  ensureConversation(id: string, at: number): void;
  hasConversation(id: string): boolean;
  conversation(id: string): ConversationRow | undefined;
  // 当前agent的全部会话，createdAt升序，同值按id二进制升序；包含fork与临时会话。
  listConversations(): ConversationRow[];
  // id 已存在就抛错。
  createConversation(row: ConversationRow): void;
  // 消息、摘要、留痕、session KV 随外键级联。
  deleteConversation(id: string): void;
  // 一个事务，同时更新会话的 updated_at；交回新行的 id。
  insertMessages(conversation: string, rows: MessageRow[], at: number): number[];
  // 过滤在 LIMIT 之前；按 id 正序交回。有 after 时从锚点向新端取 N 条，否则取最近 N 条。
  listMessages(conversation: string, filter?: MessageFilter): StoredRow[];
  messagesByIds(conversation: string, ids: number[]): StoredRow[];
  messageByOnceKey(onceKey: string): StoredRow | undefined;
  // id 最大的那一行；不写 conversation = 全库，也就是这个 agent 的所有会话。kinds 为空交回 undefined。
  latestMessage(filter: { conversation?: string; kinds: string[] }): StoredRow | undefined;
  updateKind(conversation: string, ids: number[], kind: string): void;
  acceptedInput(conversation: string, id: string): AcceptedInputRow | undefined;
  insertAcceptedInput(row: AcceptedInputRow): void;
  updateAcceptedInput(conversation: string, id: string, state: AcceptedInputState): void;
  updateMessagePayload(conversation: string, id: number, payload: string): void;
  deleteMessages(conversation: string, ids?: readonly number[]): void;
  expireRetryForMessage(conversation: string, id: number): void;

  readonly sql: SqlHandle;
  // 核自己的表，机制不能声明、不能动。
  readonly kernelTables: readonly string[];
  // 表归属校验用；sqlite_* 内部对象不交回。
  schemaObjects(): SchemaObject[];
  appliedMigrations(owner: string): string[];
  recordMigration(owner: string, id: string): void;

  // 值已是 JSON 文本（secret 为原文），校验和编码在核里做。
  readKv(space: KvSpace, at: KvAddress): string | undefined;
  writeKv(space: KvSpace, at: KvAddress, value: string, now: number): void;
  deleteKv(space: KvSpace, at: KvAddress): void;
  kvConversations(owner: string, key: string): string[];

  // 工具放行表，核独有。
  listToolPermits(): ToolPermit[];
  // 已有就不动。
  addToolPermit(permit: ToolPermit): void;
  removeToolPermit(tool: string, key: string): void;

  // 压缩摘要，核独有；覆盖前把现行那一行归档进 summary_revisions。
  loadSummary(conversation: string): ConversationSummary | undefined;
  saveSummary(conversation: string, summary: ConversationSummary): void;
  deleteSummary(conversation: string, revisions: boolean): void;
  loadConversationUsage(conversation: string): ConversationUsage | undefined;
  saveConversationUsage(conversation: string, usage: ConversationUsage | undefined): void;
  startAuxiliaryExecution(row: AuxiliaryExecutionStart): number;
  finishAuxiliaryExecution(id: number, state: "returned" | "failed", result: unknown, at: number): void;
  listAuxiliaryExecutions(conversation: string, options: { limit: number; before?: number }): AuxiliaryExecution[];

  // 定时器表，核独有；主键（owner，key）。
  listTimers(): TimerRow[];
  timer(owner: string, key: string): TimerRow | undefined;
  // 已有就整行替换。
  putTimer(row: TimerRow): void;
  deleteTimer(owner: string, key: string): void;

  close(): void;
}

export interface Migration {
  // 本机制内唯一，如 "001"。
  id: string;
  // 函数而不是 SQL 字符串：数据迁移也要能写。
  up(sql: SqlHandle): void;
}

export interface KvKeyDeclaration {
  category: "config" | "state" | "secret";
  // secret 只能是 agent。
  scope: "agent" | "session";
}

export interface MechanismStorage {
  // 本机制拥有的表，全局唯一。
  tables?: string[];
  // 顺序即执行顺序，只能在末尾追加。
  migrations?: Migration[];
  keys?: Record<string, KvKeyDeclaration>;
}

export interface KvHandle {
  get(key: string, conversation?: string): unknown;
  set(key: string, value: unknown, conversation?: string): void;
  delete(key: string, conversation?: string): void;
  // 只用于 session 键：哪些会话存了这个键。
  conversations(key: string): string[];
}

export interface SecretHandle {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
}

export interface MechanismStorageHandle {
  sql: SqlHandle;
  // 只认本机制声明的 config / state 键。
  kv: KvHandle;
  // 只认本机制声明的 secret 键。
  secrets: SecretHandle;
}

export interface PromptEntry {
  key: string;
  title: string;
  purpose: string;
  level: "green" | "yellow" | "red";
  placeholders: string[];
  default: string;
}

export interface PromptResolver {
  has(key: string): boolean;
  get(key: string, variables?: Record<string, string | number>): string;
}

export interface ToolContext {
  agentId: string;
  conversation: string;
  readonly acceptedInput?: Readonly<AcceptedInputRef>;
  // 允许提交且输入已接纳时可以登记同库同步写入，只有本次调用和整条主回复都成功才提交。
  onSpokeCommit?(write: (sql: SqlHandle) => undefined): void;
  // 同一个工具在不同回合里可以有不同做法。
  turnKind: string;
  clock: Clock;
  prompts: PromptResolver;
  signal?: AbortSignal;
  // 只在普通工具的 execute 期间可用；节点仍受当前回合的工具投影及限额约束。
  runAuxiliary?(request: ToolAuxiliaryRequest): Promise<ToolAuxiliaryResult>;
  // 拷贝本回合到这次调用为止的视图，交回新会话；只能在 execute 期间调。
  // 不进本会话的队列：在工具里调 agent.conversations.fork 分自己所在的会话会等自己跑完，死锁。
  fork(options?: { id?: string }): ConversationInfo;
}

export interface ConversationInfo {
  id: string;
  createdAt: number;
  updatedAt: number;
  // 只作记录：从哪个会话分出、当时那边最后一条已落库的行。分支不再读父会话。
  fork?: { from: string; at?: number };
}

export interface ToolEndRecord {
  kind: string;
  content: string;
  data?: unknown;
  includeReasoning?: true;
}

export interface ToolResult {
  // 块数组里的图片在工具管线之后校验，不合法的只标未送达。
  content: MessageContent;
  // 当轮视觉预览按顺序使用剩余额度；调用方显式 keep 时整组参与保留。
  currentTurnImages?: { type: "image"; mediaType: string; data: string }[];
  isError?: boolean;
  // 标“留”：图片不受 images.tool 策略影响，启用offload时正文也保留；落库为 elided: false。
  keep?: true;
  // 结束这一轮：带出这次调用的那一轮工具调用整轮不落，同批后面的调用不再执行。
  end?: {
    kind: "silent";
    reason?: string;
    // 核只复制普通 JSON 对象；形状由发起方定义。
    next?: Readonly<Record<string, unknown>>;
    // 留痕一行，种类必须归工具所在机制；caller 回合不落。
    record?: ToolEndRecord;
  };
}

export interface ToolAction {
  // 这个动作的一行说明，不带占位符。
  descriptionKey: string;
  // 只给这个动作用的参数；没有开放的动作用到时，从参数表里去掉。
  params?: string[];
}

export interface ToolConfirmation {
  // 给人看的一句话。
  describe: string;
  // 「总是允许」的粒度；不写只能单次放行。
  grantKey?: string;
}

export interface ToolDefinition {
  name: string;
  // 取回类工具的内容仅在当前回合可用，禁止自动添加 keep 参数。
  disableKeepParameter?: true;
  // 有 actions 时文案必须恰好有 {{actions}} 一个占位符，核按开放的动作逐行填进去。
  descriptionKey: string;
  // 普通工具在生成启动投影时用这些值填充文案。
  descriptionVariables?: Readonly<Record<string, string | number>>;
  parameters: Record<string, unknown>;
  // 默认出现在哪些回合种类；空数组 = 只供借用。
  turnKinds: string[];
  // 需要原入口的工具只参加普通回合，在入口快照上收窄投影。
  available?(event: TurnEventView): boolean;
  // 门面工具的动作；有它时 parameters.properties 里必须有 action。
  actions?: Record<string, ToolAction>;
  // 不写 = 不用确认；交回 undefined = 这次不用确认。
  confirm?(args: unknown): ToolConfirmation | undefined;
  execute(args: unknown, context: ToolContext): Promise<ToolResult>;
}

export interface ToolGrant {
  // 任何机制登记的工具都行。
  tool: string;
  // 门面工具的动作子集；不写 = 全部动作。
  actions?: string[];
  // 本回合最多执行几次。
  limit?: number;
}

export interface TurnKindDeclaration {
  // 用户 inline 输入接纳后，允许工具登记主回复事务写入。默认仅 chat 开启。
  allowSpokeCommit?: boolean;
  // 允许用户 inline 回合动态选择备用端口。默认 chat 和 group-chat 开启。
  allowDynamicFallback?: boolean;
  // 只放行 caller 的空回复。
  allowEmptyReply?: true;
  // 显式选择已登记的历史窗口视图；不选择时保持原读法。
  modelView?: string;
  // 借用，或收窄默认就有的工具。
  tools?: ToolGrant[];
  // 覆盖清单顶层的 maxToolRounds。
  maxToolRounds?: number;
  // 不写 = 空布局：没有 system，只有历史和本轮输入。
  layout?: LayoutDeclaration;
}

export interface ToolPermit { tool: string; key: string; grantedAt: number }

export interface ConfirmRequest {
  // `${事件 id}:${调用 id}`
  id: string;
  conversation: string;
  tool: string;
  describe: string;
  grantKey?: string;
  // 工具内辅助执行没有普通工具流，确认器用有效参数的快照预览。
  call?: Readonly<ToolCallView>;
  // 回合被打断时确认器应当马上交回 interrupted。
  signal?: AbortSignal;
}
export type ConfirmDecision = "once" | "always" | "deny" | "timeout" | "interrupted" | "undelivered";
export type ToolConfirmer = (request: ConfirmRequest) => Promise<ConfirmDecision>;

export interface ToolCallView { id: string; name: string; args: unknown }

export type MessageAuthor = "user" | "agent" | "system";

// wrap 的文案只能有 {{content}} 一个占位符。
export type ModelReading =
  | { as: "raw" }
  | { as: "wrap"; promptKey: string }
  | { as: "exclude" }
  | AppendToUserReading;

export interface ModelViewItem {
  kind: string;
  message: Message;
  speaker?: Speaker;
}

export interface ModelViewPatch {
  content?: MessageContent;
  omitReasoning?: true;
}

export interface ModelViewDeclaration {
  id: string;
  // 纯同步、无IO：每条消息返回一个补丁，只改正文或去掉推理，不改变协议和图片序列。
  project(input: {
    messages: readonly ModelViewItem[];
    prompts: PromptResolver;
  }): readonly ModelViewPatch[];
}

export interface AppendToUserReading {
  as: "appendToUser";
  render(entries: readonly TimelineEntry[], prompts: PromptResolver): string;
}

export interface InputContextInput {
  event: TurnEventView;
  acceptedInput: Readonly<AcceptedInputRef>;
  visible: readonly TimelineEntry[];
  prompts: PromptResolver;
  clock: Clock;
  signal?: AbortSignal;
}

export interface InputContextItem {
  kind: string;
  content: string;
  data?: unknown;
}

export interface InputContextDeclaration {
  id: string;
  turnKinds: string[];
  resolve(input: InputContextInput): InputContextItem[] | Promise<InputContextItem[]>;
  committed?(input: {
    acceptedInput: Readonly<AcceptedInputRef>;
    inserted: readonly TimelineEntry[];
  }): void | Promise<void>;
}

export interface MessageKindDeclaration {
  // 以 `<机制 id>.` 开头；user / assistant / tool 归核。
  id: string;
  author: MessageAuthor;
  // 给模型时当谁说的；tool 只归核。
  role: "user" | "assistant";
  // agent 看没看见，默认 true；false 时给模型看固定为排除。
  seen?: boolean;
  // 默认 raw。
  model?: ModelReading;
  // 目标的 role 必须相同。
  becomes?: string[];
}

export interface TimelineEntry {
  id: number;
  conversation: string;
  kind: string;
  message: Message;
  data?: unknown;
  // kernel/003 之前的行没有。
  origin?: MessageOrigin;
  onceKey?: string;
  // 用户行随消息持久化的前后缀；message.content 仍是原文。
  prefix?: string;
  suffix?: string;
  createdAt: number;
}

export interface TimelineWrite {
  kind: string;
  // 块数组只给 role 为 user、读法为 raw 的种类。
  content: MessageContent;
  // 仅assistant角色允许；保存在既有payload中。
  reasoningContent?: string;
  data?: unknown;
  origin: MessageOrigin;
  // 全库唯一：同一个键最多落一次。
  onceKey?: string;
}

// duplicate 是已有那一行的 id。
export type AppendResult = { id: number } | { duplicate: number };

export interface TimelineListOptions {
  kinds?: string[];
  excludeKinds?: string[];
  // 过滤之后取最近 N 条，按 id 正序交回。
  limit?: number;
  // 只要 id 小于它的，用于翻页。
  before?: number;
  // 取 id 大于它的最早 limit 条，按 id 正序交回。
  after?: number;
}

export interface TimelineReader {
  get(conversation: string, messageId: number): TimelineEntry | undefined;
  list(conversation: string, options?: TimelineListOptions): TimelineEntry[];
  // 全库按 onceKey 找；发起方在发事件之前自己查送达过没有。
  byOnceKey(onceKey: string): TimelineEntry | undefined;
}

export interface TimelineHandle extends TimelineReader {
  append(conversation: string, entry: TimelineWrite): AppendResult;
  // 一批行一起转到 to；有一行不合法就整批不动。
  transition(conversation: string, ids: number[], to: string): void;
}

export interface MountContext {
  summaries: SummaryReader;
  // mount 期间只能保存引用，装配完成后才能解析文案。
  prompts: PromptResolver;
  agentId: string;
  clock: Clock;
  storage: MechanismStorageHandle;
  // mount 期间只能读，写要等装配完成。
  timeline: TimelineHandle;
  // 只能 post 本机制的 oneShot 槽，装配完成之后才能用；content 为 undefined 就是撤掉。
  slots: { post(conversation: string, slot: string, content: string | undefined): void };
  // 只能读 needs 里声明过的机制；类型从传入的机制推出。
  use<E>(mechanism: Mechanism<E>): E;
  time: TimeView;
  // 装配完成之后才能用。
  timers: TimerHandle;
}

// 钩子看得到信封，改不了。
export type TurnEventView = Readonly<Omit<TurnEvent, "signal">>;

export type GateResult =
  | undefined
  | { pass: true }
  // 用户输入按这个种类落时间线；种类归 gate 所在机制、role 为 user。
  | { block: "queued"; kind: string }
  | { block: "dropped" };

export interface CompressConfig {
  automatic?: boolean;
  // 本会话上次模型请求报的 inputTokens 超过它就压缩。
  thresholdTokens: number;
  // 默认 6。
  keepRecentTurns?: number;
  // 默认做法的摘要字数上限，默认 4000。
  maxSummaryChars?: number;
}

// 生效的配置：清单默认值叠上外层改过的值。
export interface CompressSettings { thresholdTokens: number; keepRecentTurns: number; maxSummaryChars: number; automatic: boolean }

export interface ConversationUsage extends ModelUsage { updatedAt: number }
export interface AuxiliaryExecutionStart {
  conversation: string;
  operationId: string;
  requestId: string;
  ordinal: number;
  callId: string;
  toolName: string;
  args: unknown;
  startedAt: number;
}
export interface AuxiliaryExecution extends AuxiliaryExecutionStart {
  id: number;
  state: "started" | "returned" | "failed";
  result?: unknown;
  finishedAt?: number;
}
export interface AuxiliaryRequest {
  turnKind: string;
  system?: string;
  messages: Message[];
  tools: readonly string[];
  maxToolRounds?: number;
  // 辅助回合专用的已登记收尾文案；不改变普通回合的默认提示。
  roundsExhaustedKey?: string;
}
export interface AuxiliaryResult {
  kind: "spoke" | "silent";
  content: string;
  reasoning?: string;
  model: string;
  usage?: ModelUsage;
}
export interface ToolAuxiliaryRequest extends Omit<AuxiliaryRequest, "turnKind"> {
  confirmation: "inherit" | "unattended";
  signal?: AbortSignal;
}
export type ToolAuxiliaryBlockReason = Exclude<ConfirmDecision, "once" | "always"> | "unattended" | "invalid";
export type ToolAuxiliaryResult = AuxiliaryResult | {
  kind: "confirmation-blocked";
  tool: string;
  reason: ToolAuxiliaryBlockReason;
};
export interface SummaryReader { get(conversation: string): Readonly<ConversationSummary> | undefined }
export interface SummaryLifecycle {
  fork?(ctx: { from: string; to: string; source: Readonly<ConversationSummary>; target: Readonly<ConversationSummary> }): void;
  invalidate?(conversation: string, revisions: boolean): void;
}
export interface CompressNowOptions {
  signal?: AbortSignal;
  onProgress?: (phase: "start" | "end", ok?: boolean) => void;
}
export interface CompressNowResult {
  ok: boolean;
  reason?: "not-configured" | "nothing-to-compress" | "failed";
  usage?: ModelUsage;
}

export interface ConversationSummary {
  // 摘要覆盖 id 小于它的行；载入历史从这一行开始。
  upto: number;
  content: string;
  updatedAt: number;
}

export interface CompressContext {
  settings: Readonly<CompressSettings>;
  run(request: AuxiliaryRequest): Promise<AuxiliaryResult>;
  // 与slice一一对应，content按offload及wrap/附件读法投影；entry仍是原文，不含前后缀。
  material: { entry: TimelineEntry; speaker: MessageAuthor | "tool"; content: string }[];
  conversation: string;
  previous?: ConversationSummary;
  // 这次要折叠的行，原文，按 id 正序；给模型看时排除的种类不在里面。
  slice: TimelineEntry[];
  upto: number;
  prompts: PromptResolver;
  clock: Clock;
  signal?: AbortSignal;
  // 不带工具调一次模型，读完流交回文本；用量计进本回合。
  complete(request: { system?: string; messages: Message[] }): Promise<{ content: string; reasoning?: string; model: string }>;
}

export interface CompressObserveContext {
  conversation: string;
  summary: ConversationSummary;
  previous?: ConversationSummary;
  signal?: AbortSignal;
  complete: CompressContext["complete"];
  run: CompressContext["run"];
  // 只有main同owner的observe有此能力，调用结束后失效。
  replaceSummary?: (next: CompressCommit & { content: string }) => void;
}

// 在写摘要的同一事务里执行：同步，只写本机制的存储。
export interface CompressCommit { commit?(): void }
export type CompressBeforeResult = undefined | { cancel: true } | CompressCommit;
export type CompressMainResult = CompressCommit & { content: string };

// id 以 `<机制 id>.` 开头。回合钩子必须列出 turnKinds，模型观察可省略。
export type HookDeclaration =
  // 模型观察同步触发，不等待 Promise。省略 turnKinds 时也接收没有回合种类的压缩请求。
  | { id: string; at: "onModelAttempt"; kind: "observe"; turnKinds?: string[];
      run(info: Readonly<ModelAttemptInfo>): void | Promise<void> }
  | { id: string; at: "onModelError"; kind: "observe"; turnKinds?: string[];
      run(info: Readonly<Omit<ModelErrorInfo, "error">>): void | Promise<void> }
  // deliver 和 delivery.post 落地后依次等待。后者没有回合种类。
  | { id: string; at: "onDelivered"; kind: "observe";
      run(message: Readonly<DeliveredMessage>): void | Promise<void> }
  | { id: string; at: "beforeTurn"; kind: "gate"; turnKinds: string[];
      run(ctx: { event: TurnEventView; signal?: AbortSignal }): GateResult | Promise<GateResult> }
  // 包住一次调用：不调 next 就是拦下；next(新参数) 是改参数；改返回值是改结果（不能改 end）。
  | { id: string; at: "aroundTool"; kind: "gate"; turnKinds: string[];
      run(ctx: { event: TurnEventView; call: ToolCallView; signal?: AbortSignal; next(args?: unknown): Promise<ToolResult> }): ToolResult | Promise<ToolResult> }
  // 每次调用都跑；ran 表示 execute 有没有真的跑。
  | { id: string; at: "aroundTool"; kind: "observe"; turnKinds: string[];
      run(ctx: { event: TurnEventView; call: ToolCallView; result: ToolResult; ran: boolean }): void | Promise<void> }
  | { id: string; at: "afterTurn"; kind: "observe"; turnKinds: string[];
      run(ctx: { event: TurnEventView; outcome: TurnOutcome; messages: Message[] }): void | Promise<void> }
  // 不是回合，不声明 turnKinds。
  | { id: string; at: "onSessionLoad"; kind: "observe";
      run(ctx: { conversation: string; created: boolean }): void | Promise<void> }
  // 压缩属于会话，三段都不声明 turnKinds。前段：交回 { cancel: true } 或抛错就放弃这次压缩。
  | { id: string; at: "onCompress"; kind: "gate"; stage: "before";
      run(ctx: CompressContext): CompressBeforeResult | Promise<CompressBeforeResult> }
  // 主段：全 agent 最多一个，有它就不跑核的默认做法；不列进 gateOrder。
  | { id: string; at: "onCompress"; kind: "gate"; stage: "main";
      run(ctx: CompressContext): CompressMainResult | Promise<CompressMainResult> }
  // 后段：摘要落库之后。
  | { id: string; at: "onCompress"; kind: "observe";
      run(ctx: CompressObserveContext): void | Promise<void> };

export interface Mounted<E> {
  onClose?(): void | Promise<void>;
  beforeConversationRemove?(conversation: string): void | Promise<void>;
  afterConversationRemove?(conversation: string): void | Promise<void>;
  modelViews?: ModelViewDeclaration[];
  inputContext?: InputContextDeclaration[];
  summaryLifecycle?: SummaryLifecycle;
  tools?: ToolDefinition[];
  prompts?: PromptEntry[];
  messageKinds?: MessageKindDeclaration[];
  hooks?: HookDeclaration[];
  slots?: SlotDeclaration[];
  timerHandlers?: TimerHandlerDeclaration[];
  exports?: E;
}

export type SlotRefresh =
  // 冻结快照：本实例里这个会话第一次装配时取，之后冻结。
  | { mode: "snapshot" }
  | { mode: "perTurn" }
  // 随消息持久化：渲染一次，跟本轮用户输入行一起落。
  | { mode: "persisted" }
  // 基线同快照节奏进 system；变了在当轮前缀追加一次。
  | { mode: "baselineDelta" }
  // 距这个会话上一行 ≥ gapMs 才取。
  | { mode: "reentry"; gapMs: number }
  // 机制 post 一条，下一次装配取出，落地后清。
  | { mode: "oneShot" };

export interface SlotInput {
  conversation: string;
  turnKind: string;
  // gate 留给本回合的内容按 event.id 取。
  event: TurnEventView;
  prompts: PromptResolver;
  clock: Clock;
  // 只有 reentry 有：距上一行多久。
  gapMs?: number;
  signal?: AbortSignal;
}

export interface SlotDeclaration {
  // 以 `<机制 id>.` 开头，全 agent 唯一；也是账本名和开关名。
  id: string;
  refresh: SlotRefresh;
  // 槽开关的等级；不写 = 所在机制运行开关的等级，机制没有开关时为 green。
  switchLevel?: SwitchLevel;
  // oneShot 不写；其余必须写。交回 undefined 或空白 = 这一轮没有内容。
  // 单次装配内跨区域复用第一次成功结果（含空），保证基线与增量一致；失败不缓存，后续区域仍可重试。
  provide?(input: SlotInput): string | undefined | Promise<string | undefined>;
}

export interface CacheBreak { readonly cacheBreak: true }

export interface SlotGroupDeclaration {
  group: string;
  slots: string[];
  open?: string;
  close?: string;
  leadKey?: string;
  separator?: string;
}
export type LayoutItem = string | SlotGroupDeclaration;

export interface LayoutDeclaration {
  // 以另一类回合的布局为底；写了的区域整个替换，没写的照底。
  extends?: string;
  system?: (LayoutItem | CacheBreak)[];
  // 本轮用户输入之前、之后。
  prefix?: LayoutItem[];
  suffix?: LayoutItem[];
}

export interface ContextLedgerRow {
  slot: string;
  group?: string;
  area: "system" | "prefix" | "suffix";
  refresh: SlotRefresh["mode"];
  // notDue：没到再入间隔，或没有 post；disabled：槽或所在机制关着，没有调 provide。
  result: "included" | "empty" | "unchanged" | "notDue" | "error" | "disabled";
  chars?: number;
}

export interface ContextLedgerEntry {
  at: number;
  event: string;
  turnKind: string;
  rows: ContextLedgerRow[];
  systemChars: number;
  // 发给模型的消息条数（历史 + 本轮）。
  messages: number;
}

export type SwitchLevel = "green" | "yellow" | "red";

// 运行开关：热生效，数据保留；关 red 级要外层确认。
export interface MechanismSwitch { default: boolean; level: SwitchLevel }

export type SwitchTarget = { mechanism: string } | { slot: string };

export interface SwitchState {
  target: SwitchTarget;
  // 没有 = 没有自己的开关（没写 switch 的机制），不能设，只会因 needs 跟着关。
  level?: SwitchLevel;
  default: boolean;
  // 自己的开关：外层设过的值，没设过就是默认。
  on: boolean;
  // 实际生效：自己开着，且所在机制、needs 里的机制都生效。
  effective: boolean;
}

export type SwitchResult =
  | { ok: true; changed: SwitchState[] }
  // 这次会让 red 级的目标从生效变成不生效，没带 confirmed：没有写。
  | { ok: false; needsConfirm: SwitchState[] };

export interface Mechanism<E = undefined> {
  readonly id: string;
  readonly needs: Mechanism<unknown>[];
  readonly storage: MechanismStorage;
  // 不写 = 没有运行开关，始终开着（仍跟随 needs）。
  readonly switch?: MechanismSwitch;
  // 只给面板看，不进上下文。
  readonly title?: string;
  readonly description?: string;
  mount(ctx: MountContext): Mounted<E>;
}

export interface AgentManifest {
  // 显式启用正文卸载与keep参数；省略保持旧行为。
  offload?: OffloadConfig;
  modelRetry?: ModelRetryPolicy;
  // 装配与 mount 的顺序。
  mechanisms?: Mechanism<unknown>[];
  // 回合种类登记，键就是 TurnEvent.turnKind；没登记的种类不能 dispatch。
  turnKinds?: Record<string, TurnKindDeclaration>;
  // beforeTurn、aroundTool 和 onCompress 的 before 段 gate 各列一次，aroundTool 由外到内。onCompress 的 main 段不列入。
  gateOrder?: string[];
  maxToolRounds?: number;
  // 不写 = 不压缩；写了的值是配置的默认值，外层经 agent.compress 改。
  compress?: CompressConfig;
  // IANA 时区名；不写 = UTC。
  timezone?: string;
  // 历史图片按来源投影；默认 user 为 all、tool 为 current-turn。
  images?: ImagePolicy;
}

export interface ImagePolicy {
  user?: "all" | "current-turn";
  tool?: "all" | "current-turn";
  // 已经留下的 no-vision 是发送记录。显式选择时可在后续支持图片的请求重新使用原图。
  restoreUserNoVision?: boolean;
  // images-only 按批发送裸图片并把预览扩到 caller 回合。省略时沿现有带标签桥接。
  toolImageBatch?: "labeled" | "images-only";
  // 仅对当轮未要求持久化的工具预览开放 GIF。
  allowGifToolPreview?: boolean;
}

export interface OffloadConfig {
  // 默认500，严格大于才卸载；<=0关闭自动卸载，仍处理keep与显式标记。
  autoMinChars?: number;
}

export interface TurnModelInput {
  by: TurnEvent["by"];
  source: string;
  turnKind: string;
  conversation: string;
  replyTo: Reply["to"];
}

export type TurnMaxRoundsInput = Pick<TurnModelInput, "by" | "turnKind" | "replyTo">;

export interface UserImageOffloadConfig { keepRecentUserTurns: number }

export interface CompressionModelInput {
  conversation: string;
  trigger: "automatic" | "manual";
}

export type AgentOperation =
  | { kind: "turn"; turnKind: string }
  | { kind: "compress" };

export interface ModelSelectionDiagnostic {
  model?: string;
  presetId?: string;
  presetName?: string;
  provider?: string;
}

export type TurnDiagnostic = { eventId: string; conversation: string } & (
  | { phase: "started"; source: string; turnKind: string; parentEventId?: string }
  | { phase: "accepted"; at: number }
  | { phase: "settled"; outcome: TurnOutcome["kind"]; reason?: string; action?: "queued" | "dropped";
      elapsedMs: number }
  | { phase: "model"; purpose: ModelErrorInfo["purpose"]; target: ModelErrorInfo["target"];
      selection?: Readonly<ModelSelectionDiagnostic>; actualModel?: string }
);

export interface AgentPlugs {
  readUserImageOffload?(input: Readonly<TurnModelInput & { tools: readonly string[] }>):
    UserImageOffloadConfig | false | undefined;
  model: ModelPort;
  readMaxToolRounds?(input: Readonly<TurnMaxRoundsInput>): number | undefined;
  readOffloadAutoMinChars?(): number | false | undefined;
  fallbackModel?: ModelPort;
  // 每次逻辑请求读取，覆盖 modelRetry。返回 undefined、抛错或设置损坏时只发一次主请求。
  readModelRetry?(): ModelRetryPolicy | undefined;
  // 允许动态备用且策略开启回退时选一次。返回 undefined、主端口或抛错均禁用本次备用。
  selectFallbackModel?(input: Readonly<TurnModelInput>): ModelPort | undefined;
  // 回合出队后取一次。显式选择主端口时只允许选择器授权的备用端口。
  selectTurnModel?(input: Readonly<TurnModelInput>): ModelPort | undefined;
  selectCompressionModel?(input: Readonly<CompressionModelInput>): ModelPort | undefined;
  onModelError?(info: ModelErrorInfo): void | Promise<void>;
  // 每个 requestId + attempt 一条，包含已计入成功结局的请求。
  onModelAttempt?(info: Readonly<ModelAttemptInfo>): void | Promise<void>;
  onModelResponseDiagnostic?(info: ModelResponseDiagnosticInfo): void | Promise<void>;
  onContextAttempt?(info: ContextAttempt): TransportObserver | undefined;
  onTurnDiagnostic?(info: Readonly<TurnDiagnostic>): void;
  store: AgentStore;
  clock: Clock;
  // 装配层文案和宿主已校验的运行时覆盖。运行时端口只供可动态读取的文案键使用。
  promptOverrides?: Record<string, string>;
  readPromptOverride?(key: string): string | undefined;
  // 出队开始到落地及观察钩子收尾。宿主同步记账，并返回同步释放函数。
  beginOperation?(operation: Readonly<AgentOperation>): () => void;
  // 核没有日志端口：observe 钩子的错交给外层；没配就吞掉，回合照常。
  onHookError?(info: HookErrorInfo): void;
  // deliver 或 delivery.post 落地后先等待宿主，再依次等待机制观察者。出错交给 onHookError，不改结局。
  onDelivered?(message: DeliveredMessage): void | Promise<void>;
}

export type TimerErrorContext = {
  owner: string;
  key: string;
  revision: number;
  scheduledAt: number;
} & (
  | { phase: "handler"; handlerOutcome: "threw" }
  | { phase: "completion"; handlerOutcome: "returned" | "threw"; pausedRevision: number }
);

export interface SchedulerErrorContext {
  phase: "scan" | "arm" | "recover";
  paused: true;
}

export type SchedulerStatus =
  | { state: "running" }
  | { state: "paused"; phase: SchedulerErrorContext["phase"] }
  | { state: "closed" };

export interface HookErrorInfo {
  hook: string;
  // slot 时 hook 是槽 id；onCompress 里不是钩子的错时是 "compress"。
  // delivery 时 hook 是 "onDelivered"。
  // confirmer 时 hook 是工具名。
  // timer 时 hook 是处理函数 id。
  // 机制收尾时 hook 是机制 id。
  at: "afterTurn" | "onSessionLoad" | "aroundTool" | "slot" | "onCompress" | "delivery" | "timer" | "scheduler"
    | "onModelAttempt" | "onModelError" | "onDelivered"
    | "tool" | "confirmer" | "inputContext" | "onClose" | "beforeConversationRemove" | "afterConversationRemove";
  error: unknown;
  // 定时器错误带出运行身份与阶段，调用方不必解析文字或再次读库。
  timer?: TimerErrorContext;
  scheduler?: SchedulerErrorContext;
}

export interface TurnEvent {
  id: string;
  by: "user" | "self" | "system";
  speaker?: Speaker;
  source: string;
  // 非空；核目前只拿它筛钩子。
  turnKind: string;
  conversation: string;
  // attachments 在前、text 在后；空数组视同没有。
  input: { text: string; attachments?: ContentPart[] };
  reply: Reply;
  signal?: AbortSignal;
  // 没有 = 无人值守：要确认的调用不执行。
  confirmer?: ToolConfirmer;
}

export type DeliverGuard =
  | "none"
  // dispatch 那一刻记下全库最近的用户行；落地时有更新的用户行就不发。
  | "since-wake"
  // 本会话在这个时刻之后有用户行就不发；起点由发起方给。
  | { userSpokeSince: number };

export type Reply =
  // 整轮落库。
  | { to: "inline" }
  // 不落库，交还发起方。
  | { to: "caller" }
  // 只落最后那条回复（核的 assistant），再通知出口。
  | { to: "deliver"; guard?: DeliverGuard; onceKey?: string }
  // 只落最后那条回复，按 kind 落，不通知出口；kind 已登记、role 为 assistant。
  | { to: "record"; kind: string; guard?: DeliverGuard; onceKey?: string };

export type Delivered = { messageId: number } | { dropped: "stale" | "duplicate" };

// 出口拿到的是一条已经落地的消息。
export interface DeliveredMessage {
  conversation: string;
  messageId: number;
  kind: string;
  content: string;
  reasoning?: string;
  onceKey?: string;
  createdAt: number;
  // 引起它的事件；delivery.post 没有 turnKind。
  event: { id: string; by: "user" | "self" | "system"; source: string; turnKind?: string };
}

export interface DeliveryPost {
  id: string;
  by: "user" | "self" | "system";
  source: string;
  conversation: string;
  content: string;
  reasoning?: string;
  guard?: DeliverGuard;
  onceKey?: string;
}

export type TurnOutcome = (
  // deliver / record 才有 delivered。
  // images 只在本回合有图片没交给模型时出现。
  | { kind: "spoke"; text: string; model: string; reasoning?: string; usage?: ModelUsage; delivered?: Delivered; images?: { unsent: UnsentImage[] } }
  | {
    kind: "silent";
    reason?: string;
    next?: Readonly<Record<string, unknown>>;
    model: string;
    reasoning?: string;
    usage?: ModelUsage;
    images?: { unsent: UnsentImage[] };
  }
  // by 是拦下它的 gate 钩子的 id。
  | { kind: "gated"; by: string; action: "queued" | "dropped" }
  // error 是原来的错误文字；by 只在 mechanism 时有。
  | { kind: "failed"; reason: FailureReason; error: string; by?: { id: string; mechanism: string } }
) & { acceptedInput?: AcceptedInputRef };

// 按「该谁处理」分：cancelled 调用方自己停的；invalid 信封写错；model 模型没给出可用回复；mechanism 机制代码出错；internal 兜底。
export type FailureReason = "cancelled" | "invalid" | "model" | "mechanism" | "internal";

export type TurnChunk = Exclude<ModelChunk, ModelMetadata> | ModelMetadata
  | { type: "input_accepted"; input: AcceptedInputRef }
  | { type: "tool_start"; call: ToolCall }
  // content 只含文字部分，图片只报张数；原图经 timeline 取。
  | { type: "tool_result"; call: ToolCall; content: string; images?: number; droppedImages?: number; isError?: boolean;
      displayParts?: (string | null)[] }
  | { type: "compress"; phase: "start" }
  | { type: "compress"; phase: "end"; ok: boolean }
  | { type: "done" };

export interface TurnStreamOptions {
  includeToolStart?: true;
  includeAcceptedInput?: true;
  // 未读分片数，默认 32768；按词流式的小分片约 32 字节，与 1 MiB 字节预算大致同时触发。必须是正的安全整数。
  maxBufferedChunks?: number;
  // 未读分片的 UTF-8 JSON 字节预算，默认 1 MiB；必须是正的安全整数。
  maxBufferedBytes?: number;
}

export interface DispatchOptions {
  // 同库机制可在首次接纳用户行的事务中分配稳定身份并快照显示名。重试沿用原行。
  acceptSpeaker?: () => Speaker;
  recordToolOutcomes?: true;
  // 当前会话内首次接纳事件的 id；本次事件仍使用新 id。
  retryOf?: string;
  diagnosticParentEventId?: string;
  // false 只取结局，不缓冲；省略时默认开启有限缓冲。
  stream?: false | TurnStreamOptions;
}

export type StoredToolOutcome = "succeeded" | "failed" | "not_run" | "unknown";

export interface TurnHandle {
  // 单消费者；break / return 释放流但不取消回合；流失败后仍需等待 outcome。
  stream: AsyncIterable<TurnChunk>;
  outcome: Promise<TurnOutcome>;
}

export interface ExternalToolSpec extends ToolSpec {
  actions?: readonly string[];
}

export interface ExternalToolRequest {
  conversation: string;
  turnKind: string;
  source: string;
  grants: readonly ToolGrant[];
  call: { name: string; args: unknown };
  signal?: AbortSignal;
  // 对即将执行的参数添加限制，返回 false 时不得进入确认与执行。
  guard?: (call: Readonly<ToolCallView>) => boolean;
}

export interface Agent {
  // 用清单里的原机制对象读取本实例的导出，不重新装配。
  use<E>(mech: Mechanism<E>): E;
  readonly tools: {
    catalog(turnKind: string, grants?: readonly ToolGrant[]): ExternalToolSpec[];
    run(request: ExternalToolRequest): Promise<ToolResult>;
  };
  readonly id: string;
  // 外层只读。
  readonly timeline: TimelineReader;
  // 宿主据已接纳回执判断同一输入是否还能复用。真正重试仍在 dispatch 队列内复核。
  readonly inputRetryStatus: (conversation: string, id: string, attemptId: string, source: string, turnKind: string) =>
    | "retry_not_accepted" | "retry_source_mismatch" | "retry_state_changed" | "retry_tool_started"
    | "retry_not_latest" | "retry_summarized" | "ready";
  // 只在会话空闲时接纳同步写入，结果和装配层回执可放在同一存储事务。
  editHistory<T>(conversation: string, change: (history: ConversationHistoryEditor) => T):
    Promise<{ ok: true; value: T } | { ok: false; reason: "busy" }>;
  // 「总是允许」的放行表。
  readonly toolPermits: {
    list(): ToolPermit[];
    revoke(tool: string, key: string): void;
  };
  readonly context: {
    // 每会话最近一次装配的账本，只在内存里。
    ledger(conversation: string): ContextLedgerEntry | undefined;
    // 宿主提交上下文变更后，在回合间失效涉及的快照槽。
    invalidateSlots(ids: readonly string[]): void;
  };
  // 压缩配置，下一回合生效；没装压缩时 settings 为 undefined，configure / reset 抛错。
  readonly compress: {
    summary(conversation: string): Readonly<ConversationSummary> | undefined;
    executions(conversation: string, options?: { limit?: number; before?: number }): AuxiliaryExecution[];
    now(conversation: string, options?: CompressNowOptions): Promise<CompressNowResult>;
    settings(): CompressSettings | undefined;
    configure(patch: Partial<CompressSettings>): CompressSettings;
    reset(field?: keyof CompressSettings): CompressSettings;
  };
  // 开关状态存在库里，下一回合生效。
  readonly switches: {
    // 已装的机制与除 recap 外的每个槽，按登记顺序。
    list(): SwitchState[];
    // 目标不存在或不可开关时抛错。
    set(target: SwitchTarget, on: boolean, options?: { confirmed?: boolean }): SwitchResult;
    // 回到声明的默认，同样受 red 确认约束。
    reset(target: SwitchTarget, options?: { confirmed?: boolean }): SwitchResult;
  };
  readonly conversations: {
    // 空会话；不写 id 就生成 UUID，已存在报错。
    create(id?: string): ConversationInfo;
    // 排在父会话已有的回合之后，拷贝那时已落库的视图；之后两边互不相干。
    fork(from: string, options?: { id?: string }): Promise<ConversationInfo>;
    get(id: string): ConversationInfo | undefined;
    // 同store的全部现存会话，只读，不触发会话加载。
    list(): ConversationInfo[];
    // 排在这个会话已有的回合之后执行；不存在时什么都不做。
    remove(id: string): Promise<void>;
  };
  // 内容给好、不调模型：排进会话队列，会话不存在就建；同一份 guard、onceKey 与出口。
  readonly delivery: { post(item: DeliveryPost): Promise<Delivered> };
  readonly models: {
    // 装配时勾选的能力，不探测。
    capabilities(): { primary: Required<ModelCapabilities>; fallback?: Required<ModelCapabilities> };
    // 向所选端口发一张合成图实际试一次；关闭开始后拒绝，关闭会取消并等它结束。
    probeVision(options?: VisionProbeOptions): Promise<VisionProbeResult>;
    probePortVision(port: ModelPort, options?: { signal?: AbortSignal }): Promise<Omit<VisionProbeResult, "target">>;
  };
  // 全部机制的定时器，含不生效的；外层只读。
  readonly timers: { list(): TimerInfo[]; status(): SchedulerStatus; resume(): void; inFlight(): number };
  // 停接新写操作，取消回合，等待回合、定时任务与已接收写操作的真实收尾；不关存储。
  // 忽略取消的工作会使关闭等待；不得在被等待的工具或钩子内 await close()。
  close(): Promise<void>;
  // 装了什么、怎么配的；新对象，可 JSON 序列化。开关与压缩配置每次现读。
  describe(): AgentDescription;
  dispatch(event: TurnEvent, options?: DispatchOptions): TurnHandle;
}

export interface ConversationHistoryEditor {
  replaceText(id: number, content: string): void;
  deleteMessages(ids?: readonly number[]): void;
  invalidateSummary(includeRevisions: boolean): void;
  remove(): void;
  fork(id: string, through: number, ids: readonly number[]): {
    conversation: ConversationInfo;
    sourceToTarget: ReadonlyMap<number, number>;
    rebuild: boolean;
  };
}

export interface VisionProbeOptions { target?: "primary" | "fallback"; signal?: AbortSignal }

export interface VisionProbeResult {
  target: "primary" | "fallback";
  // 当前勾选，供对照；探测不改它。
  declared: boolean;
  // passed：先蓝后黄答对；mismatch：成功但答错；rejected：端点按请求错误拒绝；error：其他错误。
  status: "passed" | "mismatch" | "rejected" | "error";
  answer?: string;
  model?: string;
  error?: { kind: ModelErrorKind; message: string };
}

export interface MechanismInfo {
  id: string;
  title?: string;
  description?: string;
  needs: string[];
  switch?: MechanismSwitch;
  tables: string[];
  kvKeys: { key: string; category: KvKeyDeclaration["category"]; scope: KvKeyDeclaration["scope"] }[];
  // 本机制交回的东西的 id，各按登记顺序；详情在 AgentDescription 对应的列表里。
  tools: string[];
  slots: string[];
  messageKinds: string[];
  hooks: string[];
  prompts: string[];
  timerHandlers: string[];
}

export interface SlotInfo { id: string; owner: string; refresh: SlotRefresh; switchLevel?: SwitchLevel }

export interface ToolPageEntry {
  name: string;
  owner: string;
  // default：工具自己声明了这类回合；borrowed：回合种类点名借来的。
  source: "default" | "borrowed";
  actions?: string[];
  limit?: number;
  confirm: boolean;
  // 发给模型的那份。
  description: string;
  parameters: Record<string, unknown>;
}

export interface TurnKindInfo {
  id: string;
  allowSpokeCommit: boolean;
  allowDynamicFallback: boolean;
  allowEmptyReply?: true;
  modelView?: string;
  // 已展开 extends；extends 只作记录。
  layout: { extends?: string; system: (LayoutItem | CacheBreak)[]; prefix: LayoutItem[]; suffix: LayoutItem[] };
  maxToolRounds: number;
  // 启动时拼好的表，不按开关滤。
  tools: ToolPageEntry[];
}

export interface MessageKindInfo {
  id: string;
  owner: string;
  author: MessageAuthor;
  role: Message["role"];
  seen: boolean;
  model: Exclude<ModelReading, AppendToUserReading> | Pick<AppendToUserReading, "as">;
  becomes: string[];
}

export interface HookInfo {
  id: string;
  owner: string;
  at: HookDeclaration["at"];
  kind: "gate" | "observe";
  stage?: "before" | "main";
  turnKinds?: string[];
}

export interface PromptInfo extends PromptEntry {
  owner: string;
  overridden: boolean;
  // 生效的模板，占位符不替换。
  value: string;
}

export interface AgentDescription {
  modelViews: { id: string; owner: string }[];
  id: string;
  timezone: string;
  mechanisms: MechanismInfo[];
  slots: SlotInfo[];
  turnKinds: TurnKindInfo[];
  messageKinds: MessageKindInfo[];
  hooks: HookInfo[];
  inputContext: { id: string; owner: string; turnKinds: string[] }[];
  gateOrder: string[];
  prompts: PromptInfo[];
  switches: SwitchState[];
  // 没装压缩时没有。
  compress?: CompressSettings;
}
