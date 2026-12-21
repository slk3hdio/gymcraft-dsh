/** profile 配置字段。项目 TOML 的同名显式字段仍具有更高优先级。 */
/** 组件扩展值的静态边界保持 unknown，写入前由 isComponentValue 递归校验。 */
export type ComponentValue = unknown
export type ComponentOptions = Readonly<Record<string, ComponentValue>>

export interface Overrides {
  address?: string
  seed?: number
  disable_vanilla_ai?: boolean
  max_actions_per_step?: number
  max_steps?: number
  task?: string
  default_timeout_seconds?: number
  max_timeout_seconds?: number
  max_invalid_retries?: number
  float_precision?: number
  feedback_fields?: readonly string[]
  components?: Record<string, ComponentOptions>
}

/** 键与观测模板的组件标识保持一致。 */
export const feedbackLabels: Record<string, string> = {
  last_actions: "动作结果", "gymcraft:chat": "聊天", "gymcraft:health_log": "受伤记录",
  "gymcraft:self": "自身", "gymcraft:world": "世界", "gymcraft:menu": "菜单",
  "gymcraft:nearby_entities": "附近实体", "gymcraft:nearby_items": "附近掉落物",
  "gymcraft:nearby_blocks": "附近方块", "gymcraft:interesting_blocks": "关注方块",
}

export const defaultFeedback = ["last_actions", "gymcraft:chat", "gymcraft:health_log"]

/** 创建一份独立的内置默认配置，避免界面编辑修改共享数组或组件参数。 */
export function createDefaultOverrides() {
  return {
    address: "localhost:50051",
    task: "Beat the game.",
    disable_vanilla_ai: false,
    max_actions_per_step: 9,
    default_timeout_seconds: 10,
    max_timeout_seconds: 60,
    max_invalid_retries: 3,
    float_precision: 2,
    feedback_fields: [...defaultFeedback],
    components: {
      move_to: { speed: 1 },
      swim_to: { speed: 1 },
      break_block: { reach_distance: 4.5 },
      set_block: { reach_distance: 4.5 },
      pick_up_item: { pickup_reach: 1.5, speed: 1 },
      use_item: { block_reach_distance: 4.5, entity_reach_distance: 3 },
      look_at: { description_max_lines: 8 },
      respawn: { keep_inventory: true },
      nearby_blocks: { max_blocks: 128, max_visited: 256 },
      interesting_blocks: { max_blocks: 128, max_visited: 256 },
      nearby_entities: { radius: 16, max_entities: 512 },
      nearby_items: { radius: 16, max_items: 512 },
      world: { structure_chunk_radius: 4 },
      chat: { max_messages: 16 },
      health_log: { max_records: 16 },
    },
  } satisfies Overrides
}

/** 为旧版或手工编写的部分 profile 配置补齐默认值，组件按参数合并。 */
export function withDefaultOverrides(input: Overrides = {}): Overrides {
  const defaults = createDefaultOverrides()
  const components: NonNullable<Overrides["components"]> = defaults.components
  for (const [id, values] of Object.entries(input.components ?? {})) {
    const key = canonicalComponentId(id)
    components[key] = { ...components[key], ...values }
  }
  return { ...defaults, ...input, components }
}

/** 组件按服务端短名组织，参数类型决定输入控件和校验规则。 */
export const componentFields = [
  ["move_to", "speed", "地面移动速度", "number"],
  ["swim_to", "speed", "游泳速度", "number"],
  ["break_block", "reach_distance", "挖掘距离", "number"],
  ["set_block", "reach_distance", "放置距离", "number"],
  ["pick_up_item", "pickup_reach", "拾取距离", "number"],
  ["pick_up_item", "speed", "拾取移动速度", "number"],
  ["use_item", "block_reach_distance", "方块交互距离", "number"],
  ["use_item", "entity_reach_distance", "实体交互距离", "number"],
  ["look_at", "description_max_lines", "查看描述行数", "integer"],
  ["respawn", "keep_inventory", "复活保留物品", "boolean"],
  ["nearby_blocks", "max_blocks", "附近方块数", "integer"],
  ["nearby_blocks", "max_visited", "附近方块扫描上限", "integer"],
  ["interesting_blocks", "max_blocks", "关注方块数", "integer"],
  ["interesting_blocks", "max_visited", "关注方块扫描上限", "integer"],
  ["nearby_entities", "radius", "实体观测半径", "integer"],
  ["nearby_entities", "max_entities", "附近实体数", "integer"],
  ["nearby_items", "radius", "掉落物观测半径", "integer"],
  ["nearby_items", "max_items", "附近掉落物数", "integer"],
  ["world", "structure_chunk_radius", "结构半径（区块）", "integer"],
  ["chat", "max_messages", "聊天条数", "integer"],
  ["health_log", "max_records", "受伤记录条数", "integer"],
] as const

const knownComponentIds: ReadonlySet<string> = new Set(componentFields.map(([id]) => id))

/** 仅在有效值视图归并内置命名空间，原始文件键仍由工作区读写层单独保留。 */
export function canonicalComponentId(id: string): string {
  const short = id.startsWith("gymcraft:") ? id.slice("gymcraft:".length) : id
  return knownComponentIds.has(short) ? short : id
}

/** 判断一个值能否安全穿过 TOML/JSON/Struct，拒绝 NaN、BigInt、Date 和 undefined。 */
export function isComponentValue(value: unknown): value is ComponentValue {
  if (typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isComponentValue)
  if (typeof value !== "object" || value === null || value instanceof Date) return false
  return Object.values(value).every(isComponentValue)
}

/** 保存前和启动前共用的跨字段检查，不向环境发起请求。 */
export function validateOverrides(input: Overrides): void {
  const { default_timeout_seconds: timeout, max_timeout_seconds: max } = input
  if ((timeout ?? 1) <= 0 || (max ?? 1) <= 0) throw Error("超时必须大于零")
  if (timeout !== undefined && max !== undefined && timeout > max) throw Error("默认超时不能大于最长超时")
  for (const [id, key, kindLabel, type] of componentFields) {
    const value = input.components?.[id]?.[key]
    if (value === undefined) continue
    if (type === "boolean") {
      if (typeof value !== "boolean") throw Error(kindLabel + "需要布尔值")
    } else if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 ||
      (type === "integer" && (!Number.isInteger(value) || value > 2147483647))) {
      throw Error(kindLabel + (type === "integer" ? "需要正整数" : "必须大于零"))
    }
  }
  for (const [id, values] of Object.entries(input.components ?? {})) {
    for (const [key, value] of Object.entries(values)) {
      if (!isComponentValue(value)) throw Error(`组件参数 ${id}.${key} 必须是可 JSON 表示的值`)
    }
  }
}
