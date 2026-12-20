import { existsSync, readFileSync } from "node:fs"
import { parse } from "smol-toml"
import type { RenderConfig } from "./rendering.js"

/** 调用方可逐项覆盖配置文件，未提供的参数保持原值。 */
interface LLMOverrides {
  task?: string
  default_timeout_seconds?: number
  max_timeout_seconds?: number
  max_invalid_retries?: number
  float_precision?: number
  feedback_fields?: readonly string[]
}

/** 从可选 llm.toml 读取交互参数，合并覆盖后校验。模型和对话历史由宿主管理。 */
export function loadLLMConfig(path: string, overrides: LLMOverrides = {}) {
  const config = existsSync(path) ? parse(readFileSync(path, "utf8"), { unsafeKeyBehaviour: "throw" }) : {}
  const render = config.render ?? {}
  if (typeof render !== "object" || Array.isArray(render) || render instanceof Date) throw Error("render 须为 TOML 表")
  const floatPrecision = overrides.float_precision ?? render.float_precision
  const feedbackFields = overrides.feedback_fields ?? render.feedback_fields
  const options: RenderConfig = {}
  if (floatPrecision !== undefined) {
    if (typeof floatPrecision !== "number") throw Error("float_precision 须为数字")
    options.floatPrecision = floatPrecision
  }
  if (feedbackFields !== undefined) {
    if (!Array.isArray(feedbackFields)) throw Error("feedback_fields 须为字符串数组")
    options.feedbackFields = []
    for (const field of feedbackFields) {
      if (typeof field !== "string") throw Error("feedback_fields 须为字符串数组")
      options.feedbackFields.push(field)
    }
  }
  const defaultTimeout = overrides.default_timeout_seconds ?? config.default_timeout_seconds ?? 10
  const maxTimeout = overrides.max_timeout_seconds ?? config.max_timeout_seconds ?? 60
  const retries = overrides.max_invalid_retries ?? config.max_invalid_retries ?? 2
  if (typeof defaultTimeout !== "number" || typeof maxTimeout !== "number" ||
    !(defaultTimeout > 0 && defaultTimeout <= maxTimeout && Number.isFinite(maxTimeout))) throw Error("动作超时配置无效")
  if (typeof retries !== "number" || !Number.isSafeInteger(retries) || retries < 0) throw Error("max_invalid_retries 无效")
  const task = overrides.task?.trim() || (config.task ?? "")
  if (typeof task !== "string") throw Error("task 须为字符串")
  return { task: task.trim(), defaultTimeout, maxTimeout, retries, render: options }
}
