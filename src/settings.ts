import { existsSync } from "node:fs"
import { join } from "node:path"
import Schema from "@deepseek-ai/schemastery"
import { loadEnvironmentConfig, type GymCraftConfig, type JsonObject } from "gymcraft"
import { loadLLMConfig } from "./llm/index.js"
import { feedbackLabels, validateOverrides, type Overrides } from "./options.js"

/** 一个整体提交的配置分区，保存时保留运行中的插件实例。 */
export const Config = Schema.object({
  overrides: Schema.object({
    address: Schema.string(),
    entity_uuid: Schema.string(),
    seed: Schema.number().step(1).min(-2147483648).max(2147483647),
    disable_vanilla_ai: Schema.boolean(),
    max_actions_per_step: Schema.number().step(1).min(-2147483648).max(2147483647),
    max_steps: Schema.number().step(1).min(1).max(2147483647),
    task: Schema.string(),
    default_timeout_seconds: Schema.number().min(Number.MIN_VALUE),
    max_timeout_seconds: Schema.number().min(Number.MIN_VALUE),
    max_invalid_retries: Schema.number().step(1).min(0),
    float_precision: Schema.number().step(1).min(0).max(100),
    // 未选择自定义时避免数组的隐式空默认值覆盖项目文件。
    feedback_fields: Schema.union([Schema.array(Schema.union(Object.keys(feedbackLabels)))]),
    components: Schema.dict(Schema.dict(Schema.union([Schema.number(), Schema.boolean()]))),
  }).default({}).volatile(),
})

/** 合并指定的组件参数，保留 TOML 已有命名空间及同一组件的其他配置。 */
function mergeComponents(options: JsonObject, components: Overrides["components"]): void {
  if (!components || !Object.keys(components).length) return
  const existing = (options.components ?? {}) as JsonObject
  for (const [id, values] of Object.entries(components)) {
    const key = Object.hasOwn(existing, "gymcraft:" + id) ? "gymcraft:" + id : id
    existing[key] = { ...existing[key] as JsonObject, ...values }
  }
  options.components = existing
}

/** 每次显式启动按工作目录加载配置，不向项目文件写入 profile 的值。 */
export function resolveSettings(directory: string, overrides: Overrides) {
  validateOverrides(overrides)
  const root = join(directory, ".gymcraft")
  const path = join(root, "environment.toml")
  const entity = overrides.entity_uuid?.trim()
  const config: GymCraftConfig = entity && !existsSync(path)
    ? { environment: { address: "localhost:50051" }, reset: { options: {} } }
    : loadEnvironmentConfig(path)
  if (entity) config.environment.entityUuid = entity
  if (overrides.address?.trim()) config.environment.address = overrides.address.trim()
  if (!config.environment.entityUuid) throw Error("请在插件配置中填写实体 UUID，或在 .gymcraft/environment.toml 中设置 environment.entity_uuid")
  if (overrides.seed !== undefined) config.reset.seed = overrides.seed
  const options = config.reset.options
  for (const key of ["disable_vanilla_ai", "max_actions_per_step", "max_steps"] as const) {
    if (overrides[key] !== undefined) options[key] = overrides[key]
  }
  mergeComponents(options, overrides.components)
  const llm = loadLLMConfig(join(root, "llm.toml"), overrides)
  return { config, llm }
}
