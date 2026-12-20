import { existsSync, readFileSync } from "node:fs"
import { parse } from "smol-toml"
import type { RenderConfig } from "./rendering.js"

/** 从可选 llm.toml 读取交互参数。模型和对话历史由宿主管理。 */
export function loadLLMConfig(path: string) {
  const config = existsSync(path) ? parse(readFileSync(path, "utf8"), { unsafeKeyBehaviour: "throw" }) : {}
  const render = config.render ?? {}
  if (typeof render !== "object" || Array.isArray(render) || render instanceof Date) throw Error("render 须为 TOML 表")
  const { float_precision: floatPrecision, feedback_fields: feedbackFields } = render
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
  const defaultTimeout = config.default_timeout_seconds ?? 10
  const maxTimeout = config.max_timeout_seconds ?? 60
  const retries = config.max_invalid_retries ?? 2
  if (typeof defaultTimeout !== "number" || typeof maxTimeout !== "number" ||
    !(defaultTimeout > 0 && defaultTimeout <= maxTimeout && Number.isFinite(maxTimeout))) throw Error("动作超时配置无效")
  if (typeof retries !== "number" || !Number.isSafeInteger(retries) || retries < 0) throw Error("max_invalid_retries 无效")
  const task = config.task ?? ""
  if (typeof task !== "string") throw Error("task 须为字符串")
  return { task: task.trim(), defaultTimeout, maxTimeout, retries, render: options }
}
