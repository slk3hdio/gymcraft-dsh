import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import React from "react"
import { act, create } from "react-test-renderer"
import { Config } from "../dist/index.js"

let pageImports = 0

/** 通过 DSH 浏览器包的公开注册入口载入表单，复用当前 React 实例。 */
async function settingsPage(form) {
  let registration, Page
  globalThis.window = { __ModuleLoader__: {
    /** 捕获脚本声明的浏览器模块。 */
    load(module) { registration = module },
  } }
  try {
    // 每个用例重新执行浏览器包，避免模块缓存复用上一个用例的表单注册。
    await import("../dist/client.js?case=" + (++pageImports))
  } finally {
    delete globalThis.window
  }
  assert.equal(registration.id, "gymcraft-dsh")
  const client = registration.factory(createRequire(import.meta.url))
  const context = {
    configForms: {
      /** 配置命名空间由插件行 id 确定。 */
      get(id) { assert.equal(id, "gymcraft"); return form },
    },
    slots: {
      /** 模拟宿主声明配置页、侧边栏和主面板插槽。 */
      inject(_name, install) { install() },
      /** 只渲染本测试关注的插件配置页，其余注册保持原样。 */
      register({ name, key }, component) {
        if (name !== "plugins.bundle.config") return
        assert.equal(key, registration.id)
        Page = component
      },
    },
    remote: {
      /** Remote 只负责挂载描述，本测试不执行环境操作。 */
      async $mount() { return async () => {} },
    },
    sidebarRightTabs: {
      /** 模拟右侧 Tab 类型注册，本测试不渲染该页面。 */
      register() { return () => {} },
    },
    locale: {
      /** 模拟字典注册。 */
      register() { return () => {} },
      /** 测试直接使用中文键值。 */
      bind() { return key => key },
    },
    /** 捕获宿主资源清理回调。 */
    effect() {},
  }
  context.inject = (_names, callback) => callback(context)
  await client.apply(context)
  assert.ok(Page)
  return Page
}

/** 测试显式默认值、动态表单交互、版本保护和恢复默认。 */
async function editSettings() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const writes = []
  const defaults = Config({}).overrides.get()
  assert.equal(defaults.address, "localhost:50051")
  assert.equal("entity_uuid" in defaults, false)
  assert.equal(defaults.max_actions_per_step, 9)
  assert.equal("max_steps" in defaults, false)
  assert.equal(defaults.max_invalid_retries, 3)
  assert.equal(defaults.components.nearby_blocks.max_blocks, 128)
  assert.equal(Object.keys(defaults.components).length, 15)
  assert.equal(Object.values(defaults.components).reduce((count, item) => count + Object.keys(item).length, 0), 21)
  assert.equal(defaults.components.pick_up_item.pickup_reach, 1.5)
  assert.equal(defaults.components.use_item.entity_reach_distance, 3)
  assert.equal(defaults.components.look_at.description_max_lines, 8)
  assert.equal(defaults.components.nearby_entities.max_entities, 512)
  assert.equal(defaults.components.nearby_items.max_items, 512)
  assert.equal(defaults.components.world.structure_chunk_radius, 4)
  assert.equal(defaults.components.chat.max_messages, 16)
  assert.equal("swing_interval_ticks" in defaults.components.break_block, false)
  assert.equal("scan_bounds" in defaults.components.nearby_blocks, false)
  assert.equal("scan_bounds" in defaults.components.interesting_blocks, false)
  assert.equal("max_length" in defaults.components.nearby_entities, false)
  /** 模拟宿主配置表单的类实例；方法访问 this，直接解构传递会丢失接收者。 */
  class HostForm {
    snapshot = { status: "ready", value: { overrides: defaults }, revision: 4, writable: true }
    listeners = new Set()
    /** 提供稳定的当前版本。 */
    getSnapshot() { return this.snapshot }
    /** 注册快照监听并返回取消订阅函数。 */
    subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
    /** 模拟 Host 校验并提交设置。 */
    async mutate(ops, revision) {
      assert.equal(revision, this.snapshot.revision)
      assert.deepEqual(ops[0].path, ["overrides"])
      // DSH 的 ConfigForm.mutate 会先复制字段，再将它交给 Host 校验。
      const value = Config({ overrides: structuredClone(ops[0].value) }).overrides.get()
      writes.push(value)
      this.snapshot = { ...this.snapshot, revision: revision + 1, value: { overrides: value } }
      return true
    }
  }
  const Page = await settingsPage(new HostForm())
  let root
  await act(/** 渲染真实配置表单。 */ () => { root = create(React.createElement(Page)) })
  /** 按稳定的操作标记查询按钮，避免依赖按钮顺序。 */
  const button = action => root.root.findByProps({ "data-action": action })
  assert.equal(root.root.findByProps({ name: "address" }).props.value, "localhost:50051")
  assert.equal(root.root.findByProps({ name: "task" }).props.value, "Beat the game.")
  assert.equal(root.root.find(
    /** 读取原生复选框，而非同名 React 包装组件。 */
    node => typeof node.type === "string" && node.props.name === "disable_vanilla_ai").props.checked, false)
  assert.equal(root.root.find(
    node => typeof node.type === "string" && node.props.name === "max_steps").props.value, "")
  assert.equal(root.root.findByProps({ name: "move_to.speed" }).props.value, 1)
  assert.equal(root.root.findByProps({ name: "last_actions" }).props.checked, true)
  assert.doesNotMatch(JSON.stringify(root.toJSON()), /沿用项目配置|custom_feedback|entity_uuid|由服务端决定/)
  assert.equal(root.root.findByType("strong").children.join(""), "全局配置")
  assert.equal(button("save").props.disabled, true)
  assert.match(button("save").parent.props.title, /没有需要保存的修改/)
  assert.match(button("restore").parent.props.title, /当前已是内置默认值/)
  assert.match(root.root.find(
    /** 读取原生数值输入上的悬浮说明。 */
    node => typeof node.type === "string" && node.props.name === "move_to.speed").props.title, /move_to\.speed/)
  assert.equal(root.root.findAll(node => typeof node.type === "string" && node.type === "button"
    && String(node.props.className).includes("gc-help")).length, 0)
  assert.match(root.root.findByProps({ className: "gc-config-title" }).props.title, /全局配置是所有工作区的默认值/)
  /** 编辑普通输入、复选框和数字字段。 */
  async function edit(name, value) {
    await act(/** 发送控件变更。 */ () => {
      const control = root.root.find(/** 只查询原生控件。 */ node => typeof node.type === "string" && node.props.name === name)
      control.props.onChange({ target: { value: String(value), checked: value, valueAsNumber: Number(value) } })
    })
  }
  /** 提交全部草稿，检查版本和实际持久化的值。 */
  async function save() {
    await act(/** 模拟表单提交。 */ () => root.root.findByType("form").props.onSubmit({
      /** 在测试中无需阻止浏览器默认动作。 */
      preventDefault() {},
    }))
  }
  // 配置已是内置默认值时，恢复默认不应制造可保存的假草稿。
  await act(/** 在默认配置上点击恢复默认。 */ () => button("restore").props.onClick())
  assert.match(root.root.findByProps({ role: "status" }).children.join(""), /已是内置默认值/)
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "info")
  assert.equal(button("save").props.disabled, true)
  assert.equal(button("undo").props.disabled, true)
  await edit("task", "discarded")
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "有未保存的修改")
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "warn")
  // 手动改回原值后差异消失，保存保持禁用，不再误报未保存。
  await edit("task", "Beat the game.")
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "")
  assert.equal(button("save").props.disabled, true)
  assert.equal(button("undo").props.disabled, false)
  await edit("task", "discarded")
  await act(/** 撤销尚未保存的修改。 */ () => button("undo").props.onClick())
  assert.equal(root.root.findByProps({ name: "task" }).props.value, "Beat the game.")
  await edit("seed", 0)
  await edit("disable_vanilla_ai", false)
  await edit("max_invalid_retries", 0)
  await edit("nearby_blocks.max_blocks", 12)
  await edit("gymcraft:chat", false)
  await edit("default_timeout_seconds", 12)
  await edit("max_timeout_seconds", 6)
  await save()
  assert.equal(writes.length, 0)
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "error")
  await edit("max_timeout_seconds", 18)
  await edit("nearby_items.radius", 1.5)
  await save()
  assert.equal(writes.length, 0)
  await edit("nearby_items.radius", "")
  await save()
  assert.deepEqual(writes[0], {
    ...defaults, seed: 0, disable_vanilla_ai: false, max_invalid_retries: 0,
    components: { ...defaults.components, nearby_blocks: { ...defaults.components.nearby_blocks, max_blocks: 12 } },
    feedback_fields: ["last_actions", "gymcraft:health_log"],
    default_timeout_seconds: 12, max_timeout_seconds: 18,
  })
  // 反馈字段可直接取消全部勾选，空数组会明确保存。
  await edit("last_actions", false)
  await edit("gymcraft:health_log", false)
  await save()
  assert.equal(writes.length, 2, root.root.findByProps({ role: "status" }).children.join(""))
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "success")
  assert.deepEqual(writes[1].feedback_fields, [])
  await act(/** 恢复默认仅修改草稿。 */ () => button("restore").props.onClick())
  assert.equal(writes.length, 2)
  assert.equal(root.root.find(
    /** 原生数值输入将未设置的随机种子显示为空字符串。 */
    node => typeof node.type === "string" && node.props.name === "seed").props.value, "")
  assert.equal(root.root.findByProps({ name: "max_invalid_retries" }).props.value, 3)
  assert.equal(root.root.findByProps({ name: "gymcraft:chat" }).props.checked, true)
  assert.match(root.root.findByProps({ role: "status" }).children.join(""), /默认值/)
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "info")
  await save()
  assert.deepEqual(writes[2], defaults)
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "success")
  await act(/** 卸载测试页面。 */ () => root.unmount())
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
}
test("DSH 插件配置页显式保存默认值，并支持编辑、校验和恢复默认", editSettings)

/** 全局页也必须拦截无效 JSON，不能在其他有效修改存在时静默保存旧值。 */
async function invalidSettingsJson() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const defaults = Config({}).overrides.get()
  const initial = {
    ...defaults,
    components: { ...defaults.components, "vendor:custom": { config: { mode: "a" } } },
  }
  const writes = []
  class HostForm {
    snapshot = { status: "ready", value: { overrides: initial }, revision: 7, writable: true }
    /** 返回当前配置版本。 */
    getSnapshot() { return this.snapshot }
    /** 本用例不订阅外部配置变化。 */
    subscribe() { return () => {} }
    /** 模拟 Host 校验和写入，成功时递增版本。 */
    async mutate(ops, revision) {
      assert.equal(revision, this.snapshot.revision)
      const value = Config({ overrides: structuredClone(ops[0].value) }).overrides.get()
      writes.push(value)
      this.snapshot = { ...this.snapshot, revision: revision + 1, value: { overrides: value } }
      return true
    }
  }
  const Page = await settingsPage(new HostForm())
  let root
  await act(/** 渲染包含自定义 JSON 参数的配置页。 */ () => { root = create(React.createElement(Page)) })
  /** 按稳定操作标记查询按钮。 */
  const button = action => root.root.findByProps({ "data-action": action })
  /** 只查询原生 textarea，避免命中同名 React 包装组件。 */
  const jsonControl = () => root.root.find(
    node => typeof node.type === "string" && node.props.name === "vendor:custom.config")
  /** 输入新的 JSON 文本并等待校验和状态栏更新。 */
  async function typeJson(text) {
    await act(/** 提交 JSON 变更。 */ () => { jsonControl().props.onChange({ target: { value: text } }) })
  }

  await typeJson('{"mode":')
  const errorId = jsonControl().props["aria-describedby"]
  assert.equal(jsonControl().props["aria-invalid"], true)
  assert.ok(errorId)
  assert.match(root.root.findByProps({ id: errorId }).children.join(""), /JSON 语法错误/)
  assert.equal(button("save").props.disabled, true)
  assert.equal(button("undo").props.disabled, false)
  assert.match(button("save").parent.props.title, /修正无效的 JSON 字段/)
  assert.equal(button("save").parent.props.tabIndex, 0)
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "有无效的 JSON，请修正后再保存。")
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "error")
  await act(/** 即使绕过按钮直接提交，也必须被校验拦截。 */ () => root.root.findByType("form").props.onSubmit({
    preventDefault() {},
  }))
  assert.equal(writes.length, 0)
  assert.equal(jsonControl().props.value, '{"mode":')

  await typeJson('{"mode":"b"}')
  assert.equal(jsonControl().props["aria-invalid"], undefined)
  assert.equal(root.root.findAllByProps({ id: errorId }).length, 0)
  assert.equal(button("save").props.disabled, false)
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "有未保存的修改")
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "warn")
  await act(/** 保存修正后的 JSON。 */ () => root.root.findByType("form").props.onSubmit({ preventDefault() {} }))
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].components["vendor:custom"].config, { mode: "b" })
  assert.equal(root.root.findByProps({ role: "status" }).props["data-tone"], "success")

  // 撤销会清除尚未进入草稿的无效文本，并重新显示最后保存的有效值。
  await typeJson('{"mode":')
  assert.equal(button("save").props.disabled, true)
  await act(/** 清除无效 JSON 草稿。 */ () => button("undo").props.onClick())
  assert.deepEqual(JSON.parse(jsonControl().props.value), { mode: "b" })
  assert.equal(jsonControl().props["aria-invalid"], undefined)
  assert.equal(button("save").props.disabled, true)
  assert.equal(root.root.findByProps({ role: "status" }).children.join(""), "")
  await act(/** 卸载测试页面。 */ () => root.unmount())
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
}
test("全局配置阻止保存无效 JSON 并支持撤销恢复有效值", invalidSettingsJson)
