import type { AgentStore, Clock, ImageLimits, ImagePolicy } from "./types.js";

/** Default maximum base64 characters per image. */
export const MAX_IMAGE_BASE64 = 10 * 1024 * 1024;
/** Default maximum images in one user attachment list. */
export const MAX_USER_IMAGES = 4;
/** Default maximum ordinary image positions per tool receipt. Previews use the remaining turn budget. */
export const MAX_TOOL_IMAGES = 4;
/** Default maximum base64 characters across newly supplied images in a turn. */
export const MAX_TURN_BASE64 = 20 * 1024 * 1024;

const defaultLimits: ImageLimits = {
  maxUserImages: MAX_USER_IMAGES,
  maxToolImages: MAX_TOOL_IMAGES,
  maxImageBase64: MAX_IMAGE_BASE64,
  maxTurnBase64: MAX_TURN_BASE64,
};

const fields = Object.keys(defaultLimits) as (keyof ImageLimits)[];
const key = { owner: "kernel", key: "images" } as const;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

export function isLimitField(name: unknown): name is keyof ImageLimits {
  return typeof name === "string" && Object.hasOwn(defaultLimits, name);
}

function readPatch(value: Record<string, unknown>): Partial<ImageLimits> {
  const limits: Partial<ImageLimits> = {};
  for (const field of fields) {
    const limit = value[field];
    if (limit === undefined) continue;
    if (!isPositiveSafeInteger(limit)) throw new Error(`images.${field} must be a positive safe integer`);
    limits[field] = limit;
  }
  return limits;
}

function checkSizePair(limits: ImageLimits): ImageLimits {
  if (limits.maxTurnBase64 < limits.maxImageBase64) {
    throw new Error(`images.maxTurnBase64 (${limits.maxTurnBase64}) must be at least images.maxImageBase64 (${limits.maxImageBase64}). Set both limits together if needed.`);
  }
  return limits;
}

export function checkLimits(value: Record<string, unknown>): ImageLimits {
  return checkSizePair({ ...defaultLimits, ...readPatch(value) });
}

export class ImageSettingsStore {
  private readonly defaults: ImageLimits;

  constructor(private readonly store: AgentStore, private readonly clock: Clock, private readonly policy: Required<ImagePolicy>) {
    this.defaults = { ...defaultLimits };
    for (const field of fields) this.defaults[field] = policy[field];
  }

  current(): ImageLimits {
    return { ...this.defaults, ...this.overrides() };
  }

  snapshot(): Required<ImagePolicy> {
    return { ...this.policy, ...this.current() };
  }

  configure(patch: unknown): ImageLimits {
    if (!isRecord(patch)) throw new Error("Image limits must be an object");
    for (const field of Object.keys(patch)) {
      if (!isLimitField(field)) throw new Error(`Unknown image limit: ${field}`);
    }
    return this.save({ ...this.overrides(), ...readPatch(patch) });
  }

  reset(field?: keyof ImageLimits): ImageLimits {
    if (field === undefined) return this.save({});
    if (!isLimitField(field)) throw new Error(`Unknown image limit: ${field}`);
    const next = this.overrides();
    delete next[field];
    return this.save(next);
  }

  private save(next: Partial<ImageLimits>): ImageLimits {
    const limits = checkSizePair({ ...this.defaults, ...next });
    if (Object.keys(next).length) this.store.writeKv("agent", key, JSON.stringify(next), this.clock.now());
    else this.store.deleteKv("agent", key);
    return limits;
  }

  private overrides(): Partial<ImageLimits> {
    const text = this.store.readKv("agent", key);
    if (text === undefined) return {};
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return {}; }
    if (!isRecord(raw)) return {};
    const saved: Partial<ImageLimits> = {};
    for (const field of fields) {
      const value = raw[field];
      if (isPositiveSafeInteger(value)) saved[field] = value;
    }
    // 更换清单后单项覆盖可能与另一项默认值冲突。读取时只回退这对上限，不改库。
    const limits = { ...this.defaults, ...saved };
    if (limits.maxTurnBase64 < limits.maxImageBase64) {
      delete saved.maxImageBase64;
      delete saved.maxTurnBase64;
    }
    return saved;
  }
}
