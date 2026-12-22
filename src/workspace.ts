import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parse, stringify, type TomlTable, type TomlValue } from "smol-toml"
import type { GymCraftConfig, JsonObject, JsonValue } from "gymcraft-llm"
import type { loadLLMConfig } from "./llm/index.js"
import { canonicalComponentId, validateOverrides, withDefaultOverrides,
  type ComponentOptions, type ComponentValue, type Overrides } from "./options.js"
import { resolveSettings } from "./settings.js"

/** 工作区配置快照，revision 用于拒绝覆盖读取后发生的外部修改。 */
export interface WorkspaceSnapshot {
  directory: string
  environmentPath: string
  llmPath: string
  environmentExists: boolean
  llmExists: boolean
  revision: string
  /** 仅项目文件显式覆盖的字段，用于保存时保留全局继承。 */
  explicit: Overrides
  /** 合并全局回退后的有效字段，用于表单显示。 */
  values: Overrides
}

type LLMConfig = ReturnType<typeof loadLLMConfig>

interface RawFile {
  text?: string
  data: TomlTable
}

/** 读取一个可选 TOML 文件，缺失时返回空表且不创建任何文件。 */
function readRaw(path: string): RawFile {
  if (!existsSync(path)) return { data: {} }
  const text = readFileSync(path, "utf8")
  return { text, data: parse(text, { integersAsBigInt: true, unsafeKeyBehaviour: "throw" }) }
}

/** 校验并返回可修改的 TOML 子表，错误路径与 SDK 保持一致。 */
function table(value: TomlValue | undefined, path: string): TomlTable {
  if (value === undefined) return {}
  if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Date) {
    throw TypeError(path + " 必须是表")
  }
  return { ...value }
}

/** 根据两份文件原文计算乐观锁版本，文件缺失也参与计算。 */
function revisionOf(environment: RawFile, llm: RawFile): string {
  return createHash("sha256")
    .update(environment.text ?? "<missing-environment>")
    .update("\0")
    .update(llm.text ?? "<missing-llm>")
    .digest("hex")
}

/** 递归复制 JSON/Struct 可表示的组件值，并把 TOML 整数统一转成 number。 */
function componentValue(value: unknown): ComponentValue {
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(componentValue)
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, componentValue(item)]))
  }
  throw TypeError("组件参数必须是可 JSON 表示的值")
}

/** 复制组件参数表并保留原始键名、字符串、数组和对象。 */
function componentValues(value: JsonValue | TomlValue | undefined): ComponentOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, componentValue(item)]))
}

/** 从原始 TOML 提取项目显式字段，不混入任何全局默认值。 */
function explicitOverrides(environment: RawFile, llm: RawFile): Overrides {
  const environmentTable = table(environment.data.environment, "environment")
  const reset = table(environment.data.reset, "reset")
  const options = table(reset.options, "reset.options")
  const render = table(llm.data.render, "render")
  const components: NonNullable<Overrides["components"]> = {}
  for (const [key, value] of Object.entries(table(options.components, "reset.options.components"))) {
    const parameters = componentValues(value)
    if (Object.keys(parameters).length) components[key] = { ...components[key], ...parameters }
  }
  /** 将 TOML 整数 BigInt 统一转换为表单和 RPC 使用的数字。 */
  function numeric(value: TomlValue | undefined): number | undefined {
    if (typeof value === "bigint") return Number(value)
    return value as number | undefined
  }
  const result: Overrides = {
    address: environmentTable.address as string | undefined,
    seed: numeric(reset.seed),
    disable_vanilla_ai: options.disable_vanilla_ai as boolean | undefined,
    max_actions_per_step: numeric(options.max_actions_per_step),
    max_steps: numeric(options.max_steps),
    task: llm.data.task as string | undefined,
    default_timeout_seconds: numeric(llm.data.default_timeout_seconds),
    max_timeout_seconds: numeric(llm.data.max_timeout_seconds),
    max_invalid_retries: numeric(llm.data.max_invalid_retries),
    float_precision: numeric(render.float_precision),
    feedback_fields: render.feedback_fields as string[] | undefined,
    components,
  }
  for (const key of Object.keys(result) as (keyof Overrides)[]) {
    if (result[key] === undefined) delete result[key]
  }
  if (!Object.keys(components).length) delete result.components
  return result
}

/** 将 SDK 解析结果转换为与全局设置相同的界面字段。 */
function effectiveOverrides(config: GymCraftConfig, llm: LLMConfig): Overrides {
  const options = config.reset.options
  const components: NonNullable<Overrides["components"]> = {}
  const source = (options.components ?? {}) as JsonObject
  const entries = Object.entries(source).sort(([left], [right]) => Number(left.startsWith("gymcraft:")) -
    Number(right.startsWith("gymcraft:")))
  for (const [key, value] of entries) {
    const id = canonicalComponentId(key)
    components[id] = { ...components[id], ...componentValues(value) }
  }
  return {
    address: config.environment.address,
    seed: config.reset.seed,
    disable_vanilla_ai: options.disable_vanilla_ai as boolean | undefined,
    max_actions_per_step: options.max_actions_per_step as number | undefined,
    max_steps: options.max_steps as number | undefined,
    task: llm.task,
    default_timeout_seconds: llm.defaultTimeout,
    max_timeout_seconds: llm.maxTimeout,
    max_invalid_retries: llm.retries,
    float_precision: llm.render.floatPrecision,
    feedback_fields: llm.render.feedbackFields,
    components,
  }
}

/** 读取工作区的有效配置；未显式覆盖的字段回退到当前全局值。 */
export function readWorkspaceSettings(directory: string, overrides: Overrides): WorkspaceSnapshot {
  const root = join(directory, ".gymcraft")
  const environmentPath = join(root, "environment.toml")
  const llmPath = join(root, "llm.toml")
  const environment = readRaw(environmentPath)
  const llm = readRaw(llmPath)
  const resolved = resolveSettings(directory, overrides)
  return {
    directory,
    environmentPath,
    llmPath,
    environmentExists: environment.text !== undefined,
    llmExists: llm.text !== undefined,
    revision: revisionOf(environment, llm),
    explicit: explicitOverrides(environment, llm),
    values: effectiveOverrides(resolved.config, resolved.llm),
  }
}

/** 有值时写入字段，留空的可选字段从工作区文件中移除并恢复全局回退。 */
function assign(target: TomlTable, key: string, value: TomlValue | undefined): void {
  if (value === undefined || value === "") delete target[key]
  else target[key] = value
}

/** 写入编辑后的组件参数；所有 JSON 参数都可编辑，缺席键会从文件中删除。 */
function writeComponents(options: TomlTable, values: Overrides["components"]): void {
  const components = table(options.components, "reset.options.components")
  const desired = values ?? {}
  const keys = new Set([...Object.keys(components), ...Object.keys(desired)])
  for (const key of keys) {
    const current: ComponentOptions = { ...desired[key] }
    if (Object.keys(current).length) components[key] = current as unknown as TomlTable
    else delete components[key]
  }
  options.components = components
}

/** 合并全局值和项目显式覆盖，仅用于保存前的跨字段校验。 */
function validationValues(overrides: Overrides, explicit: Overrides): Overrides {
  const global = withDefaultOverrides(overrides)
  const components = { ...global.components }
  const entries = Object.entries(explicit.components ?? {}).sort(([left], [right]) =>
    Number(left.startsWith("gymcraft:")) - Number(right.startsWith("gymcraft:")))
  for (const [id, values] of entries) {
    const key = canonicalComponentId(id)
    components[key] = { ...components[key], ...values }
  }
  return { ...global, ...explicit, components }
}

/** 保存完整工作区草稿到两份 TOML，并用读取时的 revision 防止静默覆盖。 */
export function saveWorkspaceSettings(directory: string, overrides: Overrides,
  revision: string, input: Overrides): WorkspaceSnapshot {
  const root = join(directory, ".gymcraft")
  const environmentPath = join(root, "environment.toml")
  const llmPath = join(root, "llm.toml")
  const environment = readRaw(environmentPath)
  const llm = readRaw(llmPath)
  if (revisionOf(environment, llm) !== revision) {
    throw Error("工作区配置已在外部修改。请先复制需要保留的草稿，撤销后刷新并重新合并")
  }
  const values = validationValues(overrides, input)
  validateOverrides(values)

  const environmentTable = table(environment.data.environment, "environment")
  assign(environmentTable, "address", input.address?.trim())
  delete environmentTable.entity_uuid
  const reset = table(environment.data.reset, "reset")
  assign(reset, "seed", input.seed)
  const options = table(reset.options, "reset.options")
  assign(options, "disable_vanilla_ai", input.disable_vanilla_ai)
  assign(options, "max_actions_per_step", input.max_actions_per_step)
  assign(options, "max_steps", input.max_steps)
  writeComponents(options, input.components)
  reset.options = options
  environment.data.environment = environmentTable
  environment.data.reset = reset

  assign(llm.data, "task", input.task)
  assign(llm.data, "default_timeout_seconds", input.default_timeout_seconds)
  assign(llm.data, "max_timeout_seconds", input.max_timeout_seconds)
  assign(llm.data, "max_invalid_retries", input.max_invalid_retries)
  const render = table(llm.data.render, "render")
  assign(render, "float_precision", input.float_precision)
  assign(render, "feedback_fields", input.feedback_fields ? [...input.feedback_fields] : undefined)
  llm.data.render = render

  mkdirSync(root, { recursive: true })
  writeFileSync(environmentPath, stringify(environment.data), "utf8")
  writeFileSync(llmPath, stringify(llm.data), "utf8")
  return readWorkspaceSettings(directory, overrides)
}
