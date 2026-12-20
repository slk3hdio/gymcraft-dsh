import type { Action, FieldSpec, SpaceSpec } from "gymcraft"

/** 将协议字段名转换为 ts-proto 使用的属性名。 */
export function camel(name: string): string {
  return name.replace(/_([a-z])/g, upper)
}

/** 返回下划线后字母的大写形式。 */
function upper(_match: string, letter: string): string {
  return letter.toUpperCase()
}

/** 判断未知值是否可以作为消息读取。 */
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** 查找普通字段或联合类型中实际选中的分支。 */
function read(message: Record<string, unknown>, name: string): unknown {
  const key = camel(name)
  if (Object.hasOwn(message, key)) return message[key]
  for (const value of Object.values(message)) {
    if (record(value) && value.$case === key) return value[key]
  }
}

/** 根据连接时的字段约束检查值，缺席的可选字段不参与校验。 */
function check(path: string, value: unknown, spec?: FieldSpec): void {
  if (value == null) return
  const kind = spec?.kind
  if (typeof value === "number" && !Number.isFinite(value)) throw Error(path + " must be finite")
  switch (kind?.$case) {
    case "range": {
      const { low, high } = kind.range
      if ((typeof value === "bigint" || typeof value === "number") && (value < low || value > high)) {
        throw Error(path + " outside [" + low + ", " + high + "]")
      }
      break
    }
    case "text": {
      const pattern = kind.text.pattern
      if (pattern && !new RegExp("^(?:" + pattern + ")$", "u").test(String(value))) {
        throw Error(path + " does not match " + pattern)
      }
      break
    }
    case "message":
      if (kind.message.space && record(value)) validate(value, kind.message.space, path + ".")
      break
    case "repeated":
      if (!Array.isArray(value)) throw Error(path + " expected list")
      if (kind.repeated.maxLength !== undefined && value.length > kind.repeated.maxLength) {
        throw Error(path + " exceeds maximum length")
      }
      for (const [i, entry] of value.entries()) check(path + "[" + i + "]", entry, kind.repeated.element)
  }
}

/** 按字段和必选分支递归校验一条消息。 */
function validate(message: Record<string, unknown>, space: SpaceSpec, prefix: string): void {
  for (const name of space.requiredOneofs) {
    const branch = read(message, name)
    if (!record(branch) || !branch.$case) throw Error(prefix + name + " must be set")
  }
  for (const field of space.fields) check(prefix + field.name, read(message, field.name), field.spec)
}

/** 校验构造完成的动作负载，包含合并后的菜单移动列表。 */
export function validateAction(action: Action, space?: SpaceSpec): void {
  const payload = Reflect.get(action.kind, action.kind.$case) as unknown
  if (space && record(payload)) validate(payload, space, "")
}
