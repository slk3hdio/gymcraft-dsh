import { useCallback, useRef, useState, useSyncExternalStore, type FormEvent, type ReactElement } from "react"
import { componentFields, defaultFeedback, feedbackLabels, validateOverrides, type Overrides } from "./options.js"

export const inject = ["slots", "configForms"]

/** 只依赖 DSH 配置表单的快照、订阅与带版本的原子写入接口。 */
interface Snapshot {
  status: "loading" | "ready" | "unavailable"
  value?: { overrides?: Overrides }
  revision?: number
  writable: boolean
}

interface ConfigForm {
  getSnapshot(): Snapshot
  subscribe(listener: () => void): () => void
  mutate(ops: { op: "set"; path: string[]; value: Overrides }[], revision: number): Promise<boolean>
}

interface ClientContext {
  configForms: { get(id: string): ConfigForm }
  slots: {
    inject(name: string, install: () => () => void): void
    register(options: { name: string; key: string }, component: () => ReactElement): () => void
  }
}

/** 统一处理沿用、开启、关闭三种状态，保留明确设置的 false。 */
function Toggle({ name, label, value, change }: {
  name: string; label: string; value?: boolean; change: (value?: boolean) => void
}) {
  return <label>{label}
    <select name={name} value={String(value ?? "")} onChange={
      /** 将空选择恢复为文件值。 */
      e => change(e.target.value === "" ? undefined : e.target.value === "true")
    }>
      <option value="">沿用项目配置</option><option value="true">开启</option><option value="false">关闭</option>
    </select>
  </label>
}

/** 统一数值输入，清空表示继承，数字零保持为有效覆盖值。 */
function Numeric({ name, label, value, change, min, max = 2147483647, decimal, hint }: {
  name: string; label: string; value?: number; min?: number; max?: number; decimal?: boolean; hint?: string
  change: (value?: number) => void
}) {
  return <label>{label}
    <input name={name} type="number" value={value ?? ""} min={min} max={max}
      step={decimal ? "any" : 1} placeholder={hint ?? "沿用项目配置"} onChange={
        /** 空字符串不能被转换为 0。 */
        e => change(e.target.value === "" ? undefined : e.target.valueAsNumber)
      } />
  </label>
}

/** 用原始字段名映射表单值，清空单项不会将 undefined 写入配置。 */
function assign<T extends object, K extends keyof T>(current: T, key: K, value: T[K] | undefined): T {
  const next = { ...current }
  if (value === undefined || value === "") delete next[key]
  else next[key] = value
  return next
}

/** 把界面草稿绑定到开始编辑时的版本，保存冲突时保留草稿。 */
function Settings({ form }: { form: ConfigForm }) {
  // 宿主表单是类实例，直接把方法交给 React 会丢失接收者并抛错。
  const subscribe = useCallback(
    /** 转调表单实例的订阅方法。 */
    (listener: () => void) => form.subscribe(listener), [form])
  const getSnapshot = useCallback(
    /** 转调表单实例的快照读取方法。 */
    () => form.getSnapshot(), [form])
  const source = useSyncExternalStore(subscribe, getSnapshot)
  const [draft, setDraft] = useState<{ value: Overrides; revision?: number }>()
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const value = draft?.value ?? source.value?.overrides ?? {}

  /** 编辑当前分区，保留用户首次输入时的版本号。 */
  function edit(next: Overrides) {
    setDraft({ value: next, revision: draft?.revision ?? source.revision })
    setMessage("")
  }

  /** 绑定普通配置字段的输入回调。 */
  function field<K extends keyof Overrides>(key: K) {
    /** 更新指定字段。 */
    return (v: Overrides[K]) => edit(assign(value, key, v))
  }

  /** 移除为空的组件，避免给未装配该组件的环境发送空参数表。 */
  function component(id: string, key: string) {
    /** 保持同一组件下其他参数不变。 */
    return (v?: number | boolean) => {
      const options = { ...value.components }
      const item = assign(options[id] ?? {}, key, v)
      if (Object.keys(item).length) options[id] = item
      else delete options[id]
      field("components")(options)
    }
  }

  /** 将全页覆盖一次性提交给当前 profile，启动游戏前不会应用到环境。 */
  async function save(e: FormEvent) {
    e.preventDefault()
    if (!draft || draft.revision === undefined || !source.writable || pending.current) return
    try {
      validateOverrides(draft.value)
      pending.current = true
      setSaving(true)
      const ok = await form.mutate([{ op: "set", path: ["overrides"], value: draft.value }], draft.revision)
      if (!ok) {
        setMessage("未保存。请检查配置，或撤销修改后重新读取最新版本。")
        return
      }
      setDraft(undefined)
      setMessage("已保存，下次启动游戏时生效。")
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "无法保存，请重试。")
    } finally {
      pending.current = false
      setSaving(false)
    }
  }

  if (source.status !== "ready") {
    return <p>{source.status === "loading" ? "正在读取 GymCraft 配置…" : "当前连接无法读取 GymCraft 配置。"}</p>
  }
  const fields = value.feedback_fields
  const disabled = !source.writable || source.revision === undefined || saving

  // 分组仅影响显示，文件中的其他选项仍由 SDK 读取。
  return <form className="gymcraft-config" onSubmit={save}>
    <header><strong>游戏配置</strong>
      <p>应用于当前 DSH 配置下的所有项目。留空沿用工作目录的 .gymcraft/ 文件，保存不会修改文件或重置游戏。</p>
    </header>
    <fieldset disabled={disabled}>
      <div className="gc-grid">
        <label>服务地址<input name="address" placeholder="localhost:50051" value={value.address ?? ""}
          onChange={/** 编辑连接地址。 */ e => field("address")(e.target.value)} /></label>
        <label>实体 UUID<input name="entity_uuid" placeholder="沿用项目配置" value={value.entity_uuid ?? ""}
          onChange={/** 编辑要控制的实体。 */ e => field("entity_uuid")(e.target.value)} /></label>
      </div>
      <label>默认任务<textarea name="task" rows={3} value={value.task ?? ""} placeholder="/gymcraft start 后的任务优先"
        onChange={/** 更新默认任务。 */ e => field("task")(e.target.value)} /></label>

      <details>
        <summary>环境重置</summary>
        <p>回合步数上限仅对支持该选项的任务环境生效。</p>
        <div className="gc-grid">
          <Numeric name="seed" label="随机种子" min={-2147483648} value={value.seed} change={field("seed")} />
          <Toggle name="disable_vanilla_ai" label="禁用原版 AI" value={value.disable_vanilla_ai} change={field("disable_vanilla_ai")} />
          <Numeric name="max_actions_per_step" label="每步动作上限" min={-2147483648} hint="0 表示不限"
            value={value.max_actions_per_step} change={field("max_actions_per_step")} />
          <Numeric name="max_steps" label="回合步数上限" min={1} value={value.max_steps} change={field("max_steps")} />
        </div>
      </details>
      <details>
        <summary>动作与观测</summary>
        <div className="gc-grid">
          <Numeric name="default_timeout_seconds" label="默认超时（秒）" min={0} decimal hint="10"
            value={value.default_timeout_seconds} change={field("default_timeout_seconds")} />
          <Numeric name="max_timeout_seconds" label="最长超时（秒）" min={0} decimal hint="60"
            value={value.max_timeout_seconds} change={field("max_timeout_seconds")} />
          <Numeric name="max_invalid_retries" label="非法动作重试次数" min={0} hint="2"
            value={value.max_invalid_retries} change={field("max_invalid_retries")} />
          <Numeric name="float_precision" label="观测小数位数" min={0} max={100} hint="2"
            value={value.float_precision} change={field("float_precision")} />
        </div>
        <label className="gc-check"><input type="checkbox" name="custom_feedback" checked={fields !== undefined}
          onChange={/** 开启时预选插件默认的三个反馈位。 */ e => field("feedback_fields")(e.target.checked ? [...defaultFeedback] : undefined)} />
          自定义保留在工具历史中的字段</label>
        {fields !== undefined && <>
          <p>勾选的字段进入工具结果，其余字段仅随最新观测发送。</p>
          <div className="gc-checks">{Object.entries(feedbackLabels).map(
            /** 逐个设置观测字段的反馈位置。 */
            ([id, label]) => <label key={id} className="gc-check">
              <input type="checkbox" name={id} checked={fields.includes(id)}
                onChange={/** 取消全部选项时保留明确的空数组。 */ e =>
                  field("feedback_fields")(e.target.checked ? [...fields, id] : fields.filter(
                    /** 移除当前字段。 */
                    key => key !== id))} />{label}
            </label>)}</div>
        </>}
      </details>

      <details>
        <summary>组件参数</summary>
        <p>只填写目标环境已装配的组件。服务端可能在多次重置间保留参数，清空覆盖不会恢复服务器默认值。</p>
        <div className="gc-grid">{componentFields.map(
          /** 按组件参数类型显示正数、整数或三态选择。 */
          ([id, key, label, type]) => {
            const name = id + "." + key
            const current = value.components?.[id]?.[key]
            return type === "boolean"
              ? <Toggle key={name} name={name} label={label} value={current as boolean | undefined} change={component(id, key)} />
              : <Numeric key={name} name={name} label={label} value={current as number | undefined}
                  decimal={type === "number"} min={type === "number" ? 0 : 1} change={component(id, key)} />
          })}</div>
      </details>
    </fieldset>
    <footer>
      <button type="button" disabled={disabled} onClick={/** 恢复继承，等待显式保存。 */ () => edit({})}>全部沿用项目配置</button>
      <span role="status">{source.writable ? message : "当前配置为只读"}</span>
      <button type="button" disabled={!draft || saving} onClick={/** 放弃草稿。 */ () => {
        setDraft(undefined)
        setMessage("")
      }}>撤销修改</button>
      <button type="submit" disabled={!draft || disabled}>{saving ? "保存中…" : "保存"}</button>
    </footer>
  </form>
}

/** 在已安装的 GymCraft 插件详情页挂载配置，读写统一走宿主配置服务。 */
export function apply(ctx: ClientContext): void {
  const form = ctx.configForms.get("gymcraft")
  const name = "plugins.bundle.config"
  ctx.slots.inject(name,
    /** 插件页面声明插槽后由 DSH 管理注册的生命周期。 */
    () => ctx.slots.register({ name, key: "gymcraft-dsh" },
      /** 提供当前配置的独立编辑页。 */
      () => <Settings form={form} />))
}
