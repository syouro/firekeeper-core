import type { AgentManifest, PromptEntry, PromptResolver } from "../types.js";
import { DEFAULTS } from "./defaults.js";
import { PROMPTS_EN } from "./en.js";
import { ENGLISH_METADATA, REGISTRY } from "./registry.js";

type Locale = NonNullable<AgentManifest["locale"]>;

export interface LocalizedPrompts extends PromptResolver {
  readonly labels: Readonly<{ image: string; savedPrefix: string; savedSuffix: string }>;
}

function kernelPrompts(locale: Locale): PromptEntry[] {
  const registered = new Set<string>(REGISTRY.map(entry => entry.key));
  for (const key of Object.keys(DEFAULTS)) {
    if (!registered.has(key)) throw new Error(`Unregistered prompt: ${key}`);
  }
  return REGISTRY.map(entry => {
    if (locale === "en") {
      const [title, purpose] = ENGLISH_METADATA[entry.key];
      return { ...entry, title, purpose, default: PROMPTS_EN[entry.key] };
    }
    const value = DEFAULTS[entry.key];
    if (value === undefined) throw new Error(`Missing default for prompt: ${entry.key}`);
    return { ...entry, default: value };
  });
}

const placeholder = /\{\{(\w+)\}\}/g;

function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(placeholder)].map(match => match[1]))].sort();
}

export class MissingPromptVariable extends Error {
  constructor(key: string, readonly variable: string) {
    super(`Prompt ${key} is missing variable: ${variable}`);
  }
}

function renderTemplate(key: string, value: string, variables: Record<string, string | number>): string {
  return value.replace(placeholder, (_match, name: string) => {
    if (!Object.hasOwn(variables, name) || variables[name] === undefined) throw new MissingPromptVariable(key, name);
    return String(variables[name]);
  });
}

// 页面层须保留所有登记变量；装配层仍允许有意省略变量。
/** Check placeholder syntax and require exactly the declared set of variables. */
export function checkRuntimePrompt(value: string, variables: readonly string[]): boolean {
  const declared = [...new Set(variables)].sort();
  if (placeholdersOf(value).join(",") !== declared.join(",")) return false;
  if (/\{\{|\}\}/.test(value.replace(placeholder, ""))) return false;
  for (const match of value.matchAll(placeholder)) {
    if (value[match.index - 1] === "{" || value[match.index + match[0].length] === "}") return false;
  }
  renderTemplate("runtime", value, Object.fromEntries(declared.map(name => [name, "x"])));
  return true;
}

// mount 的返回值才提供完整文案集合，入口需先交给闭包、再绑定最终解析器。
export function createPromptAccess(): { prompts: PromptResolver; bind(resolver: PromptResolver): void; fail(): void } {
  let resolver: PromptResolver | undefined;
  let failed = false;
  const ready = (): PromptResolver => {
    if (failed) throw new Error("Cannot use the prompt resolver because agent assembly failed");
    if (!resolver) throw new Error("The prompt resolver is unavailable until assembly completes");
    return resolver;
  };
  return {
    prompts: {
      has: key => ready().has(key),
      get: (key, variables) => ready().get(key, variables),
    },
    bind(value) { resolver = value; },
    fail() { failed = true; resolver = undefined; },
  };
}

// 每 agent 一个：核的文案加上机制登记的文案，agent 覆盖叠在最上面；角色层留到 Hearth 迁接时再加。
// placeholders 只给核内部做装配校验，不进对外的 PromptResolver。
export function createPromptResolver(
  entries: PromptEntry[] = [],
  overrides: Record<string, string> = {},
  readOverride?: (key: string) => string | undefined,
  locale: Locale = "en",
): LocalizedPrompts & {
  placeholders(key: string): string[] | undefined;
  entries(): { entry: Required<PromptEntry>; overridden: boolean; value: string }[];
} {
  const registry = new Map<string, Required<PromptEntry>>();
  for (const entry of [...kernelPrompts(locale), ...entries]) {
    if (registry.has(entry.key)) throw new Error(`Duplicate prompt registration: ${entry.key}`);
    const used = placeholdersOf(entry.default);
    const placeholders = entry.placeholders ?? used;
    const declared = [...new Set(placeholders)].sort();
    if (declared.join(",") !== used.join(",")) throw new Error(`Prompt ${entry.key} placeholders differ from the default template. Declared [${declared.join(", ")}], found [${used.join(", ")}]`);
    registry.set(entry.key, {
      ...entry, title: entry.title ?? entry.key, purpose: entry.purpose ?? "Mechanism prompt",
      level: entry.level ?? "green", placeholders: [...placeholders],
    });
  }
  // 覆盖里多出登记之外的占位符，启动时不暴露，要等每次取文案才抛错，回合会一直失败；少用占位符不出错，放行。
  for (const [key, text] of Object.entries(overrides)) {
    const entry = registry.get(key);
    if (!entry) throw new Error(`Override for unregistered prompt: ${key}`);
    const extra = placeholdersOf(text).filter(name => !entry.placeholders.includes(name));
    if (extra.length) throw new Error(`Override for prompt ${key} uses undeclared placeholder ${extra.join(", ")} (declared [${entry.placeholders.join(", ")}])`);
  }
  return {
    labels: Object.freeze(locale === "en"
      ? { image: "[Image]", savedPrefix: "Saved prefix", savedSuffix: "Saved suffix" }
      : { image: "[图片]", savedPrefix: "已保存前缀", savedSuffix: "已保存后缀" }),
    has(key) { return registry.has(key); },
    placeholders(key) { return registry.get(key)?.placeholders; },
    // 核的在前，然后按登记顺序；value 是生效的模板，占位符不替换。
    entries() {
      return [...registry.values()].map(entry => {
        const live = readOverride?.(entry.key);
        const value = live ?? overrides[entry.key] ?? entry.default;
        return { entry, overridden: live !== undefined || Object.hasOwn(overrides, entry.key), value };
      });
    },
    get(key, variables = {}) {
      const entry = registry.get(key);
      if (!entry) throw new Error(`Unregistered prompt: ${key}`);
      const value = readOverride?.(key) ?? overrides[key] ?? entry.default;
      return renderTemplate(key, value, variables);
    },
  };
}
