/** A model request to call a tool. The id connects the call to its receipt. */
export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  /** Malformed JSON reported by the adapter. The kernel returns a correction prompt without executing the tool. */
  invalidArgs?: { raw: string; error: string };
}

/** A text block with an optional note retained in storage. */
export interface TextPart { type: "text"; text: string; note?: string }
/** A base64 image or a placeholder describing a withheld image. */
export interface ImagePart {
  type: "image";
  /** User input accepts PNG, JPEG and WebP. Invalid tool types can appear on placeholders. */
  mediaType: string;
  /** Raw base64 without a data URL prefix. Omitted for invalid or oversized images. */
  data?: string;
  /** Base64 character count when data is omitted. */
  bytes?: number;
  /** Set by the kernel when no successful request carried the image. */
  unsent?: UnsentReason;
}
/** A single block in a multimodal message. */
export type ContentPart = TextPart | ImagePart;
/** Plain text or an ordered sequence of blocks. */
export type MessageContent = string | ContentPart[];
/** Why an image was absent from successful requests. */
export type UnsentReason = "no-vision" | "invalid" | "too-large";
/** The index is one-based within the original message or preview list, including rejected images. */
export interface UnsentImage { source: "user" | "tool"; toolCallId?: string; index: number; reason: UnsentReason }

/** A conversation message as stored or projected for a model. */
export interface Message {
  role: "user" | "assistant" | "tool";
  content: MessageContent;
  reasoningContent?: string;
  modelSignatures?: ModelSignatures;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** Omit for automatic handling, use false to keep or true to elide. Removed before model dispatch. */
  elided?: boolean;
}

/** The tool name, rendered description and parameter schema exposed to a model. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Token counts reported by a model for a request. */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens?: number;
}

/** Stored with the assistant response. Adapters replay signatures only within the same provider scope. */
export interface ModelSignatures {
  scope: string;
  text?: string;
  toolCalls?: readonly { id: string; value: string; argumentsJson: string }[];
}

type ModelMetadata = { type: "metadata"; model: string; usage?: ModelUsage };

/** A streamed delta, tool call or metadata report from a model port. */
export type ModelChunk =
  | { type: "content" | "reasoning"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | (ModelMetadata & {
      modelSignatures?: ModelSignatures;
      /** Consumed during validation and omitted from public turn metadata. */
      responseDiagnostic?: { details: Readonly<ModelErrorDetails>; abnormal?: true };
    });

/** Explicit port capabilities. Vision defaults to false regardless of the model name. */
export interface ModelCapabilities { vision?: boolean }

/** A span of assembled context and its origin. */
export interface ContextSource {
  id: string;
  area: "system" | "prefix" | "suffix" | "reading";
  start: number;
  end: number;
  group?: string;
  message?: number;
  /** Temporary sample for checking offsets at submission time. */
  sample?: string;
}

/** Context and source spans for one model attempt, including retries. */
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

/** Notifications from the adapter as it submits and receives a request. Treat credentials as sensitive. */
export interface TransportObserver {
  preparing(): void;
  submit(body: string | undefined, credential: string): void;
  response(): void;
  model(name: string): void;
}

/** Streaming model interface used for turns and compression. */
export interface ModelPort {
  readonly capabilities?: ModelCapabilities;
  readonly diagnosticSelection?: Readonly<ModelSelectionDiagnostic>;
  stream(request: {
    messages: Message[];
    system?: string;
    /** Ascending character offsets where the adapter can split the system prompt for caching. */
    cacheBreaks?: number[];
    tools?: ToolSpec[];
    signal?: AbortSignal;
    /** Routing hint for the port. Omitted from provider payloads by the built-in adapters. */
    readonly turnKind?: string;
    readonly transportObserver?: TransportObserver;
    /** Report cumulative usage even if the stream later fails. */
    readonly reportUsage?: (usage: ModelUsage, model: string) => void;
  }): AsyncIterable<ModelChunk>;
}

/** Limits for a logical request. Fallback needs an eligible backup and a retryable failure before output. */
export interface ModelRetryPolicy {
  /** Maximum primary attempts when retries are configured. Defaults to 2. */
  primaryAttempts?: 1 | 2;
  /** Maximum backup attempts. Defaults to 0. */
  fallbackAttempts?: 0 | 1;
  /** Default delay between attempts in milliseconds. Defaults to 1000. */
  retryDelayMs?: number;
  /** Total delay budget in milliseconds. Defaults to 10000. */
  maxWaitMs?: number;
}

/** Classification used for retry decisions and error reporting. */
export type ModelErrorKind = "network" | "timeout" | "rate-limit" | "server" | "interrupted"
  | "auth" | "quota" | "request" | "response" | "unknown";

/** Provider and transport fields suitable for selective diagnostic reporting. */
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

/** Structured failure information used by the retry policy. */
export interface ModelErrorDetails {
  kind: ModelErrorKind;
  status?: number;
  code?: string;
  retryAfterMs?: number;
  diagnostic?: Readonly<ModelDiagnostic>;
}

/** The next attempt and delay, or the reason attempts stopped. */
export type ModelRetryDecision =
  | { action: "retry" | "fallback"; nextAttempt: number; delayMs: number }
  | { action: "stop"; reason: "disabled" | "non-retryable" | "output-started" | "attempts-exhausted" | "wait-budget" };

/** A response diagnostic linked to a specific request and attempt. */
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

/** Host error notification with the original exception and the retry decision. */
export interface ModelErrorInfo extends ModelResponseDiagnosticInfo {
  error: unknown;
  outputStarted: boolean;
  decision: ModelRetryDecision;
}

/** One completed attempt. Usage can be unavailable even after an attempt ends. */
export interface ModelAttemptInfo extends Omit<ModelResponseDiagnosticInfo, "details"> {
  auxiliary: boolean;
  status: "succeeded" | "failed" | "cancelled";
  model?: string;
  usage: Readonly<ModelUsage> | null;
  finishReason?: "length";
}

/** Millisecond clock and cancellable one-shot timers. */
export interface Clock {
  now(): number;
  /**
   * Schedule fire once at the absolute time, or as soon as possible if overdue. Returns an idempotent cancel
   * function. Custom clocks may ignore keepAlive.
   */
  setTimer(at: number, fire: () => void, options?: { keepAlive?: boolean }): () => void;
}

/** Read-only calendar operations in the agent time zone. */
export interface TimeView {
  now(): number;
  readonly timezone: string;
  /** Local calendar date in YYYY-MM-DD format. */
  dayKey(at?: number): string;
  /** Next five-field cron occurrence strictly after from. Throws for invalid expressions. */
  nextCron(expression: string, from?: number): number | undefined;
}

/** Choose an absolute timestamp, a fixed interval or a cron expression. */
export type TimerSchedule =
  /** Run once and delete after completion. */
  | { at: number }
  /** Repeat at this interval in milliseconds. */
  | { every: number }
  /** Evaluate in the agent time zone. */
  | { cron: string };

/**
 * Recovery policy for overdue timers at startup or reactivation. One-shot timers catch up by default.
 * Recurring timers skip.
 */
export type TimerMissed = "skip" | { catchUp: true; withinMs?: number };

/** A persistent timer owned by one mechanism. */
export interface TimerSpec {
  /** Unique within the mechanism. Setting the same key replaces its schedule. */
  key: string;
  /** Handler id registered by the owner. */
  handler: string;
  schedule: TimerSchedule;
  /** JSON-serializable data passed to the handler. */
  payload?: unknown;
  missed?: TimerMissed;
}

/** A stored schedule and its current eligibility to run. */
export interface TimerInfo {
  owner: string;
  key: string;
  handler: string;
  schedule: TimerSchedule;
  payload?: unknown;
  missed: TimerMissed;
  nextAt: number;
  lastRunAt?: number;
  /** True when scheduling and the owner are enabled, the handler exists and this revision is eligible. */
  active: boolean;
}

/** Manage the current mechanism's timers after assembly. */
export interface TimerHandle {
  /** Create or replace a timer owned by this mechanism. */
  set(spec: TimerSpec): TimerInfo;
  get(key: string): TimerInfo | undefined;
  list(): TimerInfo[];
  cancel(key: string): void;
  /**
   * Re-arm from committed rows after an outer transaction rolls back, preserving deadlines and scheduler
   * errors.
   */
  rearm(): void;
}

/** Timing, cancellation and agent operations available to a timer handler. */
export interface TimerRunContext {
  prompts: PromptResolver;
  key: string;
  payload?: unknown;
  /** Scheduled timestamp in milliseconds. */
  scheduledAt: number;
  /** Milliseconds since the scheduled timestamp. */
  late: number;
  time: TimeView;
  dispatch(event: TurnEvent, options?: DispatchOptions): TurnHandle;
  /** Post through the agent delivery queue. New posts reject once shutdown starts. */
  delivery: { post(item: DeliveryPost): Promise<Delivered> };
  /** Aborted when the agent closes. */
  signal: AbortSignal;
}

/** Register a handler for persisted schedules. */
export interface TimerHandlerDeclaration {
  /** Prefix the id with the mechanism id and a dot. */
  id: string;
  run(ctx: TimerRunContext): void | Promise<void>;
}

/** Storage representation of a timer. Schedule, payload and recovery policy use JSON text. */
export interface TimerRow {
  owner: string;
  key: string;
  handler: string;
  schedule: string;
  payload?: string;
  missed: string;
  nextAt: number;
  lastRunAt?: number;
  /** Incremented on each set so completion cannot replace a newer schedule. */
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** A scalar parameter or result supported by the SQL port. */
export type SqlValue = string | number | bigint | Buffer | null;
/** A query result keyed by column name. */
export type SqlRow = Record<string, SqlValue>;

/** Synchronous SQL operations compatible with better-sqlite3. */
export interface SqlHandle {
  exec(sql: string): void;
  run(sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number | bigint };
  get(sql: string, ...params: SqlValue[]): SqlRow | undefined;
  all(sql: string, ...params: SqlValue[]): SqlRow[];
  /** Acquire write ownership before the first read (SQLite BEGIN IMMEDIATE). Nested calls use savepoints. */
  transaction<T>(fn: () => T): T;
}

/** A database schema entry used to verify table ownership. */
export interface SchemaObject {
  type: "table" | "index" | "trigger" | "view";
  name: string;
  /** The owning table, including the target table of an index or trigger. */
  table: string;
  sql: string | null;
}

/** Namespace for a mechanism's persisted values. */
export type KvSpace = "agent" | "session" | "secret";
/** Address of a key within an owner and optional conversation. */
export interface KvAddress { owner: string; key: string; conversation?: string }

/** Stable speaker identity with display names captured at acceptance. */
export interface Speaker {
  id: string;
  name?: string;
  previousName?: string;
}

/** Who initiated a stored message and through which channel. */
export interface MessageOrigin {
  by: "user" | "self" | "system";
  source: string;
  /** Originating event id, optional for writes outside turns. */
  event?: string;
  speaker?: Speaker;
}

/** A message ready for insertion into the timeline. */
export interface MessageRow {
  kind: string;
  /** JSON message payload, including kind-specific data. */
  payload: string;
  origin?: MessageOrigin;
  onceKey?: string;
  /** Defaults to the insertion timestamp. Forks preserve original times. */
  createdAt?: number;
}

/** A message row with its assigned id, conversation and timestamp. */
export interface StoredRow extends MessageRow {
  id: number;
  conversation: string;
  createdAt: number;
}

/** Stable identity of an accepted user input across retry attempts. */
export interface AcceptedInputRef {
  id: string;
  conversation: string;
  messageId: number;
  acceptedAt: number;
}

/** State of an accepted input and the last attempt to process it. */
export interface AcceptedInputState {
  lastEventId: string;
  state: "active" | "spoke" | "silent" | "failed";
  failureReason?: FailureReason;
  toolPipelineStarted: boolean;
}

/** Persisted input identity, retry checks and processing state. */
export interface AcceptedInputRow extends AcceptedInputRef, AcceptedInputState {
  source: string;
  turnKind: string;
  inputDigest: string;
}

/** Conversation timestamps and optional fork provenance. */
export interface ConversationRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  forkFrom?: string;
  forkAt?: number;
}

/** Filters applied before limiting timeline rows. */
export interface MessageFilter {
  /** Include ids at or above this boundary, usually the active summary cutoff. */
  from?: number;
  kinds?: string[];
  excludeKinds?: string[];
  limit?: number;
  before?: number;
  after?: number;
}

/** Persistence port for one agent. Implementations must preserve transaction and ordering guarantees. */
export interface AgentStore {
  getAgentId(): string;
  ensureConversation(id: string, at: number): void;
  hasConversation(id: string): boolean;
  conversation(id: string): ConversationRow | undefined;
  /** All conversations, including forks, ordered by creation time then binary id. */
  listConversations(): ConversationRow[];
  /** Create a conversation or throw if the id exists. */
  createConversation(row: ConversationRow): void;
  /** Cascade deletion to messages, summaries, revisions and session values. */
  deleteConversation(id: string): void;
  /** Insert atomically, update the conversation timestamp and return assigned ids. */
  insertMessages(conversation: string, rows: MessageRow[], at: number): number[];
  /**
   * Filter before limiting and return ascending ids. With after, take the next rows. Otherwise take the latest
   * rows.
   */
  listMessages(conversation: string, filter?: MessageFilter): StoredRow[];
  /** Distinct stored kinds for diagnostics. Omit to enumerate through listMessages instead. */
  listMessageKinds?(): string[];
  messagesByIds(conversation: string, ids: number[]): StoredRow[];
  messageByOnceKey(onceKey: string): StoredRow | undefined;
  /**
   * Return the highest matching id across the selected conversation or the entire store. Empty kinds match
   * nothing.
   */
  latestMessage(filter: { conversation?: string; kinds: string[] }): StoredRow | undefined;
  updateKind(conversation: string, ids: number[], kind: string): void;
  acceptedInput(conversation: string, id: string): AcceptedInputRow | undefined;
  insertAcceptedInput(row: AcceptedInputRow): void;
  /** Once toolPipelineStarted is true it must stay true for this input. */
  updateAcceptedInput(conversation: string, id: string, state: AcceptedInputState): void;
  updateMessagePayload(conversation: string, id: number, payload: string): void;
  deleteMessages(conversation: string, ids?: readonly number[]): void;
  /** Invalidate active and failed/model attempts before tool start on history edits. */
  expireRetryForMessage(conversation: string, id: number): void;

  readonly sql: SqlHandle;
  /** Tables reserved for the kernel. */
  readonly kernelTables: readonly string[];
  /** Schema objects for ownership checks, excluding SQLite system objects. */
  schemaObjects(): SchemaObject[];
  appliedMigrations(owner: string): string[];
  recordMigration(owner: string, id: string): void;

  /** Values use JSON text except for raw secrets. */
  readKv(space: KvSpace, at: KvAddress): string | undefined;
  writeKv(space: KvSpace, at: KvAddress, value: string, now: number): void;
  deleteKv(space: KvSpace, at: KvAddress): void;
  kvConversations(owner: string, key: string): string[];

  /** Persistent tool approvals. */
  listToolPermits(): ToolPermit[];
  /** Keep the existing approval if present. */
  addToolPermit(permit: ToolPermit): void;
  removeToolPermit(tool: string, key: string): void;

  /** Return the current summary including its inherited flag. Legacy zero cutoffs imply inheritance. */
  loadSummary(conversation: string): ConversationSummary | undefined;
  /** Persist the complete summary and archive the previous revision, preserving inherited on both. */
  saveSummary(conversation: string, summary: ConversationSummary): void;
  deleteSummary(conversation: string, revisions: boolean): void;
  loadConversationUsage(conversation: string): ConversationUsage | undefined;
  saveConversationUsage(conversation: string, usage: ConversationUsage | undefined): void;
  startAuxiliaryExecution(row: AuxiliaryExecutionStart): number;
  finishAuxiliaryExecution(id: number, state: "returned" | "failed", result: unknown, at: number): void;
  listAuxiliaryExecutions(conversation: string, options: { limit: number; before?: number }): AuxiliaryExecution[];

  /** Persistent timers keyed by owner and key. */
  listTimers(): TimerRow[];
  timer(owner: string, key: string): TimerRow | undefined;
  /** Replace the entire row on conflict. */
  putTimer(row: TimerRow): void;
  deleteTimer(owner: string, key: string): void;

  close(): void;
}

/** An ordered schema or data change owned by a mechanism. */
export interface Migration {
  /** Unique migration id within this mechanism. */
  id: string;
  /** Run synchronous schema and data changes. */
  up(sql: SqlHandle): void;
}

/** Declared storage scope and category for a key. */
export interface KvKeyDeclaration {
  category: "config" | "state" | "secret";
  /** Secrets require agent scope. */
  scope: "agent" | "session";
}

/** Tables, ordered migrations and keys owned by one mechanism. */
export interface MechanismStorage {
  /** Table names must be unique across mechanisms. */
  tables?: string[];
  /** Run in order. Append new migrations at the end. */
  migrations?: Migration[];
  keys?: Record<string, KvKeyDeclaration>;
}

/** Read and write declared state and configuration keys. */
export interface KvHandle {
  get(key: string, conversation?: string): unknown;
  set(key: string, value: unknown, conversation?: string): void;
  delete(key: string, conversation?: string): void;
  /** List conversations storing this session key. */
  conversations(key: string): string[];
}

/** Access the owner's declared secrets. */
export interface SecretHandle {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
}

/** Storage handles scoped to the mounted mechanism. */
export interface MechanismStorageHandle {
  sql: SqlHandle;
  /** Only declared configuration and state keys are available. */
  kv: KvHandle;
  /** Only declared secret keys are available. */
  secrets: SecretHandle;
}

/** A named prompt template, its variables and display metadata. */
export interface PromptEntry {
  key: string;
  /** Defaults to the prompt key. */
  title?: string;
  /** Defaults to a generic mechanism prompt label. */
  purpose?: string;
  /** Defaults to green. */
  level?: "green" | "yellow" | "red";
  /** Inferred from the default template when omitted. */
  placeholders?: string[];
  default: string;
}

/** Resolve effective templates and substitute declared variables. */
export interface PromptResolver {
  has(key: string): boolean;
  get(key: string, variables?: Record<string, string | number>): string;
}

/** Services available while executing a tool. */
export interface ToolContext {
  agentId: string;
  conversation: string;
  readonly acceptedInput?: Readonly<AcceptedInputRef>;
  /**
   * Register a synchronous same-store write for a successful tool and committed spoken reply. Requires an
   * eligible accepted input.
   */
  onSpokeCommit?(write: (sql: SqlHandle) => undefined): void;
  /** The turn kind that selected the tool. */
  turnKind: string;
  clock: Clock;
  prompts: PromptResolver;
  signal?: AbortSignal;
  /** Run a nested request during ordinary tool execution under the parent's grants and limits. */
  runAuxiliary?(request: ToolAuxiliaryRequest): Promise<ToolAuxiliaryResult>;
  /**
   * Fork through this call during execution. Awaiting agent.conversations.fork on the current conversation
   * would deadlock.
   */
  fork(options?: { id?: string }): ConversationInfo;
}

/** Conversation identity, timestamps and optional fork provenance. */
export interface ConversationInfo {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** Parent id and last stored row at fork time. Subsequent changes are independent. */
  fork?: { from: string; at?: number };
}

/** Optional mechanism-owned record of why a turn ended silently. */
export interface ToolEndRecord {
  kind: string;
  content: string;
  data?: unknown;
  includeReasoning?: true;
}

/** Text or media returned to the tool pipeline with optional retention and termination instructions. */
export interface ToolResult {
  /** Images are validated after the pipeline. Rejected tool images become placeholders. */
  content: MessageContent;
  /**
   * Preview candidates use the remaining budget in order on a plain text receipt. Only the injected keep
   * argument requests retention.
   */
  currentTurnImages?: { type: "image"; mediaType: string; data: string }[];
  isError?: boolean;
  /**
   * Retain ordinary content across turns despite tool image or text offload policies. Does not retain
   * previews.
   */
  keep?: true;
  /** Stop the batch and discard its entire tool round from history. */
  end?: {
    kind: "silent";
    reason?: string;
    /** Plain JSON object copied for the caller. */
    next?: Readonly<Record<string, unknown>>;
    /** Optional record owned by the tool's mechanism. Caller turns omit it. */
    record?: ToolEndRecord;
  };
}

type ToolDescription =
  | { description: string; descriptionKey?: never }
  | { descriptionKey: string; description?: never };

/** One action with an inline description or a prompt key, without placeholders. */
export type ToolAction = ToolDescription & {
  /** Action-specific parameters. Hidden when no available action uses them. */
  params?: string[];
};

/** Approval details for a proposed operation. */
export interface ToolConfirmation {
  /** Human-readable description of the operation. */
  describe: string;
  /** Persistent approval scope. Omit to allow one-time approval only. */
  grantKey?: string;
}

/** A tool registered by a mechanism. Validate business arguments before performing side effects. */
export type ToolDefinition = ToolDescription & {
  name: string;
  /** Prevent injection of the offload keep parameter. */
  disableKeepParameter?: true;
  /** Values for rendering an ordinary tool description at assembly. */
  descriptionVariables?: Readonly<Record<string, string | number>>;
  /** Model-facing schema. The kernel does not perform general runtime schema validation. */
  parameters: Record<string, unknown>;
  /** Default turn kinds. An empty array requires explicit grants. */
  turnKinds: string[];
  /** Narrow availability from the event snapshot at the start of a turn. */
  available?(event: TurnEventView): boolean;
  /** Named actions require parameters.properties.action and only {{actions}} in the tool description. */
  actions?: Record<string, ToolAction>;
  /** Return undefined to proceed without confirmation. */
  confirm?(args: unknown): ToolConfirmation | undefined;
  /**
   * Return isError for an expected failure. Exceptions are reported to the host and their messages become
   * failed receipts.
   */
  execute(args: unknown, context: ToolContext): Promise<ToolResult>;
};

/** Include or restrict a registered tool for a turn kind. */
export interface ToolGrant {
  /** Name of a tool registered by any mechanism. */
  tool: string;
  /** Allowed subset of actions. Defaults to all actions. */
  actions?: string[];
  /** Per-turn call limit, counted after initial JSON and action checks and before gates. */
  limit?: number;
}

/** Tool access, context and optional capabilities for one turn kind. */
export interface TurnKindDeclaration {
  /** Allow same-store reply writes for accepted inline user inputs. Defaults to true only for chat. */
  allowSpokeCommit?: boolean;
  /** Allow dynamic backup selection for inline user inputs. Defaults to true for chat and group-chat. */
  allowDynamicFallback?: boolean;
  /** Permit empty replies only for caller turns. */
  allowEmptyReply?: true;
  /** Select a registered projection for history and the current input. */
  modelView?: string;
  /** Borrow tools or narrow those available by default. */
  tools?: ToolGrant[];
  /** Override the manifest's tool round limit. */
  maxToolRounds?: number;
  /** Defaults to history and the current input, plus any manifest system prompt. */
  layout?: LayoutDeclaration;
}

/** A persistent approval for a tool and grant key. */
export interface ToolPermit { tool: string; key: string; grantedAt: number }

/** Approval request passed to the host before execution. */
export interface ConfirmRequest {
  /** Combines the event and call ids for ordinary calls. Auxiliary requests use a unique id. */
  id: string;
  conversation: string;
  tool: string;
  describe: string;
  grantKey?: string;
  /** Effective arguments for previewing a tool auxiliary call. */
  call?: Readonly<ToolCallView>;
  /** Return interrupted promptly when the signal aborts. */
  signal?: AbortSignal;
}
/** Host approval decision. Only deny withdraws tools for the rest of the turn. */
export type ConfirmDecision = "once" | "always" | "deny" | "timeout" | "interrupted" | "undelivered";
/** Host callback that resolves a request for approval. */
export type ToolConfirmer = (request: ConfirmRequest) => Promise<ConfirmDecision>;

/** Read-only view of the proposed tool call. */
export interface ToolCallView { id: string; name: string; args: unknown }

/** Attribution of a timeline message. */
export type MessageAuthor = "user" | "agent" | "system";

/** How a kind appears to the model. A wrap template uses only the {{content}} placeholder. */
export type ModelReading =
  | { as: "raw" }
  | { as: "wrap"; promptKey: string }
  | { as: "exclude" }
  | AppendToUserReading;

/** A timeline item before model-specific presentation changes. */
export interface ModelViewItem {
  kind: string;
  message: Message;
  speaker?: Speaker;
}

/** Optional content and reasoning changes for one projected message. */
export interface ModelViewPatch {
  content?: MessageContent;
  omitReasoning?: true;
}

/** Synchronous presentation rules selected by turn kind. */
export interface ModelViewDeclaration {
  id: string;
  /** Return one patch per message without I/O. Preserve the protocol and image sequence. */
  project(input: {
    messages: readonly ModelViewItem[];
    prompts: PromptResolver;
  }): readonly ModelViewPatch[];
}

/** Render related entries alongside the user input. */
export interface AppendToUserReading {
  as: "appendToUser";
  render(entries: readonly TimelineEntry[], prompts: PromptResolver): string;
}

/** Accepted input and visible timeline supplied to a context resolver. */
export interface InputContextInput {
  event: TurnEventView;
  acceptedInput: Readonly<AcceptedInputRef>;
  visible: readonly TimelineEntry[];
  prompts: PromptResolver;
  clock: Clock;
  signal?: AbortSignal;
}

/** A mechanism-owned entry to attach to an accepted input. */
export interface InputContextItem {
  kind: string;
  content: string;
  data?: unknown;
}

/** Resolve additional context for selected turn kinds after input acceptance. */
export interface InputContextDeclaration {
  id: string;
  turnKinds: string[];
  resolve(input: InputContextInput): InputContextItem[] | Promise<InputContextItem[]>;
  committed?(input: {
    acceptedInput: Readonly<AcceptedInputRef>;
    inserted: readonly TimelineEntry[];
  }): void | Promise<void>;
}

/** Declare a custom timeline kind and its model presentation. */
export interface MessageKindDeclaration {
  /** Prefix with the mechanism id and a dot. The kernel reserves user, assistant and tool. */
  id: string;
  author: MessageAuthor;
  /** Role used for projection. Only the kernel can write tool messages. */
  role: "user" | "assistant";
  /** Defaults to true. Unseen rows are excluded from model projection. */
  seen?: boolean;
  /** Defaults to raw. */
  model?: ModelReading;
  /** Transition targets must have the same role. */
  becomes?: string[];
}

/** A decoded timeline row and its provenance. */
export interface TimelineEntry {
  id: number;
  conversation: string;
  kind: string;
  message: Message;
  data?: unknown;
  /** Older rows may lack origin metadata. */
  origin?: MessageOrigin;
  onceKey?: string;
  /** Persisted input affixes. The message retains its original content. */
  prefix?: string;
  suffix?: string;
  createdAt: number;
}

/** A mechanism-owned timeline write. */
export interface TimelineWrite {
  kind: string;
  /** Block arrays require a user role with raw reading. */
  content: MessageContent;
  /** Reasoning can be stored only for assistant messages. */
  reasoningContent?: string;
  data?: unknown;
  origin: MessageOrigin;
  /** Unique across the store. Reusing the key prevents duplicate writes. */
  onceKey?: string;
}

/** A duplicate result identifies the previously stored row. */
export type AppendResult = { id: number } | { duplicate: number };

/** Paging and filters for timeline reads. */
export interface TimelineListOptions {
  kinds?: string[];
  excludeKinds?: string[];
  /** Take the most recent matching rows and return them in ascending id order. */
  limit?: number;
  /** Include only ids below this cursor. */
  before?: number;
  /** Take the first matching rows after this cursor in ascending id order. */
  after?: number;
}

/** Read-only access to stored conversation history. */
export interface TimelineReader {
  get(conversation: string, messageId: number): TimelineEntry | undefined;
  list(conversation: string, options?: TimelineListOptions): TimelineEntry[];
  /** Look up a delivery key across the entire store. */
  byOnceKey(onceKey: string): TimelineEntry | undefined;
}

/** Read history and append or transition mechanism-owned entries. */
export interface TimelineHandle extends TimelineReader {
  append(conversation: string, entry: TimelineWrite): AppendResult;
  /** Transition all rows atomically. An invalid row prevents the entire change. */
  transition(conversation: string, ids: number[], to: string): void;
}

/** Services provided to a mechanism during assembly. */
export interface MountContext {
  summaries: SummaryReader;
  /** Save the resolver during mount and use it after assembly. */
  prompts: PromptResolver;
  agentId: string;
  clock: Clock;
  storage: MechanismStorageHandle;
  /** Writes are available only after assembly. */
  timeline: TimelineHandle;
  /** Post to an owned one-shot slot after assembly. Pass undefined to withdraw the post. */
  slots: { post(conversation: string, slot: string, content: string | undefined): void };
  /** Access exports of a dependency listed in needs. */
  use<E>(mechanism: Mechanism<E>): E;
  time: TimeView;
  /** Use after assembly completes. */
  timers: TimerHandle;
}

/** Read-only event envelope supplied to hooks. */
export type TurnEventView = Readonly<Omit<TurnEvent, "signal">>;

/** A gate can pass, drop or queue an incoming event. */
export type GateResult =
  | undefined
  | { pass: true }
  /** Queue the input under a user-role kind owned by this gate's mechanism. */
  | { block: "queued"; kind: string }
  | { block: "dropped" };

/** Automatic compression thresholds and summary bounds. */
export interface CompressConfig {
  automatic?: boolean;
  /** Trigger when the last reported input token count exceeds this value. */
  thresholdTokens: number;
  /** Number of recent user turns to retain. Defaults to 6. */
  keepRecentTurns?: number;
  /** Default summarizer character limit. Defaults to 4000. */
  maxSummaryChars?: number;
}

/** Effective settings after applying host overrides to the manifest defaults. */
export interface CompressSettings { thresholdTokens: number; keepRecentTurns: number; maxSummaryChars: number; automatic: boolean }

/** Most recent token counts and update time for a conversation. */
export interface ConversationUsage extends ModelUsage { updatedAt: number }
/** Identity and arguments captured before a compression tool runs. */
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
/** Recorded execution state and optional result for reconciliation. */
export interface AuxiliaryExecution extends AuxiliaryExecutionStart {
  id: number;
  state: "started" | "returned" | "failed";
  result?: unknown;
  finishedAt?: number;
}
/** A separate model loop with an explicit tool list. */
export interface AuxiliaryRequest {
  turnKind: string;
  system?: string;
  messages: Message[];
  tools: readonly string[];
  maxToolRounds?: number;
  /** Registered final-round prompt for this auxiliary request only. */
  roundsExhaustedKey?: string;
}
/** Terminal response and usage from an auxiliary loop. */
export interface AuxiliaryResult {
  /** Present only for a final response forced by the tool-round ceiling. */
  roundLimitReached?: true;
  kind: "spoke" | "silent";
  content: string;
  reasoning?: string;
  model: string;
  usage?: ModelUsage;
}
/** An auxiliary request under the calling tool's turn kind and confirmation policy. */
export interface ToolAuxiliaryRequest extends Omit<AuxiliaryRequest, "turnKind"> {
  confirmation: "inherit" | "unattended";
  signal?: AbortSignal;
}
/** Why a nested tool could not pass confirmation. */
export type ToolAuxiliaryBlockReason = Exclude<ConfirmDecision, "once" | "always"> | "unattended" | "invalid";
/** Auxiliary output or the first blocked confirmation. */
export type ToolAuxiliaryResult = AuxiliaryResult | {
  kind: "confirmation-blocked";
  tool: string;
  reason: ToolAuxiliaryBlockReason;
};
/** Access to the active summary for a conversation. */
export interface SummaryReader { get(conversation: string): Readonly<ConversationSummary> | undefined }
/** Synchronous callbacks for copying or invalidating summary-related mechanism data. */
export interface SummaryLifecycle {
  fork?(ctx: { from: string; to: string; source: Readonly<ConversationSummary>; target: Readonly<ConversationSummary> }): void;
  /** Also called with revisions=false inside a rebuild transaction before installing new state. */
  invalidate?(conversation: string, revisions: boolean): void;
}
/** Cancellation and progress callbacks for manual compression. */
export interface CompressNowOptions {
  /** Recompute from stored rows and replace the active summary only on commit. */
  rebuild?: true;
  signal?: AbortSignal;
  onProgress?: (phase: "start" | "end", ok?: boolean) => void;
}
/** Whether manual compression committed a summary and why it may have stopped. */
export interface CompressNowResult {
  ok: boolean;
  reason?: "not-configured" | "nothing-to-compress" | "not-rebuildable" | "failed";
  usage?: ModelUsage;
}

/** Active summary and the boundary of the uncompressed window. */
export interface ConversationSummary {
  /** The recap depends on history left in an ancestor. Local rows cannot rebuild it. */
  inherited?: true;
  /** Rows with smaller ids are summarized. History resumes at this id. */
  upto: number;
  content: string;
  updatedAt: number;
}

/** Inputs and model operations available to a compression hook. */
export interface CompressContext {
  /** A fresh summary from stored rows. The previous summary is omitted. */
  rebuild?: true;
  settings: Readonly<CompressSettings>;
  run(request: AuxiliaryRequest): Promise<AuxiliaryResult>;
  /** Aligned with slice. Content reflects reading and offload rules while entries keep the original text. */
  material: { entry: TimelineEntry; speaker: MessageAuthor | "tool"; content: string }[];
  conversation: string;
  previous?: ConversationSummary;
  /** Original entries to fold in ascending id order, excluding hidden kinds. */
  slice: TimelineEntry[];
  upto: number;
  prompts: PromptResolver;
  clock: Clock;
  signal?: AbortSignal;
  /** Request a text response without tools and account for its usage. */
  complete(request: { system?: string; messages: Message[] }): Promise<{ content: string; reasoning?: string; model: string }>;
}

/** State available to observers after a summary commits. */
export interface CompressObserveContext {
  /** A fresh summary committed from stored rows. The previous summary is omitted. */
  rebuild?: true;
  conversation: string;
  summary: ConversationSummary;
  previous?: ConversationSummary;
  signal?: AbortSignal;
  complete: CompressContext["complete"];
  run: CompressContext["run"];
  /** Available to the main hook's owner only while this observer runs. */
  replaceSummary?: (next: CompressCommit & { content: string }) => void;
}

/** Synchronous write to mechanism storage inside the summary transaction. */
export interface CompressCommit { commit?(): void }
/** Cancel compression or schedule a write with the summary. */
export type CompressBeforeResult = undefined | { cancel: true } | CompressCommit;
/** Replacement summary and optional atomic write. */
export type CompressMainResult = CompressCommit & { content: string };

/**
 * Prefix hook ids with the mechanism id and a dot. Turn hooks require turnKinds. Model observers may omit
 * them.
 */
export type HookDeclaration =
  /** Model observers run without awaiting promises. Omitting turnKinds includes compression requests. */
  | { id: string; at: "onModelAttempt"; kind: "observe"; turnKinds?: string[];
      run(info: Readonly<ModelAttemptInfo>): void | Promise<void> }
  | { id: string; at: "onModelError"; kind: "observe"; turnKinds?: string[];
      run(info: Readonly<Omit<ModelErrorInfo, "error">>): void | Promise<void> }
  /** Awaited in order after delivery. Direct posts have no turn kind. */
  | { id: string; at: "onDelivered"; kind: "observe";
      run(message: Readonly<DeliveredMessage>): void | Promise<void> }
  | { id: string; at: "beforeTurn"; kind: "gate"; turnKinds: string[];
      run(ctx: { event: TurnEventView; signal?: AbortSignal }): GateResult | Promise<GateResult> }
  /**
   * Skip next to block, or call it once with optional replacement arguments. Preserve the result's end
   * reference.
   */
  | { id: string; at: "aroundTool"; kind: "gate"; turnKinds: string[];
      run(ctx: { event: TurnEventView; call: ToolCallView; signal?: AbortSignal; next(args?: unknown): Promise<ToolResult> }): ToolResult | Promise<ToolResult> }
  /** Observe the result of each call. The ran flag indicates whether execution started. */
  | { id: string; at: "aroundTool"; kind: "observe"; turnKinds: string[];
      run(ctx: { event: TurnEventView; call: ToolCallView; result: ToolResult; ran: boolean }): void | Promise<void> }
  | { id: string; at: "afterTurn"; kind: "observe"; turnKinds: string[];
      run(ctx: { event: TurnEventView; outcome: TurnOutcome; messages: Message[] }): void | Promise<void> }
  /** Session load hooks are independent of turn kinds. */
  | { id: string; at: "onSessionLoad"; kind: "observe";
      run(ctx: { conversation: string; created: boolean }): void | Promise<void> }
  /**
   * Compression hooks operate per conversation. A cancellation or exception in the before stage stops
   * compression.
   */
  | { id: string; at: "onCompress"; kind: "gate"; stage: "before";
      run(ctx: CompressContext): CompressBeforeResult | Promise<CompressBeforeResult> }
  /** At most one main hook can replace the summarizer. Omit it from gateOrder. */
  | { id: string; at: "onCompress"; kind: "gate"; stage: "main";
      run(ctx: CompressContext): CompressMainResult | Promise<CompressMainResult> }
  /** Observe a committed summary. */
  | { id: string; at: "onCompress"; kind: "observe";
      run(ctx: CompressObserveContext): void | Promise<void> };

/** Registrations, typed exports and lifecycle callbacks returned by mount. */
export interface Mounted<E> {
  /** Runs in reverse mount order after active turns, tools and timers have drained. */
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

/** When to obtain slot content and how long to retain it. */
export type SlotRefresh =
  /** Cache per conversation until invalidation or a local day change. */
  | { mode: "snapshot" }
  /** Fetch for each turn. */
  | { mode: "perTurn" }
  /** Render once and persist alongside the user input. */
  | { mode: "persisted" }
  /** Freeze a system baseline and prepend a delta when the value changes. */
  | { mode: "baselineDelta" }
  /** Read only after the configured gap since the previous row. */
  | { mode: "reentry"; gapMs: number }
  /** Use a posted value once and clear it on commit. */
  | { mode: "oneShot" };

/** Context available to a slot provider during assembly. */
export interface SlotInput {
  conversation: string;
  turnKind: string;
  /** Use event.id to find data left by an earlier gate. */
  event: TurnEventView;
  prompts: PromptResolver;
  clock: Clock;
  /** Elapsed time since the last row, supplied for reentry slots. */
  gapMs?: number;
  signal?: AbortSignal;
}

/** A named source of system or input context. */
export interface SlotDeclaration {
  /** Unique mechanism-prefixed id used in layouts, ledgers and switches. */
  id: string;
  refresh: SlotRefresh;
  /** Inherits the mechanism switch level, or green when absent. */
  switchLevel?: SwitchLevel;
  /**
   * Required except for oneShot. Blank or undefined means empty. Each assembly reuses successful reads across
   * areas and may retry failures.
   */
  provide?(input: SlotInput): string | undefined | Promise<string | undefined>;
}

/** An allowed system prompt split point for adapters with explicit caching. */
export interface CacheBreak { readonly cacheBreak: true }

/** A named group of slots with optional delimiters and a lead prompt. */
export interface SlotGroupDeclaration {
  group: string;
  slots: string[];
  open?: string;
  close?: string;
  leadKey?: string;
  separator?: string;
}
/** A slot id or a non-nested slot group. */
export type LayoutItem = string | SlotGroupDeclaration;

/** Ordered context areas for a turn kind. */
export interface LayoutDeclaration {
  /** Inherit another turn kind's layout. Each supplied area replaces the entire inherited area. */
  extends?: string;
  system?: (LayoutItem | CacheBreak)[];
  /** Content to prepend to this turn's input. */
  prefix?: LayoutItem[];
  suffix?: LayoutItem[];
}

/** The result of considering a slot during context assembly. */
export interface ContextLedgerRow {
  slot: string;
  group?: string;
  area: "system" | "prefix" | "suffix";
  refresh: SlotRefresh["mode"];
  /** A disabled slot skips its provider. A missing post or short reentry gap yields notDue. */
  result: "included" | "empty" | "unchanged" | "notDue" | "error" | "disabled";
  /** Text length in UTF-16 code units, useful for rough sizing. */
  chars?: number;
}

/** The most recent assembly record for a conversation. */
export interface ContextLedgerEntry {
  at: number;
  event: string;
  turnKind: string;
  rows: ContextLedgerRow[];
  systemChars: number;
  /** Number of messages at assembly, including history and current input. */
  messages: number;
}

/** Confirmation level for changes to runtime availability. */
export type SwitchLevel = "green" | "yellow" | "red";

/** A runtime switch preserves stored data. Disabling a red target requires confirmation. */
export interface MechanismSwitch { default: boolean; level: SwitchLevel }

/** Identifies a mechanism or slot switch. */
export type SwitchTarget = { mechanism: string } | { slot: string };

/** Configured and effective availability after dependency checks. */
export interface SwitchState {
  target: SwitchTarget;
  /** Absent for mechanisms without their own switch. Dependencies still apply. */
  level?: SwitchLevel;
  default: boolean;
  /** Configured value or declared default. */
  on: boolean;
  /** True only when the target, its owner and all required mechanisms are enabled. */
  effective: boolean;
}

/** A switch update or a request to confirm its effects. */
export type SwitchResult =
  | { ok: true; changed: SwitchState[] }
  /** A red target would become inactive. No state was written. */
  | { ok: false; needsConfirm: SwitchState[] };

/** A module with ordered dependencies, storage declarations and a mount function. */
export interface Mechanism<E = undefined> {
  readonly id: string;
  readonly needs: Mechanism<unknown>[];
  readonly storage: MechanismStorage;
  /** Omit for no independent switch. Dependencies can still disable the mechanism. */
  readonly switch?: MechanismSwitch;
  /** Display metadata excluded from model context. */
  readonly title?: string;
  readonly description?: string;
  mount(ctx: MountContext): Mounted<E>;
}

/** Policy for stored kinds that have never been registered on this database. */
export type UnregisteredMessageKindPolicy = "keep" | "exclude" | "error";

export interface UnregisteredMessageKindInfo {
  id: string;
  source: "saved" | "policy";
  reading: ModelReading["as"] | UnregisteredMessageKindPolicy;
  seen: boolean;
}

/** Static assembly configuration passed to createAgent. */
export interface AgentManifest {
  /** Language of kernel prompts and inspection labels. Defaults to English. */
  locale?: "en" | "zh-CN";
  /** Static instructions. The kernel prepends the system slot unless explicitly placed. Blank strings are ignored. */
  system?: string;
  /** Fallback for unregistered message kinds without a saved reading. Defaults to keep. */
  unregisteredMessageKind?: UnregisteredMessageKindPolicy;
  /** Opt into tool receipt offload and injection of the keep argument. */
  offload?: OffloadConfig;
  /** Omit to disable retries. An empty policy allows two primary attempts and no fallback. */
  modelRetry?: ModelRetryPolicy;
  /** Mount in the given order, dependencies first. */
  mechanisms?: Mechanism<unknown>[];
  /** Registered names allowed in TurnEvent.turnKind. */
  turnKinds?: Record<string, TurnKindDeclaration>;
  /**
   * List beforeTurn, aroundTool and compression before gates once each. Tool gates wrap from outermost to
   * innermost.
   */
  gateOrder?: string[];
  maxToolRounds?: number;
  /** Omit to disable compression. The host can override configured defaults via agent.compress. */
  compress?: CompressConfig;
  /** IANA time zone. Defaults to UTC. */
  timezone?: string;
  /** Set image limit defaults and fixed projection and preview policies. */
  images?: ImagePolicy;
}

/** Effective image limits. All four values must be positive safe integers. */
export interface ImageLimits {
  /** Positive safe integer limit per user attachment list. Defaults to MAX_USER_IMAGES (4). */
  maxUserImages: number;
  /** Positive safe integer limit on ordinary tool image positions per receipt. Defaults to MAX_TOOL_IMAGES (4). */
  maxToolImages: number;
  /** Base64 characters per image, including previews, measured before decoding. Defaults to MAX_IMAGE_BASE64 (10,485,760). */
  maxImageBase64: number;
  /** Base64 characters per turn, measured before decoding. Must cover maxImageBase64. Defaults to MAX_TURN_BASE64 (20,971,520). */
  maxTurnBase64: number;
}

/** Optional image limits and rules for projection, history and preview formats. */
export interface ImagePolicy extends Partial<ImageLimits> {
  /** User image history policy. Defaults to all. */
  user?: "all" | "current-turn";
  /** Tool image history policy. Defaults to current-turn. */
  tool?: "all" | "current-turn";
  /** Allow a later vision request to reuse user images marked no-vision. Defaults to false. */
  restoreUserNoVision?: boolean;
  /** Use images-only for unlabeled batches and non-inline previews. Defaults to labeled. */
  toolImageBatch?: "labeled" | "images-only";
  /** Accept GIF only for previews without an explicit retention request. Defaults to false. */
  allowGifToolPreview?: boolean;
}

/** Policy for removing large tool receipts from later model requests. */
export interface OffloadConfig {
  /** Offload above this length, default 500. Nonpositive values disable automatic offload only. */
  autoMinChars?: number;
  /**
   * Optional soft limit in UTF-16 units for current main-loop tool result text, including reduction
   * markers. Positive safe integer. Kept receipts and images are preserved. Omit for no turn limit.
   */
  turnMaxChars?: number;
}

/** Event properties available when selecting model ports. */
export interface TurnModelInput {
  by: TurnEvent["by"];
  source: string;
  turnKind: string;
  conversation: string;
  replyTo: Reply["to"];
}

/** Properties supplied when overriding the round limit. */
export type TurnMaxRoundsInput = Pick<TurnModelInput, "by" | "turnKind" | "replyTo">;

/** Retain original images from the most recent user turns and substitute references for older ones. */
export interface UserImageOffloadConfig { keepRecentUserTurns: number }

/** Conversation and trigger for an independent compression model choice. */
export interface CompressionModelInput {
  conversation: string;
  trigger: "automatic" | "manual";
}

/** A host-tracked turn or compression operation. */
export type AgentOperation =
  | { kind: "turn"; turnKind: string }
  | { kind: "compress" };

/** Model and preset metadata for host diagnostics. */
export interface ModelSelectionDiagnostic {
  model?: string;
  presetId?: string;
  presetName?: string;
  provider?: string;
}

/** Events describing turn progress and actual model selection. */
export type TurnDiagnostic = { eventId: string; conversation: string } & (
  | { phase: "started"; source: string; turnKind: string; parentEventId?: string }
  | { phase: "accepted"; at: number }
  | { phase: "settled"; outcome: TurnOutcome["kind"]; reason?: string; action?: "queued" | "dropped";
      elapsedMs: number }
  | { phase: "model"; purpose: ModelErrorInfo["purpose"]; target: ModelErrorInfo["target"];
      selection?: Readonly<ModelSelectionDiagnostic>; actualModel?: string }
);

/** Stable identifiers for non-fatal kernel diagnostics. */
export type AgentWarningCode =
  | "UNUSED_SLOT"
  | "ORPHAN_APPEND_TO_USER"
  | "UNREGISTERED_MESSAGE_KIND"
  | "CORRUPT_MESSAGE_KIND_READING"
  | "COMPRESSION_THRESHOLD_BELOW_BASELINE"
  | "TURN_TOOL_BUDGET_EXCEEDED"
  | "SQLITE_MULTIPLE_AGENTS";

/** Non-fatal kernel diagnostic. Branch on the stable code because the message may change. */
export interface AgentWarning {
  code: AgentWarningCode;
  /** First over-budget round of a main turn. Counts exclude images and kernel instructions. */
  toolBudget?: {
    maxChars: number; inputChars: number; projectedChars: number; overflowChars: number;
    elided: number; truncated: number; kept: number;
  };
  slot?: string;
  message: string;
  conversation?: string;
  messageId?: number;
  kind?: string;
}

/** Host-provided ports, routing policies and observation callbacks. */
export interface AgentPlugs {
  /** Replaces process.emitWarning. Reporter exceptions and rejections are isolated. */
  onWarning?(warning: Readonly<AgentWarning>): void;
  /** Select a history image policy based on the current turn and available tools. */
  readUserImageOffload?(input: Readonly<TurnModelInput & { tools: readonly string[] }>):
    UserImageOffloadConfig | false | undefined;
  /** Default streaming model port. */
  model: ModelPort;
  /** Override the tool-round ceiling for the current turn. */
  readMaxToolRounds?(input: Readonly<TurnMaxRoundsInput>): number | undefined;
  /** Override the automatic receipt offload threshold. */
  readOffloadAutoMinChars?(): number | false | undefined;
  /** Global backup for eligible requests without an explicitly selected primary. */
  fallbackModel?: ModelPort;
  /**
   * Replace modelRetry for each logical request. An absent, invalid or throwing result permits one primary
   * attempt.
   */
  readModelRetry?(): ModelRetryPolicy | undefined;
  /** Choose a backup for eligible requests. Returning undefined, the primary or throwing disables fallback. */
  selectFallbackModel?(input: Readonly<TurnModelInput>): ModelPort | undefined;
  /** Select once after dequeue. Returning a port excludes the global backup for this turn. */
  selectTurnModel?(input: Readonly<TurnModelInput>): ModelPort | undefined;
  /** Choose the compression port independently of turn routing. */
  selectCompressionModel?(input: Readonly<CompressionModelInput>): ModelPort | undefined;
  /** Observe request failures and the retry decision, including the raw exception. */
  onModelError?(info: ModelErrorInfo): void | Promise<void>;
  /** One notification per request id and attempt, including usage also reflected in a successful outcome. */
  onModelAttempt?(info: Readonly<ModelAttemptInfo>): void | Promise<void>;
  /** Receive classified metadata for a model response. */
  onModelResponseDiagnostic?(info: ModelResponseDiagnosticInfo): void | Promise<void>;
  /** Inspect the projected request and optionally observe transport events. */
  onContextAttempt?(info: ContextAttempt): TransportObserver | undefined;
  onTurnDiagnostic?(info: Readonly<TurnDiagnostic>): void;
  store: AgentStore;
  clock: Clock;
  /** Static replacements for registered prompt templates. */
  promptOverrides?: Record<string, string>;
  /** Read host-validated overrides for dynamically resolved prompts. */
  readPromptOverride?(key: string): string | undefined;
  /** Begin tracking an operation and return a synchronous release callback for use after observers finish. */
  beginOperation?(operation: Readonly<AgentOperation>): () => void;
  /** Receive isolated errors, including raw tool exceptions. Reporter failures do not change the outcome. */
  onHookError?(info: HookErrorInfo): void;
  /** Awaited after a delivery commits and before mechanism observers. Failures go to onHookError. */
  onDelivered?(message: DeliveredMessage): void | Promise<void>;
}

/** Timer identity, revision and failure phase for diagnostics. */
export type TimerErrorContext = {
  owner: string;
  key: string;
  revision: number;
  scheduledAt: number;
} & (
  | { phase: "handler"; handlerOutcome: "threw" }
  | { phase: "completion"; handlerOutcome: "returned" | "threw"; pausedRevision: number }
);

/** Scheduling operation that failed and paused dispatch. */
export interface SchedulerErrorContext {
  phase: "scan" | "arm" | "recover";
  paused: true;
}

/** Current scheduler state, with a failure phase when paused. */
export type SchedulerStatus =
  | { state: "running" }
  | { state: "paused"; phase: SchedulerErrorContext["phase"] }
  | { state: "closed" };

/** A failure reported to the host without replacing the operation's result. */
export interface HookErrorInfo {
  /**
   * Tool name for tool and confirmer errors, handler id for timers, slot id for slots, or the failing hook or
   * mechanism id.
   */
  hook: string;
  /**
   * The tool phase covers confirm and execute exceptions. Host delivery failures use delivery and mechanism
   * observers use onDelivered.
   */
  at: "afterTurn" | "onSessionLoad" | "aroundTool" | "slot" | "onCompress" | "delivery" | "timer" | "scheduler"
    | "onModelAttempt" | "onModelError" | "onDelivered"
    | "tool" | "confirmer" | "inputContext" | "onClose" | "beforeConversationRemove" | "afterConversationRemove";
  /** The original thrown value. Treat it as sensitive. */
  error: unknown;
  /** Timer identity and phase for correlating a failure with its schedule. */
  timer?: TimerErrorContext;
  scheduler?: SchedulerErrorContext;
}

/** An incoming event, its input and reply destination. */
export interface TurnEvent {
  id: string;
  by: "user" | "self" | "system";
  speaker?: Speaker;
  source: string;
  /** Nonempty name registered in the manifest. */
  turnKind: string;
  conversation: string;
  /** Attachments precede text. An empty array is equivalent to omission. */
  input: { text: string; attachments?: ContentPart[] };
  reply: Reply;
  signal?: AbortSignal;
  /** Without a confirmer, calls requiring fresh approval are skipped. */
  confirmer?: ToolConfirmer;
}

/** Reject delivery if the user has supplied newer input. */
export type DeliverGuard =
  | "none"
  /** Compare the latest user row across the store with the row at dispatch. */
  | "since-wake"
  /** Compare user row IDs within the target conversation from dispatch or post through insertion. */
  | { since: "wake"; scope: "conversation" }
  /** Check this conversation for user input after the supplied time. */
  | { userSpokeSince: number };

/**
 * Controls storage and host notification. For deliver and record, onceKey is unique
 * across the entire store, shared with delivery.post and timeline.append.
 */
export type Reply =
  /** Store the turn in the conversation. */
  | { to: "inline" }
  /** Return the response without storing the turn. */
  | { to: "caller" }
  /** Store the final assistant reply and notify the host. */
  | { to: "deliver"; guard?: DeliverGuard; onceKey?: string }
  /** Store only the final reply under a registered assistant kind without delivery. */
  | { to: "record"; kind: string; guard?: DeliverGuard; onceKey?: string };

/** The stored id or the reason delivery was skipped. */
export type Delivered = { messageId: number } | { dropped: "stale" | "duplicate" };

/** A message that has committed before delivery callbacks begin. */
export interface DeliveredMessage {
  conversation: string;
  messageId: number;
  kind: string;
  content: string;
  reasoning?: string;
  onceKey?: string;
  createdAt: number;
  /** Triggering event. Direct posts have no turn kind. */
  event: { id: string; by: "user" | "self" | "system"; source: string; turnKind?: string };
}

/** Queue a host-supplied message without requesting a model response. */
export interface DeliveryPost {
  id: string;
  by: "user" | "self" | "system";
  source: string;
  conversation: string;
  content: string;
  reasoning?: string;
  guard?: DeliverGuard;
  /** Unique across the entire store, shared with deliver, record and timeline.append. */
  onceKey?: string;
}

/**
 * Final turn result. A spoken or silent outcome includes images only when content or preview images were
 * unsent.
 */
export type TurnOutcome = (
  /** roundLimitReached marks a forced final response. Delivery status is present for deliver and record destinations. */
  | { kind: "spoke"; text: string; model: string; roundLimitReached?: true; reasoning?: string; usage?: ModelUsage; delivered?: Delivered; images?: { unsent: UnsentImage[] } }
  | {
    kind: "silent";
    reason?: string;
    next?: Readonly<Record<string, unknown>>;
    model: string;
    reasoning?: string;
    usage?: ModelUsage;
    images?: { unsent: UnsentImage[] };
  }
  /** The by field identifies the gate that stopped the turn. */
  | { kind: "gated"; by: string; action: "queued" | "dropped" }
  /** The error contains the original message. Mechanism failures may also identify their source. */
  | { kind: "failed"; reason: FailureReason; error: string; by?: { id: string; mechanism: string } }
) & { acceptedInput?: AcceptedInputRef };

/** Distinguishes cancellation, invalid input, model failure, mechanism failure and unexpected kernel errors. */
export type FailureReason = "cancelled" | "invalid" | "model" | "mechanism" | "internal";

/** Public stream of model output, tool receipts, compression and completion events. */
export type TurnChunk = Exclude<ModelChunk, ModelMetadata> | ModelMetadata
  | { type: "input_accepted"; input: AcceptedInputRef }
  | { type: "tool_start"; call: ToolCall }
  /** Text and ordinary content image counts after validation. Preview delivery is tracked in the outcome. */
  | {
      type: "tool_result";
      call: ToolCall;
      content: string;
      /** Validated content images. Zero if all were rejected. Absent for text-only results. */
      images?: number;
      /** Rejected content images, excluding previews and model capability decisions. Omitted when zero. */
      droppedImages?: number;
      isError?: boolean;
      /** Text and null image placeholders in original block order when includeToolStart is enabled. */
      displayParts?: (string | null)[];
    }
  | { type: "compress"; phase: "start" }
  | { type: "compress"; phase: "end"; ok: boolean }
  | { type: "done" };

/** Optional stream events and limits for unread chunks. */
export interface TurnStreamOptions {
  /** Include tool_start events and positional receipt display parts. */
  includeToolStart?: true;
  /** Emit the accepted input reference when available. */
  includeAcceptedInput?: true;
  /** Maximum unread chunks. Defaults to 32768 and must be a positive safe integer. */
  maxBufferedChunks?: number;
  /** Maximum unread UTF-8 JSON bytes. Defaults to 1 MiB and must be a positive safe integer. */
  maxBufferedBytes?: number;
}

/** Options for one dispatch, including retry identity and streaming. */
export interface DispatchOptions {
  /** Assign a stable speaker in the initial acceptance transaction. Retries reuse the stored row. */
  acceptSpeaker?: () => Speaker;
  /** Store tool execution outcomes for inline receipts. */
  recordToolOutcomes?: true;
  /** Original accepted event id in the same conversation. Use a fresh event id and exclusive store ownership. */
  retryOf?: string;
  diagnosticParentEventId?: string;
  /** Pass false for outcome only. Bounded buffering is enabled by default. */
  stream?: false | TurnStreamOptions;
}

/** Execution status recorded for a tool receipt, including interrupted calls. */
export type StoredToolOutcome = "succeeded" | "failed" | "not_run" | "unknown";

/** Independent access to the event stream and final outcome. */
export interface TurnHandle {
  /** Single consumer. Ending iteration releases the stream without cancelling the turn. Always await outcome. */
  stream: AsyncIterable<TurnChunk>;
  outcome: Promise<TurnOutcome>;
}

/** Tool schema exposed for a host-initiated call. */
export interface ExternalToolSpec extends ToolSpec {
  actions?: readonly string[];
}

/** Run a tool outside a model turn in an existing conversation. */
export interface ExternalToolRequest {
  conversation: string;
  turnKind: string;
  source: string;
  grants: readonly ToolGrant[];
  call: { name: string; args: unknown };
  signal?: AbortSignal;
  /** Return false to prevent confirmation and execution with the proposed arguments. */
  guard?: (call: Readonly<ToolCallView>) => boolean;
}

/** Live agent instance with per-conversation queues and shared storage. */
export interface Agent {
  /** Read typed exports using the original mechanism object without mounting it again. */
  use<E>(mech: Mechanism<E>): E;
  /** Inspect or invoke tools directly under explicit grants. */
  readonly tools: {
    catalog(turnKind: string, grants?: readonly ToolGrant[]): ExternalToolSpec[];
    run(request: ExternalToolRequest): Promise<ToolResult>;
  };
  readonly id: string;
  /** Read the committed timeline. */
  readonly timeline: TimelineReader;
  /** Check retry eligibility under the current image limits. Dispatch checks again inside the queue. */
  readonly inputRetryStatus: (conversation: string, id: string, attemptId: string, source: string, turnKind: string) =>
    | "retry_not_accepted" | "retry_source_mismatch" | "retry_state_changed" | "retry_tool_started"
    | "retry_not_latest" | "retry_summarized" | "ready";
  /** Run a synchronous edit only when the conversation is idle. Writes can share the store transaction. */
  editHistory<T>(conversation: string, change: (history: ConversationHistoryEditor) => T):
    Promise<{ ok: true; value: T } | { ok: false; reason: "busy" }>;
  /** Manage persistent tool approvals. */
  readonly toolPermits: {
    list(): ToolPermit[];
    revoke(tool: string, key: string): void;
  };
  readonly context: {
    /** Last assembly ledger per conversation, held in memory. */
    ledger(conversation: string): ContextLedgerEntry | undefined;
    /** Invalidate affected snapshots between turns after a context change commits. */
    invalidateSlots(ids: readonly string[]): void;
  };
  /** Agent-wide limits. Each turn takes a snapshot when it starts running, after queueing. */
  readonly images: {
    /** Return a copy of the four current limits for display or preflight validation. */
    settings(): ImageLimits;
    /** Validate and persist the supplied overrides together. Return the complete effective limits. */
    configure(patch: Partial<ImageLimits>): ImageLimits;
    /** Restore one or all manifest defaults. An invalid resulting pair of size limits leaves settings unchanged. */
    reset(field?: keyof ImageLimits): ImageLimits;
  };
  /**
   * Changes apply on the next turn. Without compression, settings returns undefined and configure and reset
   * throw.
   */
  readonly compress: {
    summary(conversation: string): Readonly<ConversationSummary> | undefined;
    /** Check current rebuild eligibility. Does not guarantee complete history. Queued rebuilds recheck. */
    canRebuildFromStoredRows(conversation: string): boolean;
    executions(conversation: string, options?: { limit?: number; before?: number }): AuxiliaryExecution[];
    now(conversation: string, options?: CompressNowOptions): Promise<CompressNowResult>;
    settings(): CompressSettings | undefined;
    configure(patch: Partial<CompressSettings>): CompressSettings;
    reset(field?: keyof CompressSettings): CompressSettings;
  };
  /** Persisted switch settings take effect on the next turn. */
  readonly switches: {
    /** Mechanisms and slots in registration order, excluding recap. */
    list(): SwitchState[];
    /** Throws for an unknown or non-switchable target. */
    set(target: SwitchTarget, on: boolean, options?: { confirmed?: boolean }): SwitchResult;
    /** Restore the declared default with the same red-level confirmation rules. */
    reset(target: SwitchTarget, options?: { confirmed?: boolean }): SwitchResult;
  };
  readonly conversations: {
    /** Create an empty conversation. Omit the id for a UUID. Existing ids are rejected. */
    create(id?: string): ConversationInfo;
    /** Queue behind the parent's existing turns and copy its committed view into an independent conversation. */
    fork(from: string, options?: { id?: string }): Promise<ConversationInfo>;
    get(id: string): ConversationInfo | undefined;
    /** List stored conversations without triggering session load. */
    list(): ConversationInfo[];
    /** Remove after queued turns finish. Missing conversations are ignored. */
    remove(id: string): Promise<void>;
  };
  /**
   * Queue a supplied reply without a model call, creating the conversation if needed. Delivery guards and keys
   * apply.
   */
  readonly delivery: { post(item: DeliveryPost): Promise<Delivered> };
  readonly models: {
    /** Read declared capabilities without probing the ports. */
    capabilities(): { primary: Required<ModelCapabilities>; fallback?: Required<ModelCapabilities> };
    /** Send a synthetic image directly to a selected port. Closing the agent cancels the probe. */
    probeVision(options?: VisionProbeOptions): Promise<VisionProbeResult>;
    probePortVision(port: ModelPort, options?: { signal?: AbortSignal }): Promise<Omit<VisionProbeResult, "target">>;
  };
  /** Inspect all registered schedules and scheduler state. */
  readonly timers: { list(): TimerInfo[]; status(): SchedulerStatus; resume(): void; inFlight(): number };
  /**
   * Refuse new work, abort turns and timers, drain active work, then run onClose hooks.
   * Use the execution signal to unblock tools. Close the store separately.
   * Never await close inside a hook or tool it waits for.
   */
  close(): Promise<void>;
  /** Describe the assembly as serializable data, reading current switches and compression settings. */
  describe(): AgentDescription;
  /** Queue an event for its conversation and return a stream and outcome handle. */
  dispatch(event: TurnEvent, options?: DispatchOptions): TurnHandle;
}

/** Synchronous edits available within an idle conversation transaction. */
export interface ConversationHistoryEditor {
  replaceText(id: number, content: string): void;
  /** Also removes linked context. Newly split tool rounds cause rollback at transaction end. */
  deleteMessages(ids?: readonly number[]): void;
  invalidateSummary(includeRevisions: boolean): void;
  remove(): void;
  fork(id: string, through: number, ids: readonly number[]): {
    conversation: ConversationInfo;
    sourceToTarget: ReadonlyMap<number, number>;
    /**
     * When true, no summary was copied. Rebuild it from the child's history.
     * If a mechanism uses transition() to hide an already summarized row under an excluded kind,
     * call invalidateSummary() on the parent before forking.
     */
    rebuild: boolean;
  };
}

/** Choose a port and optionally cancel the vision probe. */
export interface VisionProbeOptions { target?: "primary" | "fallback"; signal?: AbortSignal }

/** Observed vision capability compared with the declared setting. */
export interface VisionProbeResult {
  target: "primary" | "fallback";
  /** The probe leaves this setting unchanged. */
  declared: boolean;
  /** A correct color sequence passes. An incorrect answer mismatches. A request refusal is rejected. */
  status: "passed" | "mismatch" | "rejected" | "error";
  answer?: string;
  model?: string;
  error?: { kind: ModelErrorKind; message: string };
}

/** Static registrations and dependencies for one mechanism. */
export interface MechanismInfo {
  id: string;
  title?: string;
  description?: string;
  needs: string[];
  switch?: MechanismSwitch;
  tables: string[];
  kvKeys: { key: string; category: KvKeyDeclaration["category"]; scope: KvKeyDeclaration["scope"] }[];
  /** Registered ids in declaration order. See AgentDescription for details. */
  tools: string[];
  slots: string[];
  messageKinds: string[];
  hooks: string[];
  prompts: string[];
  timerHandlers: string[];
}

/** Slot identity, owner and refresh policy. */
export interface SlotInfo { id: string; owner: string; refresh: SlotRefresh; switchLevel?: SwitchLevel }

/** A tool projected for a particular turn kind. */
export interface ToolPageEntry {
  name: string;
  owner: string;
  /** Default tools declare the turn kind. Borrowed tools are granted by the turn kind. */
  source: "default" | "borrowed";
  actions?: string[];
  limit?: number;
  confirm: boolean;
  /** Schema sent to the model. */
  description: string;
  parameters: Record<string, unknown>;
}

/** Resolved configuration for one turn kind. */
export interface TurnKindInfo {
  id: string;
  allowSpokeCommit: boolean;
  allowDynamicFallback: boolean;
  allowEmptyReply?: true;
  modelView?: string;
  /** Includes inherited areas. The extends field records the parent. */
  layout: { extends?: string; system: (LayoutItem | CacheBreak)[]; prefix: LayoutItem[]; suffix: LayoutItem[] };
  maxToolRounds: number;
  /** Startup tool projection before runtime switch filtering. */
  tools: ToolPageEntry[];
}

/** Registration details and projection rules for a timeline kind. */
export interface MessageKindInfo {
  id: string;
  owner: string;
  author: MessageAuthor;
  role: Message["role"];
  seen: boolean;
  model: Exclude<ModelReading, AppendToUserReading> | Pick<AppendToUserReading, "as">;
  becomes: string[];
}

/** Registration and ownership details for a hook. */
export interface HookInfo {
  id: string;
  owner: string;
  at: HookDeclaration["at"];
  kind: "gate" | "observe";
  stage?: "before" | "main";
  turnKinds?: string[];
}

/** Prompt metadata and resolved template. */
export interface PromptInfo extends Required<PromptEntry> {
  owner: string;
  overridden: boolean;
  /** Effective template before variable substitution. */
  value: string;
}

/** Serializable inventory returned by agent.describe(). */
export interface AgentDescription {
  modelViews: { id: string; owner: string }[];
  id: string;
  timezone: string;
  mechanisms: MechanismInfo[];
  slots: SlotInfo[];
  turnKinds: TurnKindInfo[];
  messageKinds: MessageKindInfo[];
  unregisteredMessageKinds: UnregisteredMessageKindInfo[];
  hooks: HookInfo[];
  inputContext: { id: string; owner: string; turnKinds: string[] }[];
  gateOrder: string[];
  prompts: PromptInfo[];
  switches: SwitchState[];
  /** Present only when compression is configured. */
  compress?: CompressSettings;
}
