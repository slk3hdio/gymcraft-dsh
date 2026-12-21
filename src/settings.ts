import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import Schema from "@deepseek-ai/schemastery"
import { parse } from "smol-toml"
import { loadEnvironmentConfig, type GymCraftConfig, type JsonObject } from "gymcraft"
import { loadLLMConfig } from "./llm/index.js"
import { createDefaultOverrides, feedbackLabels, validateOverrides, withDefaultOverrides, type Overrides } from "./options.js"

/** 一个整体提交的配置分区，保存时保留运行中的插件实例。 */
export const Config = Schema.object({
  overrides: Schema.object({
    address: Schema.string(),
    seed: Schema.number().step(1).min(-2147483648).max(2147483647),
    disable_vanilla_ai: Schema.boolean(),
    max_actions_per_step: Schema.number().step(1).min(-2147483648).max(2147483647),
    max_steps: Schema.number().step(1).min(1).max(2147483647),
    task: Schema.string(),
    default_timeout_seconds: Schema.number().min(Number.MIN_VALUE),
    max_timeout_seconds: Schema.number().min(Number.MIN_VALUE),
    max_invalid_retries: Schema.number().step(1).min(0),
    float_precision: Schema.number().step(1).min(0).max(100),
    feedback_fields: Schema.union([Schema.array(Schema.union(Object.keys(feedbackLabels)))]),
    components: Schema.dict(Schema.dict(Schema.any())),
  }).default(createDefaultOverrides()).volatile(),
})

/** 判断项目是否显式设置地址，避免把 SDK 补出的默认地址当作项目覆盖。 */
function hasProjectAddress(path: string): boolean {
  const source = parse(readFileSync(path, "utf8"), { integersAsBigInt: true, unsafeKeyBehaviour: "throw" })
  const environment = source.environment
  return typeof environment === "object" && environment !== null && !Array.isArray(environment) &&
    !(environment instanceof Date) && Object.hasOwn(environment, "address")
}

/** 合并 profile 组件参数，同名参数以项目 TOML 为准，并保留已有命名空间。 */
function mergeComponents(options: JsonObject, components: Overrides["components"]): void {
  if (!components || !Object.keys(components).length) return
  const existing = (options.components ?? {}) as JsonObject
  for (const [id, values] of Object.entries(components)) {
    const key = Object.hasOwn(existing, "gymcraft:" + id) ? "gymcraft:" + id : id
    existing[key] = { ...values, ...(existing[key] as JsonObject | undefined) } as JsonObject
  }
  options.components = existing
}

/** 每次启动按项目文件、profile、默认值的顺序解析字段，实体只由工作区面板传入。 */
export function resolveSettings(directory: string, overrides: Overrides, entityUuid?: string) {
  const profile = withDefaultOverrides(overrides)
  validateOverrides(profile)
  const root = join(directory, ".gymcraft")
  const path = join(root, "environment.toml")
  const fileExists = existsSync(path)
  const config: GymCraftConfig = fileExists
    ? loadEnvironmentConfig(path)
    : { environment: { address: "localhost:50051" }, reset: { options: {} } }
  if (entityUuid !== undefined) config.environment.entityUuid = entityUuid.trim()
  if ((!fileExists || !hasProjectAddress(path)) && profile.address?.trim()) {
    config.environment.address = profile.address.trim()
  }
  if (config.reset.seed === undefined && profile.seed !== undefined) config.reset.seed = profile.seed
  const options = config.reset.options
  for (const key of ["disable_vanilla_ai", "max_actions_per_step", "max_steps"] as const) {
    if (!Object.hasOwn(options, key) && profile[key] !== undefined) options[key] = profile[key]
  }
  mergeComponents(options, profile.components)
  const llm = loadLLMConfig(join(root, "llm.toml"), profile)
  return { config, llm }
}
