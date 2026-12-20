/** 保留出错行号，供工具反馈给模型纠正。 */
export class ActionParseError extends Error {
  /** 以块内行号和具体错误构造可读提示。 */
  constructor(message: string, readonly line?: number) {
    super(line === undefined ? message : "Line " + line + ": " + message)
    this.name = "ActionParseError"
  }
}

/** 接受工具的裸命令或回复末尾的唯一动作围栏。 */
export function lines(text: string): string[] {
  const fence = "\x60\x60\x60gymcraft-action"
  const parts = text.trimEnd().split(fence)
  if (parts.length === 1) return text.split(/\r?\n/)
  const block = parts[1].match(/^[ \t]*\r?\n([\s\S]*?)\r?\n\x60\x60\x60$/)
  if (parts.length !== 2 || !block) throw new ActionParseError("Expected a single final gymcraft-action block")
  return block[1].split(/\r?\n/)
}

/** 拆分 shell 风格参数，保留空引号，聊天和方块描述有各自的原文规则。 */
export function tokenize(line: string): string[] {
  if (/^\/send_chat(?:\s|$)/.test(line)) return ["/send_chat", line.slice(10).trimStart()]
  if (/^\/set_block(?:\s|$)/.test(line)) {
    const match = line.match(/^(\/set_block)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/)
    if (!match) throw Error("Usage: /set_block <x> <y> <z> <block>")
    return match.slice(1)
  }
  const tokens: string[] = []
  let word = "", quote = "", started = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (!quote && /\s/.test(c)) {
      if (started) tokens.push(word)
      word = ""
      started = false
      continue
    }
    started = true
    if (c === quote) quote = ""
    else if (!quote && (c === "'" || c === '"')) quote = c
    else if (c === "\\" && quote !== "'") {
      const next = line[++i]
      if (!next) throw Error("Missing escaped character")
      if (quote && next !== '"' && next !== "\\") word += "\\"
      word += next
    } else word += c
  }
  if (quote) throw Error("Unclosed argument quote")
  if (started) tokens.push(word)
  return tokens
}

/** 解析有限十进制数并检查闭区间。 */
export function decimal(text: string, min = -Infinity, max = Infinity): number {
  const value = Number(text)
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/.test(text)
    || !Number.isFinite(value) || value < min || value > max) throw Error("Invalid number: " + text)
  return value
}

/** 解析限定下界的 int32。 */
export function int(text: string, min = 0): number {
  if (!/^[+-]?\d+$/.test(text)) throw Error("Expected an integer: " + text)
  return decimal(text, min, 2147483647)
}

/** 解析正 uint64 菜单会话号，禁止经过 JS 浮点数。 */
export function sessionId(text: string): bigint {
  if (!/^\+?\d+$/.test(text)) throw Error("Expected positive session_id")
  const id = BigInt(text)
  if (id <= 0n || id > 18446744073709551615n) throw Error("Invalid session_id")
  return id
}

/** 解析严格布尔值。 */
export function bool(text: string): boolean {
  if (text !== "true" && text !== "false") throw Error("Expected true or false")
  return text === "true"
}

/** 解析世界坐标，方块目标只允许整数。 */
export function position(tokens: string[], block = true) {
  const [x, y, z] = tokens
  if (block) for (const axis of [x, y, z]) int(axis, -30000000)
  return { x: decimal(x, -30000000, 30000000), y: decimal(y, -2048, 2048), z: decimal(z, -30000000, 30000000) }
}
