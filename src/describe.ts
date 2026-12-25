import type { Assembly } from "./mechanism.js";
import type { TurnKindPlan } from "./tools.js";
import { copyLayoutItem } from "./slot-layout.js";
import type { AgentDescription, CacheBreak, HookDeclaration, HookInfo, Mechanism, MechanismInfo, MessageKindInfo, PromptEntry, SlotDeclaration, ToolPageEntry, TurnKindDeclaration, TurnKindInfo } from "./types.js";

type Static = Omit<AgentDescription, "switches" | "compress" | "unregisteredMessageKinds">;

interface DescribeInput {
  id: string;
  timezone: string;
  mechanisms: Mechanism<unknown>[];
  assembly: Assembly;
  slots: { slot: SlotDeclaration; owner: string }[];
  layoutOf(kind: string): TurnKindInfo["layout"] | undefined;
  turnKinds: Record<string, TurnKindDeclaration>;
  plans: Map<string, TurnKindPlan>;
  kinds: MessageKindInfo[];
  gateOrder: string[];
  prompts: { entry: Required<PromptEntry>; overridden: boolean; value: string }[];
}

// 参数表最终以 JSON 发给模型：按 JSON 往返，交回的就是模型看到的那份。
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function hookInfo(hook: HookDeclaration, owner: string): HookInfo {
  return {
    id: hook.id, owner, at: hook.at, kind: hook.kind,
    ...("stage" in hook ? { stage: hook.stage } : {}),
    ...("turnKinds" in hook && hook.turnKinds !== undefined ? { turnKinds: [...hook.turnKinds] } : {}),
  };
}

// 启动末尾调一次：装卸要重启，这些之后不会变。
export function describeStatic(input: DescribeInput): Static {
  const { assembly } = input;
  const ofOwner = <T extends { owner: string }>(list: T[], id: string, name: (item: T) => string) => list.filter(item => item.owner === id).map(name);
  const mechanisms: MechanismInfo[] = input.mechanisms.map(mechanism => ({
    id: mechanism.id,
    ...(mechanism.title !== undefined ? { title: mechanism.title } : {}),
    ...(mechanism.description !== undefined ? { description: mechanism.description } : {}),
    needs: mechanism.needs.map(need => need.id),
    ...(mechanism.switch ? { switch: { ...mechanism.switch } } : {}),
    tables: [...(mechanism.storage.tables ?? [])],
    // 只给声明，不读值：值归各机制自己的接口，secret 更不能从通用读口带出去。
    kvKeys: Object.entries(mechanism.storage.keys ?? {}).map(([key, declaration]) => ({ key, category: declaration.category, scope: declaration.scope })),
    tools: ofOwner(assembly.tools, mechanism.id, item => item.tool.name),
    slots: ofOwner(assembly.slots, mechanism.id, item => item.slot.id),
    messageKinds: ofOwner(assembly.messageKinds, mechanism.id, item => item.kind.id),
    hooks: ofOwner(assembly.hooks, mechanism.id, item => item.hook.id),
    prompts: [...assembly.promptOwners].filter(([, owner]) => owner === mechanism.id).map(([key]) => key),
    timerHandlers: ofOwner(assembly.timerHandlers, mechanism.id, item => item.handler.id),
  }));
  const turnKinds: TurnKindInfo[] = Object.entries(input.turnKinds).map(([id, declaration]) => {
    const plan = input.plans.get(id) as TurnKindPlan;
    const layout = input.layoutOf(id) ?? { system: [], prefix: [], suffix: [] };
    const tools: ToolPageEntry[] = [...plan.tools.values()].map((item, index) => ({
      name: item.tool.name, owner: item.owner, source: item.source,
      ...(item.actions ? { actions: [...item.actions] } : {}),
      ...(item.limit !== undefined ? { limit: item.limit } : {}),
      confirm: typeof item.tool.confirm === "function",
      description: plan.specs[index].description,
      parameters: json(plan.specs[index].parameters),
    }));
    return {
      id,
      allowSpokeCommit: plan.allowSpokeCommit,
      allowDynamicFallback: plan.allowDynamicFallback,
      ...(plan.allowEmptyReply ? { allowEmptyReply: true as const } : {}),
      ...(declaration.modelView !== undefined ? { modelView: declaration.modelView } : {}),
      layout: {
        ...(declaration.layout?.extends !== undefined ? { extends: declaration.layout.extends } : {}),
        // CACHE_BREAK 是冻结的共享对象，换成普通对象交出去。
        system: layout.system.map(copyLayoutItem),
        prefix: layout.prefix.map(copyLayoutItem),
        suffix: layout.suffix.map(copyLayoutItem),
      },
      maxToolRounds: plan.maxToolRounds,
      tools,
    };
  });
  return {
    id: input.id,
    modelViews: assembly.modelViews.map(({ declaration, owner }) => ({ id: declaration.id, owner })),
    timezone: input.timezone,
    mechanisms,
    slots: input.slots.map(({ slot, owner }) => ({ id: slot.id, owner, refresh: { ...slot.refresh }, ...(slot.switchLevel !== undefined ? { switchLevel: slot.switchLevel } : {}) })),
    turnKinds,
    messageKinds: input.kinds,
    hooks: assembly.hooks.map(({ hook, owner }) => hookInfo(hook, owner)),
    inputContext: assembly.inputContext.map(({ declaration, owner }) => ({
      id: declaration.id, owner, turnKinds: [...declaration.turnKinds],
    })),
    gateOrder: [...input.gateOrder],
    prompts: input.prompts.map(({ entry, overridden, value }) => ({
      key: entry.key, title: entry.title, purpose: entry.purpose, level: entry.level, placeholders: [...entry.placeholders], default: entry.default,
      owner: input.assembly.promptOwners.get(entry.key) ?? "kernel", overridden, value,
    })),
  };
}
