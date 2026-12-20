import { actions as a, type Action } from "gymcraft"
import { bool, decimal, int, position, sessionId } from "./blocks.js"

/** 独立动作声明，帮助文本同时用作参数错误提示和模型速查表。 */
export interface Command {
  usage: string
  help?: string
  parse: (args: string[]) => Action
}

/** 创建有参数个数约束的动作声明，返回包含解析器的注册项。 */
function command(usage: string, min: number, max: number, run: Command["parse"], help?: string): Command {
  return {
    usage, help,
    /** 检查参数个数，返回构造好的单项动作。 */
    parse(args) {
      if (args.length < min || args.length > max) throw Error("Usage: " + usage)
      return run(args)
    },
  }
}

/** 从浮点坐标和可选停止距离构造移动参数。 */
function destination(args: string[]) {
  return { ...position(args, false), stopDistance: decimal(args[3] ?? "1", 0, 128) }
}

/** 解析视线、菜单与手持物品共用的目标分支。 */
function target(name: "look_at" | "open_menu" | "use_item", [kind = "self", ...args]: string[]): Action {
  if (kind === "block" && args.length === 3) {
    const block = position(args)
    if (name === "look_at") return a.lookAt({ block })
    return name === "open_menu" ? a.openMenu({ block }) : a.useItem({ block })
  }
  if (kind === "entity" && args.length === 1) {
    const entity = { entityId: int(args[0], 1) }
    if (name === "look_at") return a.lookAt({ entity })
    return name === "open_menu" ? a.openMenu({ entity }) : a.useItem({ entity })
  }
  if (name === "look_at" && kind === "slot" && args.length === 1) {
    return a.lookAt({ slot: { slotId: int(args[0]) } })
  }
  if (kind === "self" && !args.length && name !== "look_at") {
    return name === "open_menu" ? a.openMenu({ self: {} }) : a.useItem()
  }
  throw Error("Invalid target for /" + name)
}

/** 校验攻击目标并将 UUID 规范化为小写带连字符形式。 */
function attackTarget([kind, id]: string[]): Action {
  if (kind === "clear" && id === undefined) return a.setAttackTarget()
  if (kind === "entity" && id) return a.setAttackTarget({ targetEntityId: int(id, 1) })
  if (kind === "uuid" && id) {
    const hex = id.toLowerCase().replace(/^urn:uuid:/, "").replace(/[{}-]/g, "")
    if (/^[a-f0-9]{32}$/.test(hex)) {
      const targetUuid = hex.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5")
      return a.setAttackTarget({ targetUuid })
    }
  }
  throw Error("Expected clear, entity <id> or uuid <uuid>")
}

/** 将未指定命名空间的方块按原版命名空间比较。 */
function normalized(id: string): string {
  return id.includes(":") ? id : "minecraft:" + id
}

/** 支持任意次序的增删段，拒绝空段、重复段和同一方块的增删冲突。 */
function updateBlocks(args: string[]): Action {
  const groups = new Map<string, string[]>()
  let current: string[] | undefined
  for (const arg of args) {
    if (arg === "add" || arg === "remove") {
      if (groups.has(arg)) throw Error("Repeated section: " + arg)
      current = []
      groups.set(arg, current)
    } else if (current) current.push(arg)
    else throw Error("Expected add or remove")
  }
  for (const [name, values] of groups) if (!values.length) throw Error("Empty section: " + name)
  const addBlockIds = groups.get("add") ?? [], removeBlockIds = groups.get("remove") ?? []
  const added = new Set(addBlockIds.map(normalized))
  for (const id of removeBlockIds) if (added.has(normalized(id))) throw Error("Conflicting block: " + id)
  return a.updateInterestingBlocks({ addBlockIds, removeBlockIds })
}

/** 按 UTF-16 码元计数并保留聊天正文中的引号和多余空格。 */
function chat([message]: string[]): Action {
  if (!message.trim() || message.length > 256 || /[\x00-\x1f\x7f§]/.test(message)) throw Error("Invalid chat message")
  return a.sendChat({ message })
}

/** 校验玩家名并返回等待新消息的动作。 */
function wait([playerName]: string[]): Action {
  if (!/^[a-zA-Z0-9_]{1,16}$/.test(playerName)) throw Error("Invalid player name")
  return a.waitPlayerMessage({ playerName })
}

/** 按 Python 注册顺序声明命令，使用 SDK 工厂构建互斥的协议分支。 */
export const commands: Command[] = [
  command("/noop", 0, 0, a.noop, "wait one game tick"),
  command("/step_move <forward> <strafe_right> [yaw_delta] [jump]", 2, 4,
    /** 校验移动输入、偏航和跳跃选项。 */
    ([f, s, y = "0", j = "false"]) => a.stepMove({
      forward: decimal(f, -1, 1), strafeRight: decimal(s, -1, 1), yawDelta: decimal(y, -180, 180), jump: bool(j),
    })),
  command("/look_at entity <entity_id>|block <x> <y> <z>|slot <slot_id>", 2, 4,
    /** 解析实体、方块或槽位目标。 */
    args => target("look_at", args), "inspect an entity, block or inventory slot"),
  command("/move_to <x> <y> <z> [stop_distance]", 3, 4,
    /** 构造地面移动动作。 */
    args => a.moveTo(destination(args)), "navigate to the standing center of a block"),
  command("/swim_to <x> <y> <z> [stop_distance]", 3, 4,
    /** 构造游泳动作。 */
    args => a.swimTo(destination(args))),
  command("/set_attack_target clear|entity <entity_id>|uuid <uuid>", 1, 2, attackTarget, "chase and attack until cleared or dead"),
  command("/break_block <x> <y> <z>", 3, 3,
    /** 使用主手破坏指定方块。 */
    args => a.breakBlock(position(args))),
  command("/set_block <x> <y> <z> <block description with optional SNBT>", 4, 4,
    /** 完整保留方块描述和 SNBT。 */
    args => a.setBlock({ ...position(args), block: args[3] }), "place a block from inventory"),
  command("/attack_once <entity_id>", 1, 1,
    /** 返回一次性攻击动作。 */
    ([id]) => a.attackOnce({ targetEntityId: int(id, 1) })),
  command("/jump", 0, 0, a.jump),
  command("/open_menu self|entity <entity_id>|block <x> <y> <z>", 1, 4,
    /** 解析菜单目标。 */
    args => target("open_menu", args)),
  command("/close_menu <session_id>", 1, 1,
    /** 关闭给定会话。 */
    ([id]) => a.closeMenu({ sessionId: sessionId(id) })),
  command("/move_menu_item <session_id> <source_slot_id> <target_slot_id> <count> [repeat]", 4, 5,
    /** 构造一条菜单移动，后续同会话语句由批次解析器合并。 */
    ([id, from, to, count, repeat = "1"]) => a.moveMenuItem({ sessionId: sessionId(id), moves: [{
      sourceSlotId: int(from), targetSlotId: int(to), count: int(count, 1), repeat: int(repeat, 1),
    }] }), "repeat lines for the same session to append moves"),
  command("/click_menu_button <session_id> <button_id>", 2, 2,
    /** 点击指定菜单按钮。 */
    ([id, button]) => a.clickMenuButton({ sessionId: sessionId(id), buttonId: int(button) })),
  command("/pick_up_item <entity_id>", 1, 1,
    /** 拾取指定掉落物。 */
    ([id]) => a.pickUpItem({ entityId: int(id, 1) })),
  command("/drop_item <slot_id> [count]", 1, 2,
    /** 未指定数量时丢弃整组。 */
    ([id, count]) => a.dropItem({ slotId: int(id), count: count === undefined ? 0 : int(count, 1) })),
  command("/use_item [self|block <x> <y> <z>|entity <id>]", 0, 4,
    /** 使用主手物品。 */
    args => target("use_item", args), "use the item in your main hand"),
  command("/update_interesting_blocks add <block_id>... [remove <block_id>...]", 2, Infinity, updateBlocks,
    "add or remove tracked block types, either section can appear first"),
  command("/send_chat <message>", 1, 1, chat),
  command("/respawn", 0, 0, a.respawn, "when dead, use alone or first in a batch"),
  command("/wait_player_message <player_name>", 1, 1, wait, "wait for a new chat message within the batch timeout"),
]
