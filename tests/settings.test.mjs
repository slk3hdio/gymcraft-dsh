import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import React from "react"
import { act, create } from "react-test-renderer"
import { Config } from "../dist/index.js"

/** 通过 DSH 浏览器包的公开注册入口载入表单，复用当前 React 实例。 */
async function settingsPage(form) {
  let registration, Page
  globalThis.window = { __ModuleLoader__: {
    /** 捕获脚本声明的浏览器模块。 */
    load(module) { registration = module },
  } }
  try {
    await import("../dist/client.js")
  } finally {
    delete globalThis.window
  }
  assert.equal(registration.id, "gymcraft-dsh")
  const client = registration.factory(createRequire(import.meta.url))
  client.apply({
    configForms: {
      /** 配置命名空间由插件行 id 确定。 */
      get(id) { assert.equal(id, "gymcraft"); return form },
    },
    slots: {
      /** 模拟插件管理页面声明插槽。 */
      inject(name, install) { assert.equal(name, "plugins.bundle.config"); install() },
      /** 校验组合包名与安装包一致。 */
      register({ name, key }, component) {
        assert.equal(name, "plugins.bundle.config")
        assert.equal(key, registration.id)
        Page = component
      },
    },
  })
  return Page
}

/** 测试动态表单交互、版本保护和显式清空覆盖，避免仅验证宿主解析层。 */
async function editSettings() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const writes = []
  /** 模拟宿主配置表单的类实例；方法访问 this，直接解构传递会丢失接收者。 */
  class HostForm {
    snapshot = { status: "ready", value: { overrides: {} }, revision: 4, writable: true }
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
  await edit("entity_uuid", "discarded")
  await act(/** 撤销尚未保存的修改。 */ () => root.root.findAllByType("button")[1].props.onClick())
  assert.equal(root.root.findByProps({ name: "entity_uuid" }).props.value, "")
  await edit("entity_uuid", "abc")
  await edit("seed", 0)
  await edit("disable_vanilla_ai", "false")
  await edit("max_invalid_retries", 0)
  await edit("nearby_blocks.max_blocks", 12)
  await edit("custom_feedback", true)
  await edit("gymcraft:chat", false)
  await edit("default_timeout_seconds", 12)
  await edit("max_timeout_seconds", 6)
  await save()
  assert.equal(writes.length, 0)
  await edit("max_timeout_seconds", 18)
  await edit("nearby_items.radius", 1.5)
  await save()
  assert.equal(writes.length, 0)
  await edit("nearby_items.radius", "")
  await save()
  assert.deepEqual(writes[0], {
    entity_uuid: "abc", seed: 0, disable_vanilla_ai: false, max_invalid_retries: 0,
    components: { nearby_blocks: { max_blocks: 12 } }, feedback_fields: ["last_actions", "gymcraft:health_log"],
    default_timeout_seconds: 12, max_timeout_seconds: 18,
  })
  // 取消所有反馈与恢复文件配置是两种不同的设置。
  await edit("last_actions", false)
  await edit("gymcraft:health_log", false)
  await save()
  assert.equal(writes.length, 2, root.root.findByProps({ role: "status" }).children.join(""))
  assert.deepEqual(writes[1].feedback_fields, [])
  await act(/** 恢复继承仅修改草稿。 */ () => root.root.findAllByType("button")[0].props.onClick())
  assert.equal(writes.length, 2)
  await save()
  assert.deepEqual(writes[2], { components: {} })
  await act(/** 卸载测试页面。 */ () => root.unmount())
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
}
test("DSH 插件配置页支持编辑、校验、保存和恢复项目配置", editSettings)
