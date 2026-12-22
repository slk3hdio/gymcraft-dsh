import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import React from "react"
import { act, create } from "react-test-renderer"
import { Config } from "../dist/index.js"

/** 载入真实浏览器包并捕获 GymCraft 右侧会话 Tab，Remote 由内存实现替代。 */
async function panelPage(remote, form) {
  let registration, Page
  const slotNames = []
  globalThis.window = { __ModuleLoader__: {
    /** 捕获脚本声明的浏览器模块。 */
    load(module) { registration = module },
  } }
  try {
    await import("../dist/client.js")
  } finally {
    delete globalThis.window
  }
  const client = registration.factory(createRequire(import.meta.url))
  let remoteAllowed = false
  const guardedRemote = new Proxy(remote, {
    /** 模拟 Cordis 对未声明 Remote 命名空间的访问拒绝。 */
    get(target, property, receiver) {
      if (property === "gymcraft" && !remoteAllowed) throw Error('cannot get property "remote.gymcraft" without inject')
      return Reflect.get(target, property, receiver)
    },
  })
  const context = {
    configForms: { get() { return form } },
    remote: guardedRemote,
    locale: {
      /** 模拟客户端字典资源。 */
      register() { return () => {} },
      /** 测试通过控件名和类名查询，无需翻译文本。 */
      bind() { return key => key },
    },
    slots: {
      /** 立即安装所有插槽注册。 */
      inject(_name, install) { install() },
      /** 捕获主面板，忽略配置页和图标。 */
      register({ name, key }, component) {
        slotNames.push(name)
        if (name === "sidebar.right.pane.tab" && key === "gymcraft-dsh") Page = component
      },
    },
    sidebarRightTabs: {
      /** 校验右侧 Tab 类型和 guide 入口。 */
      register(definition) {
        assert.equal(definition.id, "gymcraft-dsh")
        assert.equal(definition.kind, "gymcraft")
        assert.equal(definition.keepMounted, true)
        assert.equal(definition.guide.length, 1)
        return () => {}
      },
    },
    /** 模拟 Cordis 资源所有权。 */
    effect(install) { install() },
  }
  context.inject = (names, callback) => {
    assert.deepEqual(names, ["remote.gymcraft"])
    remoteAllowed = true
    callback(context)
  }
  await client.apply(context)
  assert.ok(Page)
  assert.equal(slotNames.includes("main"), false)
  assert.equal(slotNames.includes("sidebar.panellist"), false)
  return Page
}

/** 验证自动环境发现、启动、停止与工作区配置保存共用 Remote 操作。 */
async function environmentPanel() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  let visible = true
  let nextTimer = 0
  const timers = new Map()
  const nativeSetInterval = globalThis.setInterval
  const nativeClearInterval = globalThis.clearInterval
  globalThis.setInterval = (callback, _delay, ..._args) => {
    const id = ++nextTimer
    timers.set(id, callback)
    return id
  }
  globalThis.clearInterval = id => { timers.delete(id) }
  const storage = new Map([["gymcraft:entity:D:/work", "entity-b"]])
  globalThis.localStorage = {
    getItem(key) { return storage.get(key) ?? null },
    setItem(key, value) { storage.set(key, String(value)) },
    removeItem(key) { storage.delete(key) },
  }
  const defaults = Config({}).overrides.get()
  const configSnapshot = { status: "ready", value: { overrides: defaults }, revision: 1, writable: true }
  const form = {
    /** 返回稳定快照供 useSyncExternalStore 使用。 */
    getSnapshot() { return configSnapshot },
    /** 本测试不改变全局配置。 */
    subscribe() { return () => {} },
  }
  const workspace = {
    directory: "D:/work", environmentPath: "D:/work/.gymcraft/environment.toml",
    llmPath: "D:/work/.gymcraft/llm.toml", environmentExists: true, llmExists: true,
    revision: "rev1",
    explicit: { components: { "vendor:custom": {
      label: "old", threshold: 2, flag: false, nested: { x: 1 }, tags: ["a"],
    } } },
    values: { ...defaults, components: { ...defaults.components, "vendor:custom": {
      label: "old", threshold: 2, flag: false, nested: { x: 1 }, tags: ["a"],
    } } },
  }
  let currentWorkspace = workspace
  const environments = {
    address: "localhost:50051",
    items: [
      { entityUuid: "entity-a", envType: "gymcraft:test", connected: false },
      { entityUuid: "entity-b", envType: "gymcraft:test", connected: true },
    ],
  }
  let currentStatus = { available: true, agentReady: true, phase: "stopped", canStop: false, text: "未连接", steps: 0 }
  const calls = { start: [], stop: 0, save: [], approve: [] }
  let discoveryFailure = ""
  let statusFailure = ""
  const remote = {
    /** 模拟 Client Remote 挂载生命周期。 */
    async $mount() { return async () => {} },
    gymcraft: {
      /** 返回当前状态。 */
      async status(sessionId) {
        assert.equal(sessionId, "session-1")
        if (statusFailure) throw Error(statusFailure)
        return { ok: true, value: currentStatus }
      },
      /** 返回自动检测到的两个环境。 */
      async environments(sessionId) {
        assert.equal(sessionId, "session-1")
        if (discoveryFailure) throw Error(discoveryFailure)
        return { ok: true, value: environments }
      },
      /** 返回工作区文件快照。 */
      async workspace(sessionId) {
        assert.equal(sessionId, "session-1")
        return { ok: true, value: currentWorkspace }
      },
      /** 记录启动请求并切换为运行状态。 */
      async start(sessionId, request) {
        assert.equal(sessionId, "session-1")
        calls.start.push(request)
        currentStatus = { ...currentStatus, phase: "running", canStop: true, text: "已连接", entityUuid: request.entityUuid }
        return { ok: true, value: currentStatus }
      },
      /** 记录停止操作。 */
      async stop(sessionId) {
        assert.equal(sessionId, "session-1")
        calls.stop++
        currentStatus = { ...currentStatus, phase: "stopped", canStop: false, text: "未连接" }
        return { ok: true, value: currentStatus }
      },
      /** 记录面板审批决定并模拟 Host 在恢复执行前返回的即时状态。 */
      async approve(sessionId, request) {
        assert.equal(sessionId, "session-1")
        calls.approve.push(request)
        currentStatus = { available: true, agentReady: true, phase: "stopped", canStop: false, text: "未连接", steps: 0 }
        return { ok: true, value: currentStatus }
      },
      /** 记录保存请求并返回新的文件版本。 */
      async saveWorkspace(sessionId, request) {
        assert.equal(sessionId, "session-1")
        calls.save.push(request)
        environments.address = request.values.address ?? defaults.address
        currentWorkspace = { ...workspace, revision: "rev2", explicit: request.values,
          values: { ...defaults, ...request.values,
            components: { ...defaults.components, ...request.values.components } } }
        return { ok: true, value: currentWorkspace }
      },
    },
  }
  const Page = await panelPage(remote, form)
  let root
  await act(async () => {
    root = create(React.createElement(Page, { sessionId: "session-1", useTabInfo: () => ({ tab: { visible: true } }) }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  /** 按稳定的操作标记查询按钮，界面图标和布局变化不影响交互断言。 */
  const button = action => root.root.findByProps({ "data-action": action })
  /** 通过原生控件名查找输入，模拟浏览器传入的变更事件。 */
  const control = name => root.root.find(node => typeof node.type === "string" && node.props.name === name)
  /** 提交一次控件变更，等待 React 完成重渲染。 */
  async function editControl(name, event) {
    await act(async () => control(name).props.onChange(event))
  }
  /** 手动触发当前面板的轻量状态轮询，等待异步状态更新完成。 */
  async function pollStatus() {
    await act(async () => {
      for (const callback of timers.values()) callback()
      await new Promise(resolve => setTimeout(resolve, 0))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }

  // 即使本地状态是 stopped，可见面板也会常驻轻量轮询以发现模型启动审批。
  assert.equal(timers.size, 1)
  currentStatus = { ...currentStatus, phase: "starting", text: "正在启动环境",
    approval: { requestId: "approval-1", operation: "start", reason: "GymCraft 启动授权\n服务 localhost:50051" } }
  await pollStatus()
  assert.match(root.root.findByProps({ className: "gc-approval-reason" }).children.join(""), /GymCraft 启动授权/)
  assert.equal(button("start").props.disabled, true)
  // Host 在启动前或启动中无法停止，界面不能提供一个无效果的停止操作。
  assert.equal(button("stop").props.disabled, true)
  assert.equal(button("stop").parent.props.title, "stopPendingTip")
  await act(async () => {
    button("approval-allow").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.deepEqual(calls.approve, [{ requestId: "approval-1", allowed: true }])
  assert.equal(root.root.findAll(node => node.props && node.props["data-action"] === "approval-allow").length, 0)
  currentStatus = { available: true, agentReady: true, phase: "stopped", canStop: false, text: "未连接", steps: 0 }
  await pollStatus()
  assert.equal(button("start").props.disabled, false)

  const entity = root.root.findByProps({ name: "environment_entity" })
  assert.equal(entity.props.value, "entity-a")
  const occupied = root.root.findAllByType("option").find(node => node.props.value === "entity-b")
  assert.equal(occupied.props.disabled, true)
  assert.equal(root.root.findAllByType("input").some(node => node.props.name === "entity_uuid"), false)
  assert.equal(root.root.findByProps({ className: "gc-action-hint" }).children.join(""), "startNote")
  assert.match(control("address").props.title, /服务地址/)
  assert.equal(root.root.findAllByProps({ title: "refreshTip" }).length, 1)
  assert.equal(root.root.findAll(node => typeof node.type === "string" && node.type === "button"
    && String(node.props.className).includes("gc-help")).length, 0)
  assert.equal(root.root.findByProps({ className: "gc-title-tip" }).props.title, "workspaceHelp")
  // 单次任务必须是真正的可选覆盖，不能预填旧默认值并在保存后仍发给 Host。
  assert.equal(control("run_task").props.value, "")
  assert.equal(control("run_task").props.placeholder, "taskDefaultHintBeat the game.")

  // 检测失败时只显示一条可操作摘要，底层错误可展开复制，不再重复显示按钮下提示。
  discoveryFailure = "14 UNAVAILABLE: No connection established. Error: connect ECONNREFUSED 127.0.0.1:50051"
  await act(async () => {
    button("refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const discoveryNotice = root.root.findByProps({ className: "gc-inline-status gc-inline-error" })
  assert.equal(discoveryNotice.children.join(""), "serviceUnreachable")
  const discoveryDetails = discoveryNotice.parent.findByType("details")
  assert.equal(discoveryDetails.props.open, undefined)
  assert.match(discoveryDetails.findByType("code").children.join(""), /ECONNREFUSED/)
  assert.equal(root.root.findAllByProps({ className: "gc-action-hint" }).length, 0)
  assert.equal(button("start").props.disabled, true)
  assert.equal(button("start").parent.props.title, "detectError")
  assert.equal(button("start").parent.props.tabIndex, 0)
  discoveryFailure = ""
  await act(async () => {
    button("refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  // 空列表只保留一条警告，不再要求用户选择一个并不存在的实体。
  const detectedItems = environments.items
  environments.items = []
  await act(async () => {
    button("refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(root.root.findByProps({ className: "gc-inline-status gc-inline-warn" }).children.join(""), "noEntity")
  assert.equal(root.root.findAllByProps({ className: "gc-action-hint" }).length, 0)
  assert.equal(button("start").props.disabled, true)
  assert.equal(button("start").parent.props.title, "noEntityTip")
  environments.items = detectedItems
  await act(async () => {
    button("refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  // 状态请求失败时不能继续沿用旧的“可启动”状态，技术细节保持折叠。
  statusFailure = "14 UNAVAILABLE: No connection established. Error: connect ECONNREFUSED 127.0.0.1:50051"
  await act(async () => {
    button("refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const statusBanner = root.root.findByProps({ role: "alert" })
  assert.equal(statusBanner.findByType("p").children.join(""), "serviceUnreachable")
  assert.match(statusBanner.findByType("code").children.join(""), /ECONNREFUSED/)
  assert.equal(root.root.findByProps({ className: "gc-phase gc-unavailable" }).children.join(""), "statusUnknown")
  assert.equal(control("address").props.value, "localhost:50051")
  assert.equal(button("start").props.disabled, true)
  assert.equal(button("stop").props.disabled, true)
  assert.equal(button("start").parent.props.title, "statusErrorHint")
  assert.equal(root.root.findByProps({ className: "gc-action-hint" }).children.join(""), "statusErrorHint")
  statusFailure = ""
  await act(async () => {
    button("refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(root.root.findByProps({ className: "gc-phase gc-stopped" }).children.join(""), "未连接")
  assert.equal(button("start").props.disabled, false)

  // 清空数值字段时直接显示它将继承的全局值，同时解释刷新和启动为何暂不可用。
  await editControl("default_timeout_seconds", { target: { value: "", valueAsNumber: NaN } })
  assert.equal(control("default_timeout_seconds").props.placeholder, "跟随全局 · 10")
  assert.equal(button("refresh").props.disabled, true)
  assert.equal(button("start").props.disabled, true)
  assert.equal(root.root.findByProps({ className: "gc-action-hint" }).children.join(""), "dirtyStartTip")
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "unsaved")
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "warn")
  await act(async () => button("undo").props.onClick())
  assert.equal(control("default_timeout_seconds").props.value, 10)
  assert.equal(root.root.findByProps({ className: "gc-action-hint" }).children.join(""), "startNote")

  await act(async () => {
    button("start").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.deepEqual(calls.start, [{ entityUuid: "entity-a", task: "", address: "localhost:50051" }])
  assert.match(JSON.stringify(root.toJSON()), /已连接/)
  assert.equal(timers.size, 1)

  // 模拟宿主保留 Tab 正文：隐藏停止轮询，恢复后重新启动且草稿不丢失。
  await act(async () => {
    root.root.findByProps({ name: "address" }).props.onChange({ target: { value: "draft.example:50051" } })
  })
  await act(async () => {
    visible = false
    root.update(React.createElement(Page, { sessionId: "session-1", useTabInfo: () => ({ tab: { visible } }) }))
  })
  assert.equal(timers.size, 0)
  assert.equal(root.root.findByProps({ name: "address" }).props.value, "draft.example:50051")
  await act(async () => {
    visible = true
    root.update(React.createElement(Page, { sessionId: "session-1", useTabInfo: () => ({ tab: { visible } }) }))
  })
  assert.equal(timers.size, 1)
  assert.equal(root.root.findByProps({ name: "address" }).props.value, "draft.example:50051")
  await act(async () => {
    button("undo").props.onClick()
  })

  // 自然结束后仍允许停止，停止后可以再次启动。
  await act(async () => {
    currentStatus = { ...currentStatus, phase: "ended", canStop: true, text: "回合已结束" }
    button("refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(button("start").props.disabled, true)
  assert.equal(button("stop").props.disabled, false)
  assert.equal(root.root.findByProps({ className: "gc-action-hint" }).children.join(""), "endedTip")

  await act(async () => {
    button("stop").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.stop, 1)
  await act(async () => {
    button("start").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.start.length, 2)
  await act(async () => {
    button("stop").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.stop, 2)

  /** 逐个提交控件变更，模拟真实用户每次输入后的 React 渲染。 */
  async function editCustom(name, event) {
    await editControl(name, event)
  }
  await editCustom("vendor:custom.label", { target: { value: "new-label" } })
  await editCustom("vendor:custom.threshold", { target: { value: "5", valueAsNumber: 5 } })
  await editCustom("vendor:custom.flag", { target: { checked: true } })
  // 无效 JSON 在离焦后仍保持可见，并通过 aria 关联与状态栏明确阻止整表保存。
  await editCustom("vendor:custom.nested", { target: { value: '{"x":' } })
  const invalidJson = control("vendor:custom.nested")
  const errorId = invalidJson.props["aria-describedby"]
  assert.equal(invalidJson.props["aria-invalid"], true)
  assert.ok(errorId)
  assert.match(root.root.findByProps({ id: errorId }).children.join(""), /JSON 语法错误/)
  assert.equal(button("save").props.disabled, true)
  assert.equal(button("undo").props.disabled, false)
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "invalidJsonStatus")
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "error")
  assert.equal(control("vendor:custom.nested").props.onBlur, undefined)
  assert.equal(control("vendor:custom.nested").props.value, '{"x":')
  assert.match(root.root.findByProps({ id: errorId }).children.join(""), /JSON 语法错误/)
  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault() {} })
  })
  assert.equal(calls.save.length, 0)
  await editCustom("vendor:custom.nested", { target: { value: '{"x":2}' } })
  assert.equal(control("vendor:custom.nested").props["aria-invalid"], undefined)
  assert.equal(root.root.findAllByProps({ id: errorId }).length, 0)
  assert.equal(button("save").props.disabled, false)
  await editCustom("vendor:custom.tags", { target: { value: '["a","b"]' } })
  await act(async () => {
    root.root.findByProps({ name: "address" }).props.onChange({ target: { value: "127.0.0.1:50052" } })
  })
  assert.equal(root.root.findAllByProps({ "data-action": "refresh" }).length, 1)
  assert.equal(button("refresh").props.disabled, true)
  assert.equal(button("refresh").parent.props.title, "refreshBlockedTip")
  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault() {} })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.save.length, 1)
  assert.equal(calls.save[0].revision, "rev1")
  assert.equal(calls.save[0].values.address, "127.0.0.1:50052")
  assert.equal("entity_uuid" in calls.save[0].values, false)
  assert.deepEqual(Object.keys(calls.save[0].values), ["components", "address"])
  assert.deepEqual(calls.save[0].values.components["vendor:custom"], {
    label: "new-label", threshold: 5, flag: true, nested: { x: 2 }, tags: ["a", "b"],
  })
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "saved")
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "success")
  assert.equal(root.root.findByProps({ name: "environment_entity" }).props.value, "entity-a")
  // 撤销可以清除尚未写入草稿的无效 JSON，并恢复已保存的格式化文本。
  await editCustom("vendor:custom.tags", { target: { value: '["a",' } })
  assert.equal(button("save").props.disabled, true)
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "error")
  await act(async () => button("undo").props.onClick())
  assert.deepEqual(JSON.parse(control("vendor:custom.tags").props.value), ["a", "b"])
  assert.equal(control("vendor:custom.tags").props["aria-invalid"], undefined)
  assert.equal(button("save").props.disabled, true)
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "")
  await act(async () => {
    button("defaults").props.onClick()
  })
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "defaultsApplied")
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "info")
  assert.equal(button("refresh").props.disabled, true)
  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault() {} })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.save.length, 2)
  assert.deepEqual(calls.save[1].values, {})
  assert.equal(calls.save[1].revision, "rev2")
  await act(async () => root.unmount())
  assert.equal(timers.size, 0)
  globalThis.setInterval = nativeSetInterval
  globalThis.clearInterval = nativeClearInterval
  delete globalThis.localStorage
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
}

test("GymCraft 侧边栏自动选择环境并执行启停和工作区保存", environmentPanel)
