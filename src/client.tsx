import {
  useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactElement,
} from "react"
import {
  canonicalComponentId, componentFields, createDefaultOverrides, feedbackLabels, isComponentValue,
  validateOverrides, withDefaultOverrides, type ComponentValue, type Overrides,
} from "./options.js"
import { gymcraftRemote, type RemoteOperation } from "./remote.js"
import type {
  EnvironmentList, GameStatus, SaveWorkspaceRequest, WorkspaceSnapshot,
} from "./protocol.js"

export const inject = ["slots", "configForms", "remote", "locale", "sidebarRightTabs"]

type ClientRemote = Parameters<(typeof gymcraftRemote.methods)["gymcraft/status"]["invoke"]>[0]
type Translate = (key: keyof typeof zh) => string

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

interface PanelProps {
  sessionId: string
  useTabInfo(): { tab: { visible: boolean } }
}

interface ClientContext {
  configForms: { get(id: string): ConfigForm }
  remote: ClientRemote & { $mount(contribution: typeof gymcraftRemote): Promise<() => Promise<void>> }
  locale: {
    register(namespace: string, locale: string, dictionary: Record<string, string>): () => void
    bind(namespace: string): Translate
  }
  slots: {
    inject(name: string, install: () => (() => void) | void): void
    register(options: { name: string; key?: string; id?: string; order?: number; label?: () => string },
      component: (props: never) => ReactElement): () => void
  }
  sidebarRightTabs: {
    register(definition: {
      id: string; kind: string; keepMounted: boolean; title: () => string
      guide: { id: string; order: number; title: () => string; description: () => string; icon: (props: { size?: number }) => ReactElement }[]
    }): () => void
  }
  inject(names: string[], callback: (context: ClientContext) => void): void
  effect(install: () => (() => void) | (() => Promise<void>)): void
}

const zh = {
  sidebar: "GymCraft 环境",
  title: "GymCraft 环境",
  subtitle: "为当前会话选择实体、启动环境并管理工作区配置。",
  refresh: "刷新",
  refreshing: "刷新中…",
  status: "环境状态",
  currentTask: "本次任务",
  taskHint: "留空时使用工作区配置中的默认任务。",
  entity: "环境实体",
  entityPlaceholder: "自动检测后选择实体",
  noEntity: "当前地址未发现可用环境",
  occupied: "已占用",
  start: "启动并重置",
  starting: "启动中…",
  stop: "停止",
  stopping: "停止中…",
  startWarning: "启动会执行一次 reset，恢复环境基线。",
  openSession: "请先在 DSH 中打开此会话，才能启动环境。",
  workspaceConfig: "工作区配置",
  workspaceHint: "仅保存显式覆盖，清空字段可恢复全局继承；跟随全局会移除全部工作区覆盖。",
  files: "关联配置文件",
  defaults: "跟随全局",
  undo: "撤销修改",
  save: "保存",
  saving: "保存中…",
  saved: "已保存到工作区配置文件，下次启动时生效。",
  unsaved: "有未保存的修改；保存或撤销后才能刷新。",
  loading: "正在读取工作区配置…",
  steps: "步数",
  detectLoading: "正在自动检测环境…",
  detectError: "环境自动检测失败",
}

const en: Record<keyof typeof zh, string> = {
  sidebar: "GymCraft environment",
  title: "GymCraft environment",
  subtitle: "Select an entity, start an environment, and manage workspace settings for this Session.",
  refresh: "Refresh",
  refreshing: "Refreshing…",
  status: "Environment status",
  currentTask: "Task for this run",
  taskHint: "Leave blank to use the default task from the workspace settings.",
  entity: "Environment entity",
  entityPlaceholder: "Select after environment discovery",
  noEntity: "No environments found at this address",
  occupied: "Occupied",
  start: "Start and reset",
  starting: "Starting…",
  stop: "Stop",
  stopping: "Stopping…",
  startWarning: "Starting performs one reset and restores the environment baseline.",
  openSession: "Open this Session in DSH before starting the environment.",
  workspaceConfig: "Workspace settings",
  workspaceHint: "Only explicit overrides are saved. Clear a field to inherit globally, or follow the current global settings.",
  files: "Linked configuration files",
  defaults: "Follow global",
  undo: "Discard changes",
  save: "Save",
  saving: "Saving…",
  saved: "Saved to the workspace configuration files; applies to the next start.",
  unsaved: "Save or discard your changes before refreshing.",
  loading: "Loading workspace settings…",
  steps: "Steps",
  detectLoading: "Discovering environments…",
  detectError: "Environment discovery failed",
}

/** 调用指定 Remote 操作，并把协议错误转换为界面可展示的异常。 */
async function call<T>(remote: ClientRemote, operation: RemoteOperation,
  input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const result = await gymcraftRemote.methods[operation].invoke(remote, input, signal) as unknown as
    { ok: true; value: unknown } | { ok: false; error: { message: string } }
  if (!result.ok) throw Error(result.error.message)
  return result.value as T
}

/** 订阅宿主配置表单，保留类实例方法的正确接收者。 */
function useConfigForm(form: ConfigForm): Snapshot {
  const subscribe = useCallback(
    /** 转调表单实例的订阅方法。 */
    (listener: () => void) => form.subscribe(listener), [form])
  const getSnapshot = useCallback(
    /** 转调表单实例的快照读取方法。 */
    () => form.getSnapshot(), [form])
  return useSyncExternalStore(subscribe, getSnapshot)
}

/** 布尔设置直接显示当前值，不再提供三态继承选项。 */
function Toggle({ name, label, value, change }: {
  name: string; label: string; value?: boolean; change: (value: boolean) => void
}) {
  return <label className="gc-check"><input type="checkbox" name={name} checked={value ?? false}
    onChange={/** 保存明确的开启或关闭状态。 */ event => change(event.target.checked)} />{label}</label>
}

/** 统一数值输入；可选字段可留空，保存时补齐具有内置默认值的字段。 */
function Numeric({ name, label, value, change, min, max, decimal, hint }: {
  name: string; label: string; value?: number; min?: number; max?: number; decimal?: boolean; hint?: string
  change: (value?: number) => void
}) {
  return <label>{label}
    <input name={name} type="number" value={value ?? ""} min={min} max={max}
      step={decimal ? "any" : 1} placeholder={hint} onChange={
        /** 空字符串不能被转换为 0。 */
        event => change(event.target.value === "" ? undefined : event.target.valueAsNumber)
      } />
  </label>
}

/** 编辑字符串类型的自定义组件参数，空字符串与清除覆盖分开处理。 */
function TextOption({ name, value, change }: {
  name: string; value: string; change: (value?: string) => void
}) {
  return <label>{name}<span className="gc-text-option">
    <input name={name} value={value} onChange={event => change(event.target.value)} />
    <button type="button" aria-label={"清除 " + name + " 的覆盖"} onClick={() => change(undefined)}>清除</button>
  </span></label>
}

/** 编辑数组或对象类型的自定义组件参数，非法 JSON 在离焦时回退到最后的有效值。 */
function JsonOption({ name, value, change }: {
  name: string; value: ComponentValue; change: (value: ComponentValue) => void
}) {
  const [text, setText] = useState(() => JSON.stringify(value, null, 2))
  const [error, setError] = useState("")
  const [focused, setFocused] = useState(false)
  useEffect(() => {
    if (!focused) setText(JSON.stringify(value, null, 2))
  }, [value, focused])
  return <label>{name}<textarea name={name} rows={4} value={text}
    onFocus={() => setFocused(true)}
    onChange={event => {
      const next = event.target.value
      setText(next)
      try {
        const parsed: unknown = JSON.parse(next)
        if (typeof parsed !== "object" || parsed === null || !isComponentValue(parsed)) {
          throw Error("必须是有效的 JSON 数组或对象，且不能包含 null")
        }
        change(parsed)
        setError("")
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    }}
    onBlur={() => {
      setFocused(false)
      if (error) {
        setText(JSON.stringify(value, null, 2))
        setError("")
      }
    }} />
    {error && <span className="gc-error">{error}</span>}</label>
}

/** 用原始字段名映射表单值，清空单项不会将 undefined 写入配置。 */
function assign<T extends object, K extends keyof T>(current: T, key: K, value: T[K] | undefined): T {
  const next = { ...current }
  if (value === undefined || value === "") delete next[key]
  else next[key] = value
  return next
}

/** 全局与工作区共用的字段组；实体 UUID 不属于配置，改由启动卡片选择。 */
function OverrideFields({ value, disabled, change }: {
  value: Overrides; disabled: boolean; change: (next: Overrides) => void
}) {
  /** 绑定普通配置字段的输入回调。 */
  function field<K extends keyof Overrides>(key: K) {
    /** 更新指定字段。 */
    return (next: Overrides[K]) => change(assign(value, key, next))
  }

  /** 更新组件参数；字符串可显式设为空文本，清除覆盖才传 undefined。 */
  function component(id: string, key: string, allowEmptyString = false) {
    /** 保持同一组件下其他参数不变。 */
    return (next?: ComponentValue) => {
      const options = { ...value.components }
      const item = allowEmptyString && next === ""
        ? { ...options[id], [key]: "" }
        : assign(options[id] ?? {}, key, next)
      if (Object.keys(item).length) options[id] = item
      else delete options[id]
      field("components")(options)
    }
  }

  const fields = value.feedback_fields
  const custom = Object.entries(value.components ?? {}).flatMap(([componentId, options]) =>
    Object.entries(options).filter(([key]) => {
      const id = canonicalComponentId(componentId)
      return !componentFields.some(([knownId, knownKey]) => knownId === id && knownKey === key)
    }).map(([key, current]) => ({ componentId, key, current })))
  custom.sort((left, right) => (left.componentId + "." + left.key).localeCompare(right.componentId + "." + right.key))

  // 内置字段使用友好标签，自定义字段始终显示原始组件 ID 和参数键。
  return <fieldset disabled={disabled}>
    <div className="gc-grid">
      <label>服务地址<input name="address" placeholder="localhost:50051" value={value.address ?? ""}
        onChange={/** 编辑连接地址。 */ event => field("address")(event.target.value)} /></label>
    </div>
    <label>默认任务<textarea name="task" rows={3} value={value.task ?? ""} placeholder="本次任务留空时使用"
      onChange={/** 更新默认任务。 */ event => field("task")(event.target.value)} /></label>

    <details>
      <summary>环境重置</summary>
      <p>随机种子留空时随机；回合步数上限仅对支持该选项的任务环境生效。</p>
      <div className="gc-grid">
        <Numeric name="seed" label="随机种子" min={-2147483648} hint="不指定（随机）"
          value={value.seed} change={field("seed")} />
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
        <Numeric name="max_invalid_retries" label="非法动作重试次数" min={0} hint="3"
          value={value.max_invalid_retries} change={field("max_invalid_retries")} />
        <Numeric name="float_precision" label="观测小数位数" min={0} max={100} hint="2"
          value={value.float_precision} change={field("float_precision")} />
      </div>
      <p>勾选的字段进入工具结果，其余字段仅随最新观测发送；取消全部勾选表示不在工具历史保留这些字段。</p>
      <div className="gc-checks">{Object.entries(feedbackLabels).map(
        /** 逐个设置观测字段的反馈位置。 */
        ([id, label]) => <label key={id} className="gc-check">
          <input type="checkbox" name={id} checked={fields?.includes(id) ?? false}
            onChange={/** 取消全部选项时保留明确的空数组。 */ event =>
              field("feedback_fields")(event.target.checked ? [...fields ?? [], id] : (fields ?? []).filter(
                /** 移除当前字段。 */
                key => key !== id))} />{label}
        </label>)}</div>
    </details>

    <details>
      <summary>组件参数</summary>
      <p>已填入服务端组件默认值。恢复默认会清除额外组件设置；服务端可能跨重置保留参数。</p>
      <div className="gc-grid">{componentFields.map(
        /** 按组件参数类型显示正数、整数或布尔值。 */
        ([id, key, label, type]) => {
          const name = id + "." + key
          const current = value.components?.[id]?.[key]
          return type === "boolean"
            ? <Toggle key={name} name={name} label={label} value={current as boolean | undefined} change={component(id, key)} />
            : <Numeric key={name} name={name} label={label} value={current as number | undefined}
                decimal={type === "number"} min={type === "number" ? 0 : 1}
                max={type === "integer" ? 2147483647 : undefined} change={component(id, key)} />
        })}</div>
      {custom.length > 0 && <section className="gc-custom-options"><h4>自定义组件参数</h4>
        <div className="gc-grid">{custom.map(({ componentId, key, current }) => {
          const name = componentId + "." + key
          if (typeof current === "string") {
            return <TextOption key={name} name={name} value={current} change={component(componentId, key, true)} />
          }
          if (typeof current === "number") {
            return <Numeric key={name} name={name} label={name} value={current} decimal change={component(componentId, key)} />
          }
          if (typeof current === "boolean") {
            return <Toggle key={name} name={name} label={name} value={current} change={component(componentId, key)} />
          }
          return <JsonOption key={name} name={name} value={current} change={component(componentId, key)} />
        })}</div></section>}
    </details>
  </fieldset>
}

/** 把全局配置草稿绑定到开始编辑时的版本，保存冲突时保留草稿。 */
function Settings({ form }: { form: ConfigForm }) {
  const source = useConfigForm(form)
  const [draft, setDraft] = useState<{ value: Overrides; revision?: number }>()
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const value = draft?.value ?? withDefaultOverrides(source.value?.overrides)

  /** 编辑当前分区，保留用户首次输入时的版本号。 */
  function edit(next: Overrides) {
    setDraft({ value: next, revision: draft?.revision ?? source.revision })
    setMessage("")
  }

  /** 将全页设置一次性提交给当前 profile，作为工作区配置的回退值。 */
  async function save(event: FormEvent) {
    event.preventDefault()
    if (!draft || draft.revision === undefined || !source.writable || pending.current) return
    try {
      const next = withDefaultOverrides(draft.value)
      validateOverrides(next)
      pending.current = true
      setSaving(true)
      const ok = await form.mutate([{ op: "set", path: ["overrides"], value: next }], draft.revision)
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
  const disabled = !source.writable || source.revision === undefined || saving
  return <form className="gymcraft-config" onSubmit={save}>
    <header><strong>全局配置</strong>
      <p>用于所有工作区的回退值。实体在 GymCraft 侧边栏按工作区选择；保存不会修改项目文件或重置游戏。</p>
    </header>
    <OverrideFields value={value} disabled={disabled} change={edit} />
    <footer>
      <button type="button" disabled={disabled} onClick={/** 填入内置默认值，等待显式保存。 */ () => {
        edit(createDefaultOverrides())
        setMessage("已填入默认值，点击保存后生效。")
      }}>恢复默认</button>
      <span role="status">{source.writable ? message : "当前配置为只读"}</span>
      <button type="button" disabled={!draft || saving} onClick={/** 放弃草稿。 */ () => {
        setDraft(undefined)
        setMessage("")
      }}>撤销修改</button>
      <button type="submit" disabled={!draft || disabled}>{saving ? "保存中…" : "保存"}</button>
    </footer>
  </form>
}

/** 递归比较配置值，忽略对象键顺序和 undefined 属性。 */
function sameValue(left: unknown, right: unknown): boolean {
  /** 将对象规范化为按键排序的 JSON 可表示值。 */
  function normalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalize)
    if (typeof value !== "object" || value === null) return value
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, normalize(item)]))
  }
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right))
}

interface WorkspaceDraft {
  revision: string
  value: Overrides
  explicit: Overrides
}

/** 将一处有效值编辑映射为稀疏覆盖，撤销编辑时恢复文件原来的覆盖状态。 */
function editExplicit(snapshot: WorkspaceSnapshot, draft: WorkspaceDraft, next: Overrides): Overrides {
  const previous = draft.value
  const explicit: Overrides = { ...draft.explicit, components: { ...draft.explicit.components } }
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as (keyof Overrides)[])
  for (const key of keys) {
    if (key === "components" || sameValue(previous[key], next[key])) continue
    const restored = sameValue(next[key], snapshot.values[key])
    const value = restored ? snapshot.explicit[key] : next[key]
    if (value === undefined || value === "") delete explicit[key]
    else explicit[key] = value as never
  }
  const ids = new Set([...Object.keys(previous.components ?? {}), ...Object.keys(next.components ?? {})])
  for (const id of ids) {
    const namespaced = "gymcraft:" + id
    const rawId = Object.hasOwn(draft.explicit.components ?? {}, id) ? id
      : Object.hasOwn(draft.explicit.components ?? {}, namespaced) ? namespaced : id
    const names = new Set([...Object.keys(previous.components?.[id] ?? {}), ...Object.keys(next.components?.[id] ?? {})])
    for (const key of names) {
      const before = previous.components?.[id]?.[key]
      const after = next.components?.[id]?.[key]
      if (sameValue(before, after)) continue
      const restored = sameValue(after, snapshot.values.components?.[id]?.[key])
      const value = restored ? snapshot.explicit.components?.[rawId]?.[key] : after
      const item = { ...explicit.components?.[rawId] }
      if (value === undefined) delete item[key]
      else item[key] = value
      if (Object.keys(item).length) explicit.components![rawId] = item
      else delete explicit.components![rawId]
    }
  }
  if (!Object.keys(explicit.components ?? {}).length) delete explicit.components
  return explicit
}

/** 编辑一个工作区的有效配置，稀疏保存覆盖项并携带文件乐观锁版本。 */
function WorkspaceEditor({ snapshot, defaults, remote, sessionId, saved, dirtyChanged, t }: {
  snapshot: WorkspaceSnapshot; defaults: Overrides; remote: ClientRemote; sessionId: string
  saved(snapshot: WorkspaceSnapshot): void; dirtyChanged(dirty: boolean): void; t: Translate
}) {
  const [draft, setDraft] = useState<WorkspaceDraft>()
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)
  const currentDraft = draft?.revision === snapshot.revision ? draft : undefined
  const value = currentDraft?.value ?? snapshot.values
  const disabled = saving
  const dirty = Boolean(currentDraft)

  useEffect(() => {
    dirtyChanged(dirty)
    return () => { dirtyChanged(false) }
  }, [dirty, dirtyChanged])

  /** 校验有效值并只保存项目显式覆盖，成功后由父组件替换文件快照。 */
  async function save(event: FormEvent) {
    event.preventDefault()
    if (!currentDraft || saving) return
    try {
      validateOverrides(currentDraft.value)
      setSaving(true)
      const request: SaveWorkspaceRequest = { revision: snapshot.revision, values: currentDraft.explicit }
      const next = await call<WorkspaceSnapshot>(remote, "gymcraft/saveWorkspace", { sessionId, request })
      setDraft(undefined)
      setMessage(t("saved"))
      saved(next)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  /** 更新草稿；完全回到快照时直接退出编辑状态。 */
  function change(next: Overrides) {
    const base = currentDraft ?? { revision: snapshot.revision, value: snapshot.values, explicit: snapshot.explicit }
    const explicit = editExplicit(snapshot, base, next)
    if (sameValue(next, snapshot.values) && sameValue(explicit, snapshot.explicit)) setDraft(undefined)
    else setDraft({ revision: snapshot.revision, value: next, explicit })
    setMessage("")
  }

  return <section className="gc-workspace">
    <h2>{t("workspaceConfig")}</h2>
    <p>{t("workspaceHint")}</p>
    {currentDraft && <p className="gc-warning">{t("unsaved")}</p>}
    <div className="gc-files"><span>{t("files")}</span>
      <code>{snapshot.environmentPath}</code><code>{snapshot.llmPath}</code></div>
    <form className="gymcraft-config" onSubmit={save}>
      <OverrideFields value={value} disabled={disabled} change={change} />
      <footer>
        <button type="button" disabled={disabled} onClick={() => {
          setDraft({ revision: snapshot.revision, value: withDefaultOverrides(defaults), explicit: {} })
          setMessage("")
        }}>{t("defaults")}</button>
        <span role="status">{message}</span>
        <button type="button" disabled={!currentDraft || saving} onClick={() => { setDraft(undefined); setMessage("") }}>
          {t("undo")}</button>
        <button type="submit" disabled={!currentDraft || disabled}>{saving ? t("saving") : t("save")}</button>
      </footer>
    </form>
  </section>
}

/** 读取浏览器保存的实体选择，存储不可用时退化为当前组件状态。 */
function rememberedEntity(key: string): string {
  try { return globalThis.localStorage?.getItem(key) ?? "" } catch { return "" }
}

/** 记录用户在某工作区选择的实体，但不写入任何配置文件。 */
function rememberEntity(key: string, entityUuid: string): void {
  try {
    if (entityUuid) globalThis.localStorage?.setItem(key, entityUuid)
    else globalThis.localStorage?.removeItem(key)
  } catch { /* 隐私模式下仅保留当前页面状态。 */ }
}

/** GymCraft 会话 Tab：状态、实体、启停与当前工作区配置。 */
function EnvironmentPanel({ form, remote, sessionId, useTabInfo, t }: PanelProps & {
  form: ConfigForm; remote: ClientRemote; t: Translate
}) {
  const { tab } = useTabInfo()
  const globalSource = useConfigForm(form)
  const [status, setStatus] = useState<GameStatus>()
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot>()
  const [workspaceError, setWorkspaceError] = useState("")
  const [workspaceDirty, setWorkspaceDirty] = useState(false)
  const [environments, setEnvironments] = useState<EnvironmentList>()
  const [discoveryLoading, setDiscoveryLoading] = useState(false)
  const [entityUuid, setEntityUuid] = useState("")
  const [task, setTask] = useState("")
  const [busy, setBusy] = useState<"start" | "stop" | "refresh" | "">("")
  const [error, setError] = useState("")
  const [discoveryError, setDiscoveryError] = useState("")
  const generation = useRef(0)
  const discoveryAbort = useRef<AbortController | undefined>(undefined)
  const startAbort = useRef<AbortController | undefined>(undefined)
  const storageKey = "gymcraft:entity:" + (workspace?.directory ?? sessionId)

  /** 读取状态、文件和环境列表；各请求独立失败，避免离线游戏遮住配置。 */
  const refresh = useCallback(async (id: string, showBusy = false) => {
    if (!id) return
    const ticket = ++generation.current
    discoveryAbort.current?.abort()
    const controller = new AbortController()
    discoveryAbort.current = controller
    if (showBusy) setBusy("refresh")
    setError("")
    setDiscoveryError("")
    setWorkspaceError("")
    setDiscoveryLoading(true)
    try {
      const [nextStatus, nextWorkspace, nextEnvironments] = await Promise.allSettled([
        call<GameStatus>(remote, "gymcraft/status", { sessionId: id }),
        call<WorkspaceSnapshot>(remote, "gymcraft/workspace", { sessionId: id }),
        call<EnvironmentList>(remote, "gymcraft/environments", { sessionId: id }, controller.signal),
      ])
      if (ticket !== generation.current) return
      if (nextStatus.status === "fulfilled") setStatus(nextStatus.value)
      else setError(nextStatus.reason instanceof Error ? nextStatus.reason.message : String(nextStatus.reason))
      if (nextWorkspace.status === "fulfilled") {
        setWorkspace(nextWorkspace.value)
        setTask(current => current || nextWorkspace.value.values.task || "")
      } else {
        setWorkspace(undefined)
        setWorkspaceError(nextWorkspace.reason instanceof Error
          ? nextWorkspace.reason.message : String(nextWorkspace.reason))
      }
      if (nextEnvironments.status === "fulfilled") {
        const list = nextEnvironments.value
        setEnvironments(list)
        setEntityUuid(current => {
          const directory = nextWorkspace.status === "fulfilled" ? nextWorkspace.value.directory : id
          const remembered = rememberedEntity("gymcraft:entity:" + directory)
          const candidates = [current, remembered, status?.entityUuid]
          if (status?.entityUuid && (status.phase === "running" || status.phase === "ended") &&
            list.items.some(item => item.entityUuid === status.entityUuid)) return status.entityUuid
          const matched = candidates.find(candidate => candidate && list.items.some(
            item => item.entityUuid === candidate && !item.connected))
          if (matched) return matched
          const available = list.items.filter(item => !item.connected)
          if (available.length === 1) return available[0].entityUuid
          return candidates.find(candidate => candidate && list.items.some(item => item.entityUuid === candidate)) ?? ""
        })
      } else {
        setEnvironments(undefined)
        setDiscoveryError(nextEnvironments.reason instanceof Error
          ? nextEnvironments.reason.message : String(nextEnvironments.reason))
      }
    } finally {
      if (ticket === generation.current) setDiscoveryLoading(false)
      if (showBusy && ticket === generation.current) setBusy("")
    }
  }, [remote, status?.entityUuid])

  // 切换会话后清空旧数据，再并行读取新工作区。
  useEffect(() => {
    setStatus(undefined)
    setWorkspace(undefined)
    setWorkspaceError("")
    setEnvironments(undefined)
    setDiscoveryLoading(false)
    setEntityUuid("")
    setTask("")
    if (sessionId) void refresh(sessionId)
    return () => {
      generation.current++
      discoveryAbort.current?.abort()
      startAbort.current?.abort()
    }
  }, [sessionId]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 只刷新游戏状态，用于运行中的轻量更新。 */
  const refreshStatus = useCallback(async () => {
    if (!sessionId || !tab.visible) return
    try { setStatus(await call<GameStatus>(remote, "gymcraft/status", { sessionId })) } catch { /* 保留最后可用状态。 */ }
  }, [remote, sessionId, tab.visible])

  useEffect(() => {
    if (!tab.visible) return
    if (status?.phase !== "running" && status?.phase !== "starting") return
    const timer = setInterval(() => { void refreshStatus() }, 3000)
    return () => clearInterval(timer)
  }, [status?.phase, refreshStatus, tab.visible])

  /** 使用当前选择和任务启动环境，并立即显示 Host 返回状态。 */
  async function start() {
    if (!sessionId || !entityUuid || busy || !detectionCurrent || !selectedEnvironment || selectedEnvironment.connected) return
    setBusy("start")
    setError("")
    const controller = new AbortController()
    startAbort.current = controller
    try {
      rememberEntity(storageKey, entityUuid)
      setStatus(await call<GameStatus>(remote, "gymcraft/start",
        { sessionId, request: { entityUuid, task, address: environments?.address ?? "" } }, controller.signal))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      await refreshStatus()
    } finally { setBusy("") }
  }

  /** 停止当前会话的环境，并刷新占用状态。 */
  async function stop() {
    if (!sessionId || busy) return
    setBusy("stop")
    setError("")
    try {
      setStatus(await call<GameStatus>(remote, "gymcraft/stop", { sessionId }))
      if (sessionId) await refresh(sessionId)
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy("") }
  }

  const selectedEnvironment = environments?.items.find(item => item.entityUuid === entityUuid)
  const running = status?.phase === "running" || status?.phase === "starting"
  const engaged = running || status?.phase === "ended"
  const detectionCurrent = Boolean(environments && workspace && !discoveryLoading && !discoveryError &&
    environments.address === workspace.values.address)
  const defaults = withDefaultOverrides(globalSource.value?.overrides)
  return <section className="gymcraft-panel" aria-label={t("title")}>
    <header className="gc-panel-header"><div><h1>{t("title")}</h1><p>{t("subtitle")}</p></div>
      <button type="button" disabled={!sessionId || Boolean(busy) || workspaceDirty} onClick={() => void refresh(sessionId, true)}>
        {busy === "refresh" ? t("refreshing") : t("refresh")}</button></header>
    <div className="gc-panel-body">
      {error && <p className="gc-error" role="alert">{error}</p>}
      <section className="gc-status-card">
        <div className="gc-section-title"><h2>{t("status")}</h2>
          <span className={"gc-phase gc-" + (status?.phase ?? "stopped")}>{status?.text ?? "…"}</span></div>
        <div className="gc-status-meta"><span>{t("steps")}: {status?.steps ?? 0}</span>
          {status?.entityUuid && <code>{status.entityUuid}</code>}</div>
        <label>{t("currentTask")}<textarea rows={2} value={task} disabled={engaged || Boolean(busy)}
          placeholder={t("taskHint")} onChange={event => setTask(event.target.value)} /></label>
        <label>{t("entity")}<div className="gc-entity-row"><select name="environment_entity" value={entityUuid}
          disabled={engaged || Boolean(busy) || !environments} onChange={event => {
            setEntityUuid(event.target.value)
            rememberEntity(storageKey, event.target.value)
          }}>
          <option value="">{t("entityPlaceholder")}</option>
          {environments?.items.map(item => <option key={item.entityUuid} value={item.entityUuid} disabled={item.connected}>
            {item.envType} · {item.entityUuid}{item.connected ? " · " + t("occupied") : ""}</option>)}
        </select><button type="button" disabled={running || Boolean(busy) || workspaceDirty}
          onClick={() => void refresh(sessionId, true)}>
          {t("refresh")}</button></div></label>
        {discoveryError && <p className="gc-warning">{t("detectError")}: {discoveryError}</p>}
        {discoveryLoading && !discoveryError && <p className="gc-warning">{t("detectLoading")}</p>}
        {!discoveryLoading && !discoveryError && environments && !environments.items.length &&
          <p className="gc-warning">{t("noEntity")}</p>}
        <p className="gc-warning">{t("startWarning")}</p>
        {status && !status.agentReady && <p className="gc-warning">{t("openSession")}</p>}
        <div className="gc-actions">
          <button type="button" className="gc-primary" disabled={!sessionId || !entityUuid || !status?.agentReady ||
            engaged || Boolean(busy) || workspaceDirty || !detectionCurrent || !selectedEnvironment ||
            selectedEnvironment.connected} onClick={() => void start()}>
            {busy === "start" ? t("starting") : t("start")}</button>
          <button type="button" disabled={!engaged || Boolean(busy)} onClick={() => void stop()}>
            {busy === "stop" ? t("stopping") : t("stop")}</button>
        </div>
      </section>
      {workspace
        ? <WorkspaceEditor snapshot={workspace} defaults={defaults} remote={remote}
            sessionId={sessionId} t={t} dirtyChanged={setWorkspaceDirty} saved={next => {
              setWorkspace(next)
              setError("")
              setEntityUuid("")
              setEnvironments(undefined)
              void refresh(sessionId)
            }} />
        : workspaceError
          ? <section className="gc-workspace"><h2>{t("workspaceConfig")}</h2>
              <p className="gc-error" role="alert">{workspaceError}</p></section>
          : <p>{t("loading")}</p>}
    </div>
  </section>
}

/** 方块与方块实体的简洁图标，颜色继承当前侧边栏主题。 */
function PanelIcon({ size = 16 }: { size?: number }) {
  return <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
    <path d="M10 2 17 6v8l-7 4-7-4V6l7-4Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    <path d="m3 6 7 4 7-4M10 10v8M6.5 4l7 4" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
  </svg>
}

/** 注册全局配置页和当前会话的右侧 GymCraft Tab，并挂载私有 Remote 命名空间。 */
export async function apply(ctx: ClientContext): Promise<void> {
  const unmount = await ctx.remote.$mount(gymcraftRemote)
  ctx.effect(() => unmount)
  ctx.effect(() => ctx.locale.register("gymcraft", "zh", zh))
  ctx.effect(() => ctx.locale.register("gymcraft", "en", en))
  const t = ctx.locale.bind("gymcraft")
  const form = ctx.configForms.get("gymcraft")
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: "gymcraft-dsh", kind: "gymcraft", keepMounted: true, title: () => t("sidebar"),
    guide: [{ id: "environment", order: 40, title: () => t("sidebar"), description: () => t("subtitle"), icon: PanelIcon }],
  }))

  ctx.slots.inject("plugins.bundle.config",
    /** 插件页面声明插槽后由 DSH 管理注册的生命周期。 */
    () => ctx.slots.register({ name: "plugins.bundle.config", key: "gymcraft-dsh" },
      /** 提供当前配置的独立编辑页。 */
      () => <Settings form={form} />))
  // $mount 先安装命名空间，inject 再声明实际使用，满足 Cordis 的服务访问检查。
  ctx.inject(["remote.gymcraft"], remoteCtx => {
    ctx.slots.inject("sidebar.right.pane.tab",
      /** 右侧 Tab 由宿主绑定当前 Session，不再提供会话下拉框。 */
      () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: "gymcraft-dsh" },
        (props: PanelProps) => <EnvironmentPanel {...props} form={form} remote={remoteCtx.remote} t={t} />))
  })
}
