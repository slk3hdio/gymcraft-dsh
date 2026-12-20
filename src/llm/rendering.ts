import { fileURLToPath } from "node:url"
import nunjucks from "nunjucks"
import type { Observation } from "gymcraft"

type Menu = NonNullable<Observation["menu"]>
type Block = NonNullable<Observation["nearbyBlocks"]>["blocks"][number]
const components = ["self", "world", "nearby_entities", "nearby_blocks", "interesting_blocks",
  "nearby_items", "menu", "chat", "health_log"] as const
type Component = typeof components[number]
const known = new Set(["last_actions"])
for (const name of components) known.add("gymcraft:" + name)

/** 配置数值显示和进入持久工具结果的观测字段。 */
export interface RenderConfig {
  floatPrecision?: number
  feedbackFields?: string[]
}

/** 对二进制浮点的精确值进行十进制舍入，半数取偶，与 Python 定点格式一致。 */
function formatNumber(value: number, precision: number): string {
  if (!Number.isFinite(value)) throw Error("观测中存在非有限数值")
  if (Number.isSafeInteger(value)) return String(value)
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, Math.abs(value))
  const bits = view.getBigUint64(0)
  const exponent = Number(bits >> 52n)
  const mantissa = (bits & ((1n << 52n) - 1n)) + (exponent ? 1n << 52n : 0n)
  const shift = Math.max(1, exponent) - 1075
  const divisor = 1n << BigInt(Math.max(0, -shift))
  const scaled = (mantissa * (10n ** BigInt(precision))) << BigInt(Math.max(0, shift))
  let n = scaled / divisor
  const twice = (scaled % divisor) * 2n
  if (twice > divisor || (twice === divisor && n % 2n)) n++
  if (!n) return "0"
  const digits = String(n).padStart(precision + 1, "0")
  const fraction = precision ? digits.slice(-precision).replace(/0+$/, "") : ""
  return (value < 0 ? "-" : "") + digits.slice(0, digits.length - precision) + (fraction ? "." + fraction : "")
}

/** 按位置及 ID 稳定排列相同距离的方块。 */
function compareBlocks(a: Block, b: Block): number {
  return a.distance - b.distance || a.x - b.x || a.y - b.y || a.z - b.z ||
    (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0)
}

/** 合并相邻且同类的空槽，保留非空槽的物品与计数。 */
function menuContext(menu: Menu) {
  const rows = []
  const slots = menu.slots.toSorted(
    /** 按统一槽位编号排序。 */
    (a, b) => a.slotId - b.slotId)
  for (let i = 0; i < slots.length; i++) {
    const { slotId, category, item } = slots[i]
    if (item) {
      rows.push({ kind: "item", slotId, category, itemId: item.itemId, count: item.count })
      continue
    }
    while (i + 1 < slots.length && !slots[i + 1].item && slots[i + 1].category === category
      && slots[i + 1].slotId === slots[i].slotId + 1) i++
    const end = slots[i].slotId
    rows.push({ kind: "empty", category, range: slotId === end ? String(end) : slotId + "-" + end })
  }
  return { menu, rows,
    properties: menu.properties.toSorted(
      /** 按属性槽排序。 */
      (a, b) => a.dataSlot - b.dataSlot),
    buttons: menu.buttons.toSorted(
      /** 按按钮编号排序。 */
      (a, b) => a.buttonId - b.buttonId),
  }
}

/** 只准备已采样组件，不对记录数量做二次裁剪。 */
function prepare(o: Observation, name: Component): object | undefined {
  switch (name) {
    case "self": return o.self && { state: o.self }
    case "world": return o.world && { world: o.world, structures: o.world.structures }
    case "nearby_entities": return o.nearbyEntities && { entities: o.nearbyEntities.entities.toSorted(
      /** 实体按距离、编号排列。 */
      (a, b) => a.distance - b.distance || a.entityId - b.entityId) }
    case "nearby_blocks": return o.nearbyBlocks && { blocks: o.nearbyBlocks.blocks.toSorted(compareBlocks) }
    case "interesting_blocks": return o.interestingBlocks && { blocks: o.interestingBlocks.blocks.toSorted(compareBlocks) }
    case "nearby_items": return o.nearbyItems && { items: o.nearbyItems.items.toSorted(
      /** 掉落物按距离、编号排列。 */
      (a, b) => a.distance - b.distance || a.entityId - b.entityId) }
    case "menu": return o.menu && menuContext(o.menu)
    case "chat": return o.chat && { messages: o.chat.messages }
    case "health_log": return o.healthLog && { records: o.healthLog.damageRecords }
  }
}

/** 使用随包分发的受信任模板，分别渲染首帧、增量反馈和当前状态。 */
export class ObservationRenderer {
  private readonly env: nunjucks.Environment
  private readonly feedback: Set<string>

  /** 按配置注册显示过滤器，未知组件在连接前报错。 */
  constructor({ floatPrecision = 2, feedbackFields = ["last_actions", "gymcraft:chat", "gymcraft:health_log"] }: RenderConfig = {}) {
    if (!Number.isInteger(floatPrecision) || floatPrecision < 0 || floatPrecision > 100) throw Error("float_precision 须为 0–100 的整数")
    this.feedback = new Set(feedbackFields)
    for (const field of this.feedback) if (!known.has(field)) throw Error("未知反馈字段 " + field)
    const path = fileURLToPath(new URL("./templates/", import.meta.url))
    this.env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path), {
      trimBlocks: true, lstripBlocks: true, autoescape: false, throwOnUndefined: true,
    })
    this.env.addFilter("number",
      /** 按当前精度格式化数值。 */
      (value: number) => formatNumber(value, floatPrecision))
    this.env.addFilter("quote",
      /** 将文本安全转义为单行 JSON 字符串。 */
      (value: string) => JSON.stringify(value))
    this.env.addFilter("bool", String)
  }

  /** 渲染本次所需的字段，动作摘要和游戏刻按配置分离。 */
  private render(o: Observation, mode: "all" | "state" | "feedback"): string {
    /** 判断该组件是否属于本次展示位置。 */
    const include = (id: string) => mode === "all" || this.feedback.has(id) === (mode === "feedback")
    const header = include("last_actions") ? "last_actions" : "header"
    const blocks = [this.env.render("observation/" + header + ".j2", { header: o.header }).trimEnd()]
    for (const name of components) {
      if (!include("gymcraft:" + name)) continue
      const context = prepare(o, name)
      if (!context) continue
      const rendered = this.env.render("observation/" + name + ".j2", context).trimEnd()
      if (rendered) blocks.push(rendered)
    }
    return blocks.join("\n")
  }

  /** 返回首帧完整观测。 */
  renderFull(o: Observation): string { return this.render(o, "all") }

  /** 返回可长期保存的动作结果和增量记录。 */
  renderFeedback(o: Observation): string { return this.render(o, "feedback") }

  /** 返回仅在最新请求中附加的当前状态。 */
  renderState(o: Observation): string { return this.render(o, "state") }

  /** 返回解析失败时的纠正提示，不推进观测。 */
  renderError(error: string, remaining: number): string {
    return this.env.render("action_error.j2", { error, remaining }).trimEnd()
  }
}
