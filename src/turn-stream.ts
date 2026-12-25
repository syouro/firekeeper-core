import type { DispatchOptions, TurnChunk } from "./types.js";

/** A stream buffer or serialization failure. The turn continues and its outcome remains available. */
export class TurnStreamError extends Error {
  constructor(
    readonly code: "buffer-overflow" | "chunk-size-error",
    readonly maxBufferedChunks: number,
    readonly maxBufferedBytes: number,
  ) {
    super(code === "buffer-overflow" ? "Turn stream buffer limit exceeded. Output is incomplete" : "Cannot measure turn stream chunk size. Output is incomplete");
    this.name = "TurnStreamError";
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function limit(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number") throw new TypeError(`${name} must be a number`);
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

export class TurnStream implements AsyncIterable<TurnChunk> {
  private readonly pending: { chunk: TurnChunk; bytes: number }[] = [];
  private bufferedBytes = 0;
  private waiting?: {
    resolve(step: IteratorResult<TurnChunk>): void;
    reject(error: TurnStreamError): void;
  };
  private claimed = false;
  private ended = false;
  private closed = false;
  private error?: TurnStreamError;
  private readonly maxBufferedChunks: number;
  private readonly maxBufferedBytes: number;
  private readonly includeToolStart: boolean;
  private readonly includeAcceptedInput: boolean;

  constructor(options?: DispatchOptions) {
    if (options !== undefined && !object(options)) throw new TypeError("Dispatch options must be an object");
    const config = options?.stream;
    if (config !== undefined && config !== false && !object(config)) throw new TypeError("stream must be false or a configuration object");
    this.maxBufferedChunks = limit(config === false ? undefined : config?.maxBufferedChunks, 32_768, "maxBufferedChunks");
    this.maxBufferedBytes = limit(config === false ? undefined : config?.maxBufferedBytes, 1_048_576, "maxBufferedBytes");
    this.closed = config === false;
    this.includeToolStart = config !== false && config?.includeToolStart === true;
    this.includeAcceptedInput = config !== false && config?.includeAcceptedInput === true;
  }

  push(chunk: TurnChunk): void {
    if (this.closed || this.ended || this.error) return;
    if (chunk.type === "tool_start" && !this.includeToolStart) return;
    if (chunk.type === "input_accepted" && !this.includeAcceptedInput) return;
    let bytes: number;
    try {
      if ("call" in chunk) chunk = { ...chunk, call: structuredClone(chunk.call) };
      bytes = Buffer.byteLength(JSON.stringify(chunk), "utf8");
    }
    catch { this.fail("chunk-size-error"); return; }
    if (bytes > this.maxBufferedBytes || (!this.waiting &&
      (this.pending.length >= this.maxBufferedChunks || this.bufferedBytes + bytes > this.maxBufferedBytes))) {
      this.fail("buffer-overflow");
      return;
    }
    if (this.waiting) {
      const { resolve } = this.waiting;
      this.waiting = undefined;
      resolve({ done: false, value: chunk });
    } else {
      this.pending.push({ chunk, bytes });
      this.bufferedBytes += bytes;
    }
  }

  finish(): void {
    this.ended = true;
    this.waiting?.resolve({ done: true, value: undefined });
    this.waiting = undefined;
  }

  private fail(code: TurnStreamError["code"]): void {
    this.error = new TurnStreamError(code, this.maxBufferedChunks, this.maxBufferedBytes);
    this.pending.length = 0;
    this.bufferedBytes = 0;
    this.waiting?.reject(this.error);
    this.waiting = undefined;
  }

  private async next(): Promise<IteratorResult<TurnChunk>> {
    if (this.closed) return { done: true, value: undefined };
    if (this.error) throw this.error;
    if (this.waiting) throw new TypeError("Only one next call can be pending on a turn stream");
    const entry = this.pending.shift();
    if (entry) {
      this.bufferedBytes -= entry.bytes;
      return { done: false, value: entry.chunk };
    }
    if (this.ended) return { done: true, value: undefined };
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; });
  }

  private async release(): Promise<IteratorResult<TurnChunk>> {
    this.closed = true;
    this.error = undefined;
    this.pending.length = 0;
    this.bufferedBytes = 0;
    this.waiting?.resolve({ done: true, value: undefined });
    this.waiting = undefined;
    return { done: true, value: undefined };
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<TurnChunk> {
    if (this.claimed) throw new TypeError("A turn stream allows only one consumer");
    this.claimed = true;
    // async generator 的 return 会排在挂起的 next 后，无法及时释放没有新输出的流。
    return {
      next: () => this.next(),
      return: () => this.release(),
      [Symbol.asyncIterator]() { return this; },
    };
  }
}
