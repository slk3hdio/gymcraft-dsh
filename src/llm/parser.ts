import type { Action, ComponentSpaceSet, SpaceSpec } from "gymcraft"
import { commands, type Command } from "./actions.js"
import { ActionParseError, decimal, lines, tokenize } from "./blocks.js"
import { validateAction } from "./space.js"

/** 将动作空间、语法说明和解析分派绑定到同一份环境快照。 */
export class ActionParser {
  private readonly available = new Map<string, { command: Command; space?: SpaceSpec }>()

  /** 按 Connect 的声明顺序选取命令，未提供空间时允许本地全部命令。 */
  constructor(spec?: ComponentSpaceSet, readonly defaultTimeout = 10, readonly maxTimeout = 60) {
    if (!(defaultTimeout > 0 && defaultTimeout <= maxTimeout && Number.isFinite(maxTimeout))) {
      throw Error("Expected 0 < default_timeout_seconds <= max_timeout_seconds")
    }
    const registry = new Map<string, Command>()
    for (const cmd of commands) registry.set("gymcraft:" + cmd.usage.split(" ")[0].slice(1), cmd)
    if (spec) {
      for (const { componentId, space } of spec.components) {
        const command = registry.get(componentId)
        if (command) this.available.set(componentId.slice(9), { command, space })
      }
    } else for (const [id, command] of registry) this.available.set(id.slice(9), { command })
  }

  /** 返回仅包含当前可用命令的速查表。 */
  reference(): string {
    const result = []
    for (const { command } of this.available.values()) {
      result.push(command.usage + (command.help ? " (" + command.help + ")" : ""))
    }
    return result.join("\n")
  }

  /** 将裸命令或围栏解析为有序批次，整批校验成功后方可提交。 */
  parse(text: string): { actions: Action[]; timeoutSeconds: number } {
    const actions: Action[] = []
    let timeout: number | undefined
    let menu: Extract<Action["kind"], { $case: "moveMenuItem" }> | undefined
    for (const [index, raw] of lines(text).entries()) {
      const line = raw.trim()
      if (!line) continue
      try {
        if (!line.startsWith("/")) throw Error("Expected /command")
        const [token, ...args] = tokenize(line)
        if (token === "/timeout") {
          if (timeout !== undefined || args.length !== 1) throw Error("Use /timeout <seconds> at most once")
          timeout = decimal(args[0], Number.MIN_VALUE, this.maxTimeout)
          continue
        }
        const entry = this.available.get(token.slice(1))
        if (!entry) throw Error("Unknown or unavailable action: " + token)
        const action = entry.command.parse(args)
        if (action.kind.$case === "moveMenuItem") {
          if (menu) {
            if (menu.moveMenuItem.sessionId !== action.kind.moveMenuItem.sessionId) throw Error("Mixed menu session ids")
            menu.moveMenuItem.moves.push(...action.kind.moveMenuItem.moves)
            validateAction({ kind: menu }, entry.space)
            continue
          }
          menu = action.kind
        }
        validateAction(action, entry.space)
        actions.push(action)
      } catch (error) {
        throw new ActionParseError(error instanceof Error ? error.message : String(error), index + 1)
      }
    }
    if (!actions.length) throw new ActionParseError("Expected at least one action")
    return { actions, timeoutSeconds: timeout ?? this.defaultTimeout }
  }
}
