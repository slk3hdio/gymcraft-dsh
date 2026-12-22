import {
  useCallback, useEffect, useId, useRef, useState, useSyncExternalStore,
  type FormEvent, type ReactElement, type ReactNode,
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
  subtitle: "选择实体、启动环境，管理当前工作区配置。",
  refresh: "刷新",
  refreshing: "刷新中…",
  refreshTip: "重新读取环境状态、实体列表和工作区配置。",
  refreshBlockedTip: "请先保存或撤销工作区修改，再刷新。",
  status: "环境状态",
  statusLoading: "读取中…",
  statusUnknown: "状态未知",
  currentTask: "本次任务",
  taskHint: "留空时使用默认任务",
  taskDefaultHint: "留空使用默认任务：",
  taskTip: "本次任务只对这一次启动生效；留空时使用工作区当前的默认任务。",
  entity: "环境实体",
  entityPlaceholder: "选择环境实体",
  entityTip: "选择要连接的 GymCraft 环境实体；已占用的实体不可选。",
  noEntity: "当前地址未发现可用环境",
  noEntityTip: "未发现可用环境，请检查外部服务和地址后刷新重试。",
  occupied: "已占用",
  start: "启动并重置",
  starting: "启动中…",
  stop: "停止",
  stopping: "停止中…",
  startNote: "启动会重置游戏进度。",
  startTip: "启动会连接所选实体并执行一次 reset，将环境恢复到初始状态。",
  stopTip: "停止当前会话的环境并释放连接，不会额外重置游戏。",
  stopDisabledTip: "当前没有可停止的环境。",
  stopPendingTip: "环境正在启动或已有待处理的启停操作，当前不能停止。",
  runningTip: "环境正在运行，无需重复启动。",
  busyTip: "正在处理，请稍候。",
  openSession: "请先在 DSH 中打开此会话，才能启动环境。",
  sessionUnavailable: "当前会话不可用，请重新打开该会话。",
  selectEntityTip: "请选择要连接的环境实体。",
  occupiedTip: "所选实体已被占用，请选择其他实体。",
  endedTip: "回合已结束，先停止环境才能重新启动。",
  dirtyStartTip: "请先保存或撤销工作区修改，再启动环境。",
  addressChangedTip: "服务地址已变更，请刷新环境列表。",
  workspaceUnavailable: "工作区配置不可用，无法启动环境。",
  statusErrorHint: "环境状态读取失败，请刷新重试。",
  currentEntity: "当前实体",
  workspaceConfig: "工作区配置",
  workspaceHint: "仅保存与全局不同的字段；留空即跟随全局。",
  workspaceHelp: "每个字段只在此工作区显式修改后写入项目文件。清空一个字段会删除对应覆盖并继承当前全局值；「跟随全局」会移除全部覆盖。保存后下次启动生效。",
  followGlobalTip: "移除当前工作区的全部覆盖，改用当前全局配置；保存后生效。",
  defaultsApplied: "已载入当前全局配置，保存后生效。",
  alreadyGlobal: "当前工作区已使用全局配置，没有需要保存的覆盖。",
  files: "保存位置",
  filesTip: "保存时写入的两个工作区配置文件；不会写入实体 UUID。",
  defaults: "跟随全局",
  undo: "撤销修改",
  undoTip: "放弃未保存的修改，恢复为已保存的设置。",
  save: "保存",
  saving: "保存中…",
  savingTip: "正在保存，请稍候。",
  saveTip: "保存工作区覆盖；下次启动环境时生效。",
  saveDisabled: "没有需要保存的修改。",
  invalidJsonStatus: "有无效的 JSON，请修正后再保存。",
  invalidJsonSaveTip: "请先修正无效的 JSON 字段。",
  undoDisabled: "没有可撤销的修改。",
  saved: "已保存，下次启动环境时生效。",
  unsaved: "未保存的修改",
  loading: "正在读取工作区配置…",
  steps: "步数",
  detectLoading: "正在自动检测环境…",
  detectError: "环境自动检测失败",
  serviceUnreachable: "无法连接到 GymCraft 服务，请确认外部游戏进程已启动。",
  detectFailed: "环境检测失败。请检查服务地址，然后刷新重试。",
  errorDetails: "查看错误详情",
  approvalStart: "模型申请启动 GymCraft",
  approvalStop: "模型申请停止 GymCraft",
  approvalHint: "请核对本次影响；授权仅对这一次操作有效。",
  allowOnce: "允许本次",
  rejectOnce: "拒绝",
}

const en: Record<keyof typeof zh, string> = {
  sidebar: "GymCraft environment",
  title: "GymCraft environment",
  subtitle: "Choose an entity, start the environment, and manage workspace settings.",
  refresh: "Refresh",
  refreshing: "Refreshing…",
  refreshTip: "Reload the environment status, entity list, and workspace settings.",
  refreshBlockedTip: "Save or discard your workspace changes before refreshing.",
  status: "Environment status",
  statusLoading: "Loading…",
  statusUnknown: "Status unknown",
  currentTask: "Task for this run",
  taskHint: "Leave blank to use the default task",
  taskDefaultHint: "Uses the workspace default when blank: ",
  taskTip: "Applies only to this run. Leave blank to use the current default task from the workspace settings.",
  entity: "Environment entity",
  entityPlaceholder: "Select an environment",
  entityTip: "Choose the GymCraft environment to connect to. Occupied environments are unavailable.",
  noEntity: "No environments found at this address",
  noEntityTip: "No environments found. Check the external service and address, then refresh.",
  occupied: "Occupied",
  start: "Start and reset",
  starting: "Starting…",
  stop: "Stop",
  stopping: "Stopping…",
  startNote: "Starting resets game progress.",
  startTip: "Connecting to the selected entity performs one reset and restores the environment to its initial state.",
  stopTip: "Stop the environment for this Session and release the connection without another reset.",
  stopDisabledTip: "There is no environment to stop.",
  stopPendingTip: "The environment is starting or another start/stop is pending, so it cannot be stopped right now.",
  runningTip: "The environment is already running.",
  busyTip: "An operation is in progress. Please wait.",
  openSession: "Open this Session in DSH before starting the environment.",
  sessionUnavailable: "This Session is unavailable. Reopen it to continue.",
  selectEntityTip: "Select an environment entity to connect to.",
  occupiedTip: "The selected entity is occupied. Choose another one.",
  endedTip: "The episode has ended. Stop the environment before starting it again.",
  dirtyStartTip: "Save or discard your workspace changes before starting the environment.",
  addressChangedTip: "The service address changed. Refresh the environment list.",
  workspaceUnavailable: "Workspace settings are unavailable. The environment cannot start.",
  statusErrorHint: "Could not read the environment status. Refresh to retry.",
  currentEntity: "Current entity",
  workspaceConfig: "Workspace settings",
  workspaceHint: "Only fields that differ from the global settings are saved. Leave a field blank to inherit it.",
  workspaceHelp: "Only fields changed explicitly in this workspace are written to its project files. Clearing a field removes its override and inherits the current global value; Follow global removes every override. Changes apply to the next start.",
  followGlobalTip: "Remove every workspace override and use the current global settings; save to apply.",
  defaultsApplied: "Current global settings loaded. Save to apply.",
  alreadyGlobal: "This workspace already uses the global settings. Nothing needs to be saved.",
  files: "Saved to",
  filesTip: "The two workspace configuration files written on save. The entity UUID is never written.",
  defaults: "Follow global",
  undo: "Discard changes",
  undoTip: "Discard unsaved changes and restore the saved settings.",
  save: "Save",
  saving: "Saving…",
  savingTip: "Saving. Please wait.",
  saveTip: "Save workspace overrides; they apply the next time the environment starts.",
  saveDisabled: "There are no changes to save.",
  invalidJsonStatus: "Fix invalid JSON before saving.",
  invalidJsonSaveTip: "Fix the invalid JSON fields first.",
  undoDisabled: "There are no changes to discard.",
  saved: "Saved. Applies the next time the environment starts.",
  unsaved: "Unsaved changes",
  loading: "Loading workspace settings…",
  steps: "Steps",
  detectLoading: "Discovering environments…",
  detectError: "Environment discovery failed",
  serviceUnreachable: "Unable to reach the GymCraft service. Make sure the external game process is running.",
  detectFailed: "Environment discovery failed. Check the service address, then refresh.",
  errorDetails: "View error details",
  approvalStart: "The model requested a GymCraft start",
  approvalStop: "The model requested a GymCraft stop",
  approvalHint: "Review the impact. This approval applies only to this operation.",
  allowOnce: "Allow once",
  rejectOnce: "Reject",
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

/** 统一的线性图标外框，尺寸与颜色跟随相邻文字和当前主题。 */
function Glyph({ size = 16, children }: { size?: number; children: ReactNode }) {
  return <svg className="gc-glyph" width={size} height={size} viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true">{children}</svg>
}

/** 刷新图标；忙碌时由外层样式负责旋转。 */
function RefreshIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="M16.2 7.4A6.5 6.5 0 1 0 16.5 12" /><path d="M16.2 3.7v3.8h-3.8" /></Glyph>
}

/** 启动按钮图标。 */
function PlayIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="M7 4.9 15 10l-8 5.1V4.9Z" fill="currentColor" stroke="none" /></Glyph>
}

/** 停止按钮图标。 */
function StopIcon({ size }: { size?: number }) {
  return <Glyph size={size}><rect x="5.5" y="5.5" width="9" height="9" rx="1.8" fill="currentColor" stroke="none" /></Glyph>
}

/** 恢复默认与撤销操作共用的回退箭头。 */
function ResetIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="M4.2 7.6A6.2 6.2 0 1 1 5.4 13.8" /><path d="M3.8 3.6v4.2h4.2" /></Glyph>
}

/** 撤销修改的向左弯箭头。 */
function UndoIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="M7.5 5 4 8.5 7.5 12" /><path d="M4.5 8.5h6a4.5 4.5 0 0 1 0 9H8" /></Glyph>
}

/** 保存成功语义的对勾。 */
function CheckIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="m4.5 10.4 3.4 3.3 7.6-7.6" /></Glyph>
}

/** 动作与观测分组图标。 */
function EyeIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="M2.5 10s2.8-4.7 7.5-4.7 7.5 4.7 7.5 4.7-2.8 4.7-7.5 4.7S2.5 10 2.5 10Z" />
    <circle cx="10" cy="10" r="2.2" /></Glyph>
}

/** 组件参数分组图标。 */
function SlidersIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="M4 6h7M15 6h1M4 14h1M9 14h7" /><circle cx="13" cy="6" r="2" />
    <circle cx="7" cy="14" r="2" /></Glyph>
}

/** 配置文件入口图标。 */
function FolderIcon({ size }: { size?: number }) {
  return <Glyph size={size}><path d="M3 6.4c0-.9.7-1.6 1.6-1.6h3.1l1.7 1.8h6c.9 0 1.6.7 1.6 1.6v5.8c0 .9-.7 1.6-1.6 1.6H4.6c-.9 0-1.6-.7-1.6-1.6V6.4Z" /></Glyph>
}

/** 为按钮外壳提供悬浮提示；禁用按钮的说明外壳可聚焦，供键盘用户读取原因。 */
function Tip({ tip, children, disabled = false }: { tip: string; children: ReactNode; disabled?: boolean }) {
  return <span className={"gc-button-tip" + (disabled ? " gc-button-tip-disabled" : "")} title={tip}
    data-tip={tip} tabIndex={disabled ? 0 : undefined} aria-label={disabled ? tip : undefined}>{children}</span>
}

/** 判断底层异常是否属于服务不可达，以便界面只显示简洁摘要。 */
function connectionProblem(raw: string): boolean {
  return /ECONNREFUSED|UNAVAILABLE|No connection established|connection refused/i.test(raw)
}

/** 错误横幅：主文案可直接理解，底层技术细节可以展开和复制。 */
function ProblemNotice({ text, detail, label }: { text: string; detail?: string; label: string }) {
  return <div className="gc-banner gc-banner-error" role="alert">
    <div className="gc-banner-body"><p>{text}</p>
      {detail && detail !== text && <details className="gc-problem-details">
        <summary>{label}</summary><code>{detail}</code></details>}
    </div>
  </div>
}

/** 布尔设置使用开关控件，直接展示当前状态并支持悬浮说明。 */
function Toggle({ name, label, value, change, tip }: {
  name: string; label: string; value?: boolean; change: (value: boolean) => void; tip?: string
}) {
  const checked = value ?? false
  const tooltip = tip ?? label
  return <label className="gc-toggle" title={tooltip}>
    <span className="gc-field-label">{label}</span>
    <span className="gc-toggle-control">
      <span className="gc-toggle-state" aria-hidden="true">{checked ? "开启" : "关闭"}</span>
      <input type="checkbox" role="switch" name={name} checked={checked} title={tooltip}
        onChange={/** 保存明确的开启或关闭状态。 */ event => change(event.target.checked)} />
    </span>
  </label>
}

/** 统一数值输入；占位文案说明留空后的继承结果，提示解释取值含义。 */
function Numeric({ name, label, value, change, min, max, decimal, placeholder, tip }: {
  name: string; label: string; value?: number; min?: number; max?: number; decimal?: boolean
  placeholder?: string; tip?: string; change: (value?: number) => void
}) {
  const tooltip = tip ?? label
  return <label title={tooltip}><span className="gc-field-label">{label}</span>
    <input name={name} type="number" value={value ?? ""} min={min} max={max}
      step={decimal ? "any" : 1} placeholder={placeholder} title={tooltip} onChange={
        /** 空字符串不能被转换为 0。 */
        event => change(event.target.value === "" ? undefined : event.target.valueAsNumber)
      } />
  </label>
}

/** 编辑字符串类型的自定义组件参数，空字符串与清除覆盖分开处理。 */
function TextOption({ name, value, change }: {
  name: string; value: string; change: (value?: string) => void
}) {
  const tip = "自定义文本参数 " + name + "；清除后保存时会移除这个键。"
  return <label title={tip}><span className="gc-field-label">{name}</span><span className="gc-text-option">
    <input name={name} value={value} title={tip} onChange={event => change(event.target.value)} />
    <button type="button" className="gc-btn gc-btn-quiet gc-btn-compact"
      aria-label={"清除 " + name + " 的覆盖"} title="清除此参数值；保存后不再写入这个键。"
      onClick={() => change(undefined)}>清除</button>
  </span></label>
}

/** 编辑数组或对象的自定义组件参数；非法输入保持可见并通知表单阻止保存。 */
function JsonOption({ name, value, change, invalidChanged }: {
  name: string; value: ComponentValue; change: (value: ComponentValue) => void
  invalidChanged?: (name: string, invalid: boolean) => void
}) {
  const errorId = useId()
  const [text, setText] = useState(() => JSON.stringify(value, null, 2))
  const [error, setError] = useState("")
  const accepted = useRef(JSON.stringify(value))
  useEffect(() => {
    const incoming = JSON.stringify(value)
    if (incoming === accepted.current) return
    accepted.current = incoming
    setText(JSON.stringify(value, null, 2))
    setError("")
  }, [value])
  useEffect(() => {
    invalidChanged?.(name, Boolean(error))
    return () => { invalidChanged?.(name, false) }
  }, [error, invalidChanged, name])
  const tip = "自定义 JSON 参数 " + name + "；请输入数组或对象，不能包含 null。"
  return <label title={tip}><span className="gc-field-label">{name}</span><textarea name={name} rows={4} value={text}
    title={tip} aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
    onChange={event => {
      const next = event.target.value
      setText(next)
      try {
        const parsed: unknown = JSON.parse(next)
        if (typeof parsed !== "object" || parsed === null || !isComponentValue(parsed)) {
          throw Error("必须是有效的 JSON 数组或对象，且不能包含 null")
        }
        accepted.current = JSON.stringify(parsed)
        change(parsed)
        setError("")
      } catch (reason) {
        setError(reason instanceof SyntaxError
          ? "JSON 语法错误，请检查括号、引号和逗号。"
          : reason instanceof Error ? reason.message : String(reason))
      }
    }} />
    {error && <span id={errorId} className="gc-field-error" role="alert">{error}</span>}</label>
}

/** 用原始字段名映射表单值，清空单项不会将 undefined 写入配置。 */
function assign<T extends object, K extends keyof T>(current: T, key: K, value: T[K] | undefined): T {
  const next = { ...current }
  if (value === undefined || value === "") delete next[key]
  else next[key] = value
  return next
}

/** 全局与工作区共用的字段组；实体 UUID 不属于配置，改由启动卡片选择。 */
function OverrideFields({ value, disabled, change, inherited, resetToken, invalidChanged }: {
  value: Overrides; disabled: boolean; change: (next: Overrides) => void; inherited?: Overrides
  resetToken: number; invalidChanged?: (name: string, invalid: boolean) => void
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

  /** 生成数值字段的占位：工作区显示当前全局值，全局页显示内置回退。 */
  function placeholder(key: keyof Overrides, fallback: string, builtIn: string): string {
    if (!inherited) return builtIn
    const current = inherited[key]
    return "跟随全局 · " + (current === undefined || current === "" ? fallback : String(current))
  }

  /** 生成组件数值的占位或内置默认值，为空时使用易读的兜底说明。 */
  function componentPlaceholder(id: string, key: string, builtIn: string): string | undefined {
    if (!inherited) return builtIn
    const current = inherited.components?.[id]?.[key]
    return "跟随全局 · " + (typeof current === "number" ? current : "默认")
  }

  const fields = value.feedback_fields
  const builtIn = createDefaultOverrides()
  const custom = Object.entries(value.components ?? {}).flatMap(([componentId, options]) =>
    Object.entries(options).filter(([key]) => {
      const id = canonicalComponentId(componentId)
      return !componentFields.some(([knownId, knownKey]) => knownId === id && knownKey === key)
    }).map(([key, current]) => ({ componentId, key, current })))
  custom.sort((left, right) => (left.componentId + "." + left.key).localeCompare(right.componentId + "." + right.key))
  const addressTip = inherited ? "工作区服务地址；留空时使用当前全局地址。" : "所有工作区默认连接的 GymCraft 服务地址。"
  const taskTip = inherited ? "工作区默认任务；留空时使用当前全局任务。" : "所有工作区默认使用的任务。"
  const feedbackTip = "勾选的字段会随每次工具调用写入历史；未勾选的字段只出现在最新观测中。全部取消会保存为空列表。"

  // 内置字段使用友好标签，自定义字段始终显示原始组件 ID 和参数键。
  return <fieldset disabled={disabled}>
    <div className="gc-grid gc-grid-top">
      <label title={addressTip}><span className="gc-field-label">服务地址</span>
        <input name="address" placeholder={inherited ? "跟随全局 · " + (inherited.address || "未设置") : "localhost:50051"}
          value={value.address ?? ""} title={addressTip} spellCheck={false}
          onChange={/** 编辑连接地址。 */ event => field("address")(event.target.value)} /></label>
      <label title={taskTip}><span className="gc-field-label">默认任务</span>
        <textarea name="task" rows={3} value={value.task ?? ""}
          placeholder={inherited ? "跟随全局 · " + (inherited.task || "未设置") : "未设置"} title={taskTip}
          onChange={/** 更新默认任务。 */ event => field("task")(event.target.value)} /></label>
    </div>

    <details>
      <summary title="随机种子、原版 AI、动作与回合上限等环境重置参数。"> <ResetIcon />
        <span>环境重置</span></summary>
      <div className="gc-details-body"><div className="gc-grid gc-grid-pairs">
        <Numeric name="seed" label="随机种子" min={-2147483648}
          placeholder={placeholder("seed", "随机", "不指定（随机）")}
          tip="随机种子；留空时由服务端随机生成，0 也是有效种子。"
          value={value.seed} change={field("seed")} />
        <Toggle name="disable_vanilla_ai" label="禁用原版 AI" value={value.disable_vanilla_ai}
          tip="开启后禁用 Minecraft 原版生物 AI。" change={field("disable_vanilla_ai")} />
        <Numeric name="max_actions_per_step" label="每步动作上限" min={-2147483648}
          placeholder={placeholder("max_actions_per_step", "默认", "9")}
          tip="一次模型调用最多执行的动作数；0 或负数表示不限制。"
          value={value.max_actions_per_step} change={field("max_actions_per_step")} />
        <Numeric name="max_steps" label="回合步数上限" min={1}
          placeholder={placeholder("max_steps", "环境默认", "使用环境默认值")}
          tip="仅部分任务环境支持。留空时由具体环境决定默认值，不同环境可能不同。"
          value={value.max_steps} change={field("max_steps")} />
      </div></div>
    </details>
    <details>
      <summary title="超时、重试、观测精度及工具历史反馈字段。"><EyeIcon /><span>动作与观测</span></summary>
      <div className="gc-details-body"><div className="gc-grid gc-grid-pairs">
        <Numeric name="default_timeout_seconds" label="默认超时（秒）" min={0} decimal
          placeholder={placeholder("default_timeout_seconds", "默认", "10")}
          tip="单次动作批次未指定超时时使用的秒数。"
          value={value.default_timeout_seconds} change={field("default_timeout_seconds")} />
        <Numeric name="max_timeout_seconds" label="最长超时（秒）" min={0} decimal
          placeholder={placeholder("max_timeout_seconds", "默认", "60")}
          tip="一次动作批次允许指定的最长超时秒数。"
          value={value.max_timeout_seconds} change={field("max_timeout_seconds")} />
        <Numeric name="max_invalid_retries" label="非法动作重试次数" min={0}
          placeholder={placeholder("max_invalid_retries", "默认", "3")}
          tip="模型输出非法动作时允许重试的次数。"
          value={value.max_invalid_retries} change={field("max_invalid_retries")} />
        <Numeric name="float_precision" label="观测小数位数" min={0} max={100}
          placeholder={placeholder("float_precision", "默认", "2")}
          tip="观测数值保留的小数位数。"
          value={value.float_precision} change={field("float_precision")} />
      </div>
      <div className="gc-feedback">
        <div className="gc-group-label" title={feedbackTip}><span>工具历史保留的反馈</span></div>
        <div className="gc-checks">{Object.entries(feedbackLabels).map(
          /** 逐个设置观测字段的反馈位置。 */
          ([id, label]) => <label key={id} className="gc-check" title={label + "：" + feedbackTip}>
            <input type="checkbox" name={id} checked={fields?.includes(id) ?? false}
              onChange={/** 取消全部选项时保留明确的空数组。 */ event =>
                field("feedback_fields")(event.target.checked ? [...fields ?? [], id] : (fields ?? []).filter(
                  /** 移除当前字段。 */
                  key => key !== id))} />{label}
          </label>)}</div>
      </div></div>
    </details>

    <details>
      <summary title="服务端组件参数。内置默认值来自组件类；重置时，未指定的参数可能沿用上一次的值。"><SlidersIcon />
        <span>组件参数</span></summary>
      <div className="gc-details-body"><div className="gc-grid gc-grid-components">{componentFields.map(
        /** 按组件参数类型显示正数、整数或布尔值。 */
        ([id, key, label, type]) => {
          const name = id + "." + key
          const current = value.components?.[id]?.[key]
          const fallback = (builtIn.components as Record<string, Record<string, ComponentValue>>)[id]?.[key]
          const tip = name + " · " + label + "。" + (type === "boolean" ? "布尔开关。"
            : type === "integer" ? "正整数。" : "大于 0 的数值。")
          return type === "boolean"
            ? <Toggle key={name} name={name} label={label} value={current as boolean | undefined} tip={tip}
                change={component(id, key)} />
            : <Numeric key={name} name={name} label={label} value={current as number | undefined}
                decimal={type === "number"} min={type === "number" ? 0 : 1} tip={tip}
                placeholder={componentPlaceholder(id, key, typeof fallback === "number" ? String(fallback) : "默认")}
                max={type === "integer" ? 2147483647 : undefined} change={component(id, key)} />
        })}</div>
      {custom.length > 0 && <section className="gc-custom-options">
        <h4 title="保留配置文件里的原始组件 ID 与参数键。普通保存不会过滤；服务端仍会校验组件和值是否受支持。">
          <span>自定义组件参数</span></h4>
        <div className="gc-grid">{custom.map(({ componentId, key, current }) => {
          const name = componentId + "." + key
          if (typeof current === "string") {
            return <TextOption key={name} name={name} value={current} change={component(componentId, key, true)} />
          }
          if (typeof current === "number") {
            return <Numeric key={name} name={name} label={name} value={current} decimal
              tip={name + " · 自定义数值参数；留空会移除这个键。"} change={component(componentId, key)} />
          }
          if (typeof current === "boolean") {
            return <Toggle key={name} name={name} label={name} value={current}
              tip={name + " · 自定义布尔参数。"} change={component(componentId, key)} />
          }
          return <JsonOption key={name + ":" + resetToken} name={name} value={current}
            change={component(componentId, key)} invalidChanged={invalidChanged} />
        })}</div></section>}
      </div>
    </details>
  </fieldset>
}

type Notice = { text: string; tone: "info" | "success" | "warn" | "error" }
type UiProblem = { text: string; detail?: string }

/** 把全局配置草稿绑定到开始编辑时的版本，保存冲突时保留草稿。 */
function Settings({ form }: { form: ConfigForm }) {
  const source = useConfigForm(form)
  const [draft, setDraft] = useState<{ value: Overrides; revision?: number }>()
  const [message, setMessage] = useState<Notice>()
  const [saving, setSaving] = useState(false)
  const [invalidJson, setInvalidJson] = useState<ReadonlySet<string>>(() => new Set())
  const [resetToken, setResetToken] = useState(0)
  const pending = useRef(false)
  const defaults = createDefaultOverrides()
  const baseline = withDefaultOverrides(source.value?.overrides)
  const value = draft?.value ?? baseline
  const dirty = Boolean(draft) && !sameValue(withDefaultOverrides(draft!.value), baseline)
  const hasInvalidJson = invalidJson.size > 0
  const baselineIsDefault = sameValue(baseline, defaults)
  const readonlyTip = "当前配置为只读，无法修改。"
  const busyTip = "正在保存，请稍候。"
  const globalHelp = "全局配置是所有工作区的默认值。实体 UUID 在会话的 GymCraft 面板选择，不写入全局配置；保存不会修改项目文件或重置游戏。"

  /** 记录自定义 JSON 字段的校验状态，任一字段无效时阻止整表保存。 */
  const invalidChanged = useCallback((name: string, invalid: boolean) => {
    setInvalidJson(current => {
      if (current.has(name) === invalid) return current
      const next = new Set(current)
      if (invalid) next.add(name)
      else next.delete(name)
      return next
    })
  }, [])

  /** 编辑当前分区，保留用户首次输入时的版本号。 */
  function edit(next: Overrides) {
    setDraft({ value: next, revision: draft?.revision ?? source.revision })
    setMessage(undefined)
  }

  /** 丢弃当前草稿，并重新挂载自定义 JSON 编辑器以清除其本地错误状态。 */
  function discard() {
    setDraft(undefined)
    setMessage(undefined)
    setInvalidJson(new Set())
    setResetToken(token => token + 1)
  }

  /** 恢复内置默认值；已为默认值时只清除草稿并说明无需保存。 */
  function restore() {
    setInvalidJson(new Set())
    setResetToken(token => token + 1)
    if (baselineIsDefault) {
      setDraft(undefined)
      setMessage({ text: "当前已是内置默认值，无需保存。", tone: "info" })
      return
    }
    setDraft({ value: createDefaultOverrides(), revision: source.revision })
    setMessage({ text: "已填入默认值，点击保存后生效。", tone: "info" })
  }

  /** 将全页设置一次性提交给当前 profile，作为工作区配置的回退值。 */
  async function save(event: FormEvent) {
    event.preventDefault()
    if (hasInvalidJson) {
      setMessage({ text: "有无效的 JSON，请修正后再保存。", tone: "error" })
      return
    }
    if (!draft || draft.revision === undefined || !source.writable || pending.current) return
    try {
      const next = withDefaultOverrides(draft.value)
      if (sameValue(next, baseline)) {
        setDraft(undefined)
        setMessage({ text: "当前内容与已保存配置一致，无需保存。", tone: "info" })
        return
      }
      validateOverrides(next)
      pending.current = true
      setSaving(true)
      const ok = await form.mutate([{ op: "set", path: ["overrides"], value: next }], draft.revision)
      if (!ok) {
        setMessage({ text: "未保存。请检查配置，或撤销修改后重新读取最新版本。", tone: "error" })
        return
      }
      setDraft(undefined)
      setMessage({ text: "已保存，下次启动游戏时生效。", tone: "success" })
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : "无法保存，请重试。", tone: "error" })
    } finally {
      pending.current = false
      setSaving(false)
    }
  }

  if (source.status !== "ready") {
    return <div className="gymcraft-config"><div className="gc-state">
      <span className={"gc-state-mark" + (source.status === "loading" ? " gc-pulse" : "")} aria-hidden="true" />
      <span>{source.status === "loading" ? "正在读取 GymCraft 配置…" : "当前连接无法读取 GymCraft 配置。"}</span>
    </div></div>
  }
  const disabled = !source.writable || source.revision === undefined || saving
  const statusText = hasInvalidJson ? "有无效的 JSON，请修正后再保存。"
    : message?.text ?? (!source.writable ? "当前配置为只读" : dirty ? "有未保存的修改" : "")
  const statusTone = hasInvalidJson ? "error" : message?.tone ?? (!source.writable ? "info" : "warn")
  const restoreTip = saving ? busyTip : disabled ? readonlyTip
    : baselineIsDefault ? "当前已是内置默认值；点击可清除当前草稿。" : "填入内置全局默认值；点击保存后生效。"
  const undoTip = saving ? busyTip : draft || hasInvalidJson ? "放弃尚未保存的修改。" : "没有可撤销的修改。"
  const saveTip = saving ? busyTip : hasInvalidJson ? "请先修正无效的 JSON 字段。"
    : !draft ? "没有需要保存的修改。" : !dirty ? "当前内容与已保存的配置一致，无需保存。"
      : disabled ? readonlyTip : "保存全局默认值；下次启动游戏时生效。"
  const saveDisabled = !dirty || disabled || hasInvalidJson
  const undoDisabled = (!draft && !hasInvalidJson) || saving
  return <form className="gymcraft-config" onSubmit={save}>
    <header className="gc-config-header">
      <span className="gc-config-mark"><PanelIcon size={21} /></span>
      <div className="gc-config-heading">
        <div className="gc-config-title" title={globalHelp}><strong>全局配置</strong></div>
        <p>所有工作区共享的默认值；保存后下次启动生效。</p>
      </div>
    </header>
    <OverrideFields value={value} disabled={disabled} change={edit} resetToken={resetToken}
      invalidChanged={invalidChanged} />
    <footer>
      <Tip tip={restoreTip} disabled={disabled}><button type="button" className="gc-btn" data-action="restore"
        disabled={disabled} onClick={restore}><ResetIcon /><span>恢复默认</span></button></Tip>
      <span role="status" className="gc-save-status" data-tone={statusText ? statusTone : undefined}
        aria-live="polite">{statusText}</span>
      <Tip tip={undoTip} disabled={undoDisabled}><button type="button" className="gc-btn" data-action="undo"
        disabled={undoDisabled} onClick={discard}><UndoIcon /><span>撤销修改</span></button></Tip>
      <Tip tip={saveTip} disabled={saveDisabled}><button type="submit" className="gc-btn gc-primary" data-action="save"
        disabled={saveDisabled}><CheckIcon /><span>{saving ? "保存中…" : "保存"}</span></button></Tip>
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
  const [message, setMessage] = useState<Notice>()
  const [saving, setSaving] = useState(false)
  const [invalidJson, setInvalidJson] = useState<ReadonlySet<string>>(() => new Set())
  const [resetToken, setResetToken] = useState(0)
  const currentDraft = draft?.revision === snapshot.revision ? draft : undefined
  const value = currentDraft?.value ?? snapshot.values
  const disabled = saving
  const dirty = Boolean(currentDraft)
  const hasInvalidJson = invalidJson.size > 0

  /** 记录自定义 JSON 字段的校验状态，任一字段无效时阻止整表保存。 */
  const invalidChanged = useCallback((name: string, invalid: boolean) => {
    setInvalidJson(current => {
      if (current.has(name) === invalid) return current
      const next = new Set(current)
      if (invalid) next.add(name)
      else next.delete(name)
      return next
    })
  }, [])

  useEffect(() => {
    dirtyChanged(dirty || hasInvalidJson)
    return () => { dirtyChanged(false) }
  }, [dirty, dirtyChanged, hasInvalidJson])

  /** 校验有效值并只保存项目显式覆盖，成功后由父组件替换文件快照。 */
  async function save(event: FormEvent) {
    event.preventDefault()
    if (hasInvalidJson) {
      setMessage({ text: t("invalidJsonStatus"), tone: "error" })
      return
    }
    if (!currentDraft || saving) return
    try {
      validateOverrides(currentDraft.value)
      setSaving(true)
      const request: SaveWorkspaceRequest = { revision: snapshot.revision, values: currentDraft.explicit }
      const next = await call<WorkspaceSnapshot>(remote, "gymcraft/saveWorkspace", { sessionId, request })
      setDraft(undefined)
      setMessage({ text: t("saved"), tone: "success" })
      saved(next)
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : String(error), tone: "error" })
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
    setMessage(undefined)
  }

  /** 丢弃当前草稿并重新挂载 JSON 编辑器，使无效文本与校验状态一并清除。 */
  function discard() {
    setDraft(undefined)
    setMessage(undefined)
    setInvalidJson(new Set())
    setResetToken(token => token + 1)
  }

  /** 载入当前全局配置作为草稿；没有实际差异时直接结束编辑并反馈。 */
  function followGlobal() {
    setInvalidJson(new Set())
    setResetToken(token => token + 1)
    const value = withDefaultOverrides(defaults)
    if (sameValue(value, snapshot.values) && !Object.keys(snapshot.explicit).length) {
      setDraft(undefined)
      setMessage({ text: t("alreadyGlobal"), tone: "info" })
      return
    }
    setDraft({ revision: snapshot.revision, value, explicit: {} })
    setMessage({ text: t("defaultsApplied"), tone: "info" })
  }

  const statusText = hasInvalidJson ? t("invalidJsonStatus") : message?.text ?? (dirty ? t("unsaved") : "")
  const statusTone = hasInvalidJson ? "error" : message?.tone ?? "warn"
  const undoDisabled = (!currentDraft && !hasInvalidJson) || saving
  const saveDisabled = !currentDraft || disabled || hasInvalidJson
  return <section className="gc-workspace">
    <div className="gc-section-heading">
      <div className="gc-title-tip" title={t("workspaceHelp")}><h2>{t("workspaceConfig")}</h2></div>
    </div>
    <p className="gc-section-desc">{t("workspaceHint")}</p>
    <details className="gc-files" title={t("filesTip")}>
      <summary><FolderIcon /><span>{t("files")}</span></summary>
      <div className="gc-files-list">
        <code title={snapshot.environmentPath}>{snapshot.environmentPath}</code>
        <code title={snapshot.llmPath}>{snapshot.llmPath}</code>
      </div>
    </details>
    <form className="gymcraft-config" onSubmit={save}>
      <OverrideFields value={value} disabled={disabled} change={change} inherited={defaults}
        resetToken={resetToken} invalidChanged={invalidChanged} />
      <footer>
        <Tip tip={disabled ? t("savingTip") : t("followGlobalTip")} disabled={disabled}>
          <button type="button" className="gc-btn" data-action="defaults" disabled={disabled}
            onClick={followGlobal}><ResetIcon /><span>{t("defaults")}</span></button>
        </Tip>
        <span role="status" className="gc-save-status" data-tone={statusText ? statusTone : undefined}
          aria-live="polite">{statusText}</span>
        <Tip tip={saving ? t("savingTip") : currentDraft || hasInvalidJson ? t("undoTip") : t("undoDisabled")}
          disabled={undoDisabled}>
          <button type="button" className="gc-btn" data-action="undo" disabled={undoDisabled}
            onClick={discard}><UndoIcon /><span>{t("undo")}</span></button>
        </Tip>
        <Tip tip={saving ? t("savingTip") : hasInvalidJson ? t("invalidJsonSaveTip")
          : currentDraft ? t("saveTip") : t("saveDisabled")} disabled={saveDisabled}>
          <button type="submit" className="gc-btn gc-primary" data-action="save" disabled={saveDisabled}>
            <CheckIcon /><span>{saving ? t("saving") : t("save")}</span></button>
        </Tip>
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
  const [approvalBusy, setApprovalBusy] = useState("")
  const [error, setError] = useState<UiProblem>()
  const [statusError, setStatusError] = useState("")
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
    setError(undefined)
    setStatusError("")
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
      else {
        setStatus(undefined)
        setStatusError(nextStatus.reason instanceof Error ? nextStatus.reason.message : String(nextStatus.reason))
      }
      if (nextWorkspace.status === "fulfilled") {
        setWorkspace(nextWorkspace.value)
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
    setStatusError("")
    setError(undefined)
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

  /** 只刷新游戏状态；同时用于运行轮询和模型审批发现，丢弃已被完整刷新取代的结果。 */
  const refreshStatus = useCallback(async () => {
    if (!sessionId || !tab.visible) return
    const ticket = generation.current
    try {
      const next = await call<GameStatus>(remote, "gymcraft/status", { sessionId })
      if (ticket !== generation.current) return
      setStatus(next)
      setStatusError("")
    } catch { /* 保留最后可用状态。 */ }
  }, [remote, sessionId, tab.visible])

  // 面板可见时常驻轻量轮询：Host 状态查询不发 RPC，停机和终局状态同样可能收到模型审批。
  useEffect(() => {
    if (!tab.visible) return
    void refreshStatus()
    const timer = setInterval(() => { void refreshStatus() }, 3000)
    return () => clearInterval(timer)
  }, [refreshStatus, tab.visible])

  /** 使用当前选择和任务启动环境，并立即显示 Host 返回状态。 */
  async function start() {
    if (!sessionId || !entityUuid || busy || !detectionCurrent || !selectedEnvironment || selectedEnvironment.connected) return
    setBusy("start")
    setError(undefined)
    const controller = new AbortController()
    startAbort.current = controller
    try {
      rememberEntity(storageKey, entityUuid)
      setStatus(await call<GameStatus>(remote, "gymcraft/start",
        { sessionId, request: { entityUuid, task: task.trim(), address: environments?.address ?? "" } }, controller.signal))
    } catch (reason) {
      const raw = reason instanceof Error ? reason.message : String(reason)
      setError(connectionProblem(raw) ? { text: t("serviceUnreachable"), detail: raw } : { text: raw })
      await refreshStatus()
    } finally { setBusy("") }
  }

  /** 停止当前会话的环境，并刷新占用状态。 */
  async function stop() {
    if (!sessionId || busy) return
    setBusy("stop")
    setError(undefined)
    try {
      setStatus(await call<GameStatus>(remote, "gymcraft/stop", { sessionId }))
      if (sessionId) await refresh(sessionId)
    } catch (reason) {
      const raw = reason instanceof Error ? reason.message : String(reason)
      setError(connectionProblem(raw) ? { text: t("serviceUnreachable"), detail: raw } : { text: raw })
    }
    finally { setBusy("") }
  }

  /** 仅通过当前面板的明确按钮完成一次性模型启停授权。 */
  async function approve(allowed: boolean) {
    const approval = status?.approval
    if (!sessionId || !approval || approvalBusy) return
    setApprovalBusy(approval.requestId)
    setError(undefined)
    try {
      setStatus(await call<GameStatus>(remote, "gymcraft/approve", {
        sessionId, request: { requestId: approval.requestId, allowed },
      }))
    } catch (reason) {
      setError({ text: reason instanceof Error ? reason.message : String(reason) })
      await refreshStatus()
    } finally { setApprovalBusy("") }
  }

  const selectedEnvironment = environments?.items.find(item => item.entityUuid === entityUuid)
  const running = status?.phase === "running" || status?.phase === "starting"
  const engaged = running || status?.phase === "ended"
  const detectionCurrent = Boolean(environments && workspace && !discoveryLoading && !discoveryError &&
    environments.address === workspace.values.address)
  const defaults = withDefaultOverrides(globalSource.value?.overrides)
  const startAvailable = Boolean(sessionId && entityUuid && status?.agentReady && !engaged && !busy &&
    !workspaceDirty && detectionCurrent && selectedEnvironment && !selectedEnvironment.connected)
  const stopAvailable = Boolean(status?.canStop && !busy)
  const refreshDisabled = !sessionId || Boolean(busy) || workspaceDirty
  let startReason = ""
  if (busy) startReason = busy === "start" ? t("starting") : busy === "stop" ? t("stopping") : t("refreshing")
  else if (!sessionId) startReason = t("openSession")
  else if (statusError) startReason = t("statusErrorHint")
  else if (status?.phase === "unavailable") startReason = t("sessionUnavailable")
  else if (status?.phase === "ended") startReason = t("endedTip")
  else if (!status) startReason = t("statusLoading")
  else if (!status.agentReady) startReason = t("openSession")
  else if (running) startReason = t("runningTip")
  else if (workspaceDirty) startReason = t("dirtyStartTip")
  else if (discoveryError) startReason = t("detectError")
  else if (discoveryLoading || !environments) startReason = t("detectLoading")
  else if (!workspace) startReason = workspaceError ? t("workspaceUnavailable") : t("loading")
  else if (!detectionCurrent) startReason = t("addressChangedTip")
  else if (!environments.items.length) startReason = t("noEntityTip")
  else if (selectedEnvironment?.connected) startReason = t("occupiedTip")
  else if (!entityUuid || !selectedEnvironment) startReason = t("selectEntityTip")
  const refreshTip = busy === "refresh" ? t("refreshing") : workspaceDirty ? t("refreshBlockedTip")
    : busy ? t("busyTip") : !sessionId ? t("openSession") : t("refreshTip")
  const emptyEnvironments = Boolean(!discoveryLoading && !discoveryError && environments && !environments.items.length)
  const inlineEnvironmentStatus = discoveryLoading || Boolean(discoveryError) || emptyEnvironments
  const actionHint = busy || running || inlineEnvironmentStatus ? "" : startAvailable ? t("startNote") : startReason
  const waitingForData = (!status && !statusError) || (!workspace && !workspaceError)
  const discoverySummary = connectionProblem(discoveryError) ? t("serviceUnreachable") : t("detectFailed")
  const statusSummary = connectionProblem(statusError) ? t("serviceUnreachable") : statusError
  const statusClass = status?.phase ?? (statusError ? "unavailable" : "stopped")
  const statusText = status?.text ?? (statusError ? t("statusUnknown") : t("statusLoading"))
  const defaultTask = (workspace?.values.task ?? "").replace(/\s+/g, " ").trim()
  const taskPlaceholder = defaultTask ? t("taskDefaultHint") + defaultTask : t("taskHint")
  return <section className="gymcraft-panel" aria-label={t("title")}>
    <div className="gc-panel-body">
      {statusError && <ProblemNotice text={statusSummary} detail={statusError} label={t("errorDetails")} />}
      {error && <ProblemNotice text={error.text} detail={error.detail} label={t("errorDetails")} />}
      {status?.approval && <section className="gc-status-card gc-approval" role="alert">
        <h2>{status.approval.operation === "start" ? t("approvalStart") : t("approvalStop")}</h2>
        <p>{t("approvalHint")}</p>
        <pre className="gc-approval-reason">{status.approval.reason}</pre>
        <div className="gc-actions">
          <button type="button" className="gc-btn gc-primary" data-action="approval-allow"
            disabled={Boolean(approvalBusy)} onClick={() => void approve(true)}>{t("allowOnce")}</button>
          <button type="button" className="gc-btn" data-action="approval-reject"
            disabled={Boolean(approvalBusy)} onClick={() => void approve(false)}>{t("rejectOnce")}</button>
        </div>
      </section>}
      <section className="gc-status-card">
        <div className="gc-section-title"><h2>{t("status")}</h2>
          <div className="gc-status-tools">
            <span className={"gc-phase gc-" + statusClass}>{statusText}</span>
            <Tip tip={refreshTip} disabled={refreshDisabled}>
              <button type="button" className="gc-btn gc-btn-ghost gc-btn-compact" data-action="refresh"
                aria-busy={busy === "refresh"} disabled={refreshDisabled} onClick={() => void refresh(sessionId, true)}>
                <span className={busy === "refresh" ? "gc-spin" : undefined}><RefreshIcon /></span>
                <span>{busy === "refresh" ? t("refreshing") : t("refresh")}</span>
              </button>
            </Tip>
          </div>
        </div>
        <div className="gc-stats">
          <div className="gc-stat"><span>{t("steps")}</span><strong>{status?.steps ?? "—"}</strong></div>
          {status?.entityUuid && <div className="gc-stat gc-stat-entity"><span>{t("currentEntity")}</span>
            <code title={status.entityUuid}>{status.entityUuid}</code></div>}
        </div>
        <div className="gc-run-form">
          <label title={t("taskTip")}><span className="gc-field-label">{t("currentTask")}</span>
            <textarea name="run_task" rows={2} value={task} disabled={engaged || Boolean(busy)} title={t("taskTip")}
              placeholder={taskPlaceholder} onChange={event => setTask(event.target.value)} /></label>
          <label title={t("entityTip")}><span className="gc-field-label">{t("entity")}</span>
            <select name="environment_entity" value={entityUuid} title={t("entityTip")}
              disabled={engaged || Boolean(busy) || !environments} onChange={event => {
                setEntityUuid(event.target.value)
                rememberEntity(storageKey, event.target.value)
              }}>
              <option value="">{t("entityPlaceholder")}</option>
              {environments?.items.map(item => <option key={item.entityUuid} value={item.entityUuid} disabled={item.connected}>
                {item.envType} · {item.entityUuid}{item.connected ? " · " + t("occupied") : ""}</option>)}
            </select></label>
        </div>
        {discoveryError && <div className="gc-inline-problem">
          <p className="gc-inline-status gc-inline-error">{discoverySummary}</p>
          <details className="gc-problem-details"><summary>{t("errorDetails")}</summary><code>{discoveryError}</code></details>
        </div>}
        {discoveryLoading && !discoveryError && <p className="gc-inline-status"><span className="gc-spinner" aria-hidden="true" />
          {t("detectLoading")}</p>}
        {emptyEnvironments && <p className="gc-inline-status gc-inline-warn">{t("noEntity")}</p>}
        <div className="gc-actions">
          <Tip tip={startAvailable ? t("startTip") : startReason || t("startTip")} disabled={!startAvailable}>
            <button type="button" className="gc-btn gc-primary" data-action="start" disabled={!startAvailable}
              onClick={() => void start()}><PlayIcon /><span>{busy === "start" ? t("starting") : t("start")}</span></button>
          </Tip>
          <Tip tip={stopAvailable ? t("stopTip") : busy === "stop" ? t("stopping") : busy ? t("busyTip")
            : engaged ? t("stopPendingTip") : t("stopDisabledTip")}
            disabled={!stopAvailable}>
            <button type="button" className="gc-btn" data-action="stop" disabled={!stopAvailable}
              onClick={() => void stop()}><StopIcon /><span>{busy === "stop" ? t("stopping") : t("stop")}</span></button>
          </Tip>
        </div>
        {actionHint && <p className="gc-action-hint" data-kind={startAvailable ? "note" : waitingForData ? "pending" : "blocked"}>
          {actionHint}</p>}
      </section>
      {workspace
        ? <WorkspaceEditor snapshot={workspace} defaults={defaults} remote={remote}
            sessionId={sessionId} t={t} dirtyChanged={setWorkspaceDirty} saved={next => {
              setWorkspace(next)
              setError(undefined)
              setEntityUuid("")
              setEnvironments(undefined)
              void refresh(sessionId)
            }} />
        : workspaceError
          ? <section className="gc-workspace"><div className="gc-section-heading">
              <div className="gc-title-tip" title={t("workspaceHelp")}><h2>{t("workspaceConfig")}</h2></div></div>
              <ProblemNotice text={connectionProblem(workspaceError) ? t("serviceUnreachable") : workspaceError}
                detail={workspaceError} label={t("errorDetails")} /></section>
          : <div className="gc-state"><span className="gc-state-mark gc-pulse" aria-hidden="true" />
              <span>{t("loading")}</span></div>}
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
