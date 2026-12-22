import Schema from "@deepseek-ai/schemastery"
import { createDefaultOverrides, feedbackLabels } from "./options.js"

export { resolveSettings } from "gymcraft-llm"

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
