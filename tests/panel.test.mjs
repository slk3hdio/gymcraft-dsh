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
  const timers = new Set()
  const nativeSetInterval = globalThis.setInterval
  const nativeClearInterval = globalThis.clearInterval
  globalThis.setInterval = (_callback, _delay, ..._args) => {
    const id = ++nextTimer
    timers.add(id)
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
  let currentStatus = { available: true, agentReady: true, phase: "stopped", text: "未连接", steps: 0 }
  const calls = { start: [], stop: 0, save: [] }
  const remote = {
    /** 模拟 Client Remote 挂载生命周期。 */
    async $mount() { return async () => {} },
    gymcraft: {
      /** 返回当前状态。 */
      async status(sessionId) {
        assert.equal(sessionId, "session-1")
        return { ok: true, value: currentStatus }
      },
      /** 返回自动检测到的两个环境。 */
      async environments(sessionId) {
        assert.equal(sessionId, "session-1")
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
        currentStatus = { ...currentStatus, phase: "running", text: "已连接", entityUuid: request.entityUuid }
        return { ok: true, value: currentStatus }
      },
      /** 记录停止操作。 */
      async stop(sessionId) {
        assert.equal(sessionId, "session-1")
        calls.stop++
        currentStatus = { ...currentStatus, phase: "stopped", text: "未连接" }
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

  const entity = root.root.findByProps({ name: "environment_entity" })
  assert.equal(entity.props.value, "entity-a")
  const occupied = root.root.findAllByType("option").find(node => node.props.value === "entity-b")
  assert.equal(occupied.props.disabled, true)
  assert.equal(root.root.findAllByType("input").some(node => node.props.name === "entity_uuid"), false)

  await act(async () => {
    root.root.findByProps({ className: "gc-primary" }).props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.deepEqual(calls.start, [{ entityUuid: "entity-a", task: "Beat the game.", address: "localhost:50051" }])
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
    root.root.findAllByType("button").find(node => node.children.join("") === "undo").props.onClick()
  })

  // 自然结束后仍允许停止，停止后可以再次启动。
  await act(async () => {
    currentStatus = { ...currentStatus, phase: "ended", text: "回合已结束" }
    root.root.findAllByType("button").find(node => node.children.join("") === "refresh").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(root.root.findByProps({ className: "gc-primary" }).props.disabled, true)
  const endedStop = root.root.findAllByType("button").find(node => node.children.join("") === "stop")
  assert.equal(endedStop.props.disabled, false)

  await act(async () => {
    const buttons = root.root.findAllByType("button")
    buttons.find(node => node.children.join("") === "stop").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.stop, 1)
  await act(async () => {
    root.root.findByProps({ className: "gc-primary" }).props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.start.length, 2)
  await act(async () => {
    root.root.findAllByType("button").find(node => node.children.join("") === "stop").props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(calls.stop, 2)

  const editControl = (name, event) => root.root.find(
    node => typeof node.type === "string" && node.props.name === name).props.onChange(event)
  /** 逐个提交控件变更，模拟真实用户每次输入后的 React 渲染。 */
  async function editCustom(name, event) {
    await act(async () => editControl(name, event))
  }
  await editCustom("vendor:custom.label", { target: { value: "new-label" } })
  await editCustom("vendor:custom.threshold", { target: { value: "5", valueAsNumber: 5 } })
  await editCustom("vendor:custom.flag", { target: { checked: true } })
  await editCustom("vendor:custom.nested", { target: { value: '{"x":2}' } })
  await editCustom("vendor:custom.tags", { target: { value: '["a","b"]' } })
  await act(async () => {
    root.root.findByProps({ name: "address" }).props.onChange({ target: { value: "127.0.0.1:50052" } })
  })
  assert.equal(root.root.findAllByType("button").filter(node => node.children.join("") === "refresh")
    .every(node => node.props.disabled), true)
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
  assert.equal(root.root.findByProps({ name: "environment_entity" }).props.value, "entity-a")
  await act(async () => {
    root.root.findAllByType("button").find(node => node.children.join("") === "defaults").props.onClick()
  })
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
