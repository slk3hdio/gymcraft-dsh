import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ActionParser, ActionParseError, loadLLMConfig, ObservationRenderer } from "../dist/llm.js"
import { ProtoMcAction } from "../node_modules/gymcraft/dist/generated/gymcraft/gym/action/action.js"
import { ProtoMcObservation } from "../node_modules/gymcraft/dist/generated/gymcraft/gym/observation/observation.js"
import reference from "./python-observation.json" with { type: "json" }
import samples from "./python-actions.json" with { type: "json" }

/** 按协议序列化并与 Python SDK 的固定基准逐字节比较。 */
function actionParity() {
  const parser = new ActionParser()
  const kinds = new Set()
  for (const s of samples) {
    const { actions, timeoutSeconds } = parser.parse(s.input)
    assert.equal(timeoutSeconds, s.timeout)
    assert.equal(actions.length, s.actions.length)
    for (const [i, action] of actions.entries()) {
      kinds.add(action.kind.$case)
      assert.equal(Buffer.from(ProtoMcAction.encode(action).finish()).toString("base64"), s.actions[i], s.input)
    }
  }
  assert.equal(kinds.size, 21)
  assert.equal(parser.reference().split("\n").length, 21)
  assert.equal(parser.parse("前言\n\x60\x60\x60gymcraft-action\r\n/jump\r\n\x60\x60\x60").actions.length, 1)
}
test("21 类动作及分支、重复和合并与 Python 的 protobuf 结果一致", actionParity)

/** 验证解析错误不会被悄悄转换为有效动作。 */
function invalidCommands() {
  const parser = new ActionParser()
  for (const cmd of [
    "", "/timeout 1", "/timeout 61\n/jump", "/timeout 1\n/timeout 2\n/jump", "/step_move 0 1 0 TRUE",
    "/noop x", "/look_at self", "/set_attack_target uuid not-uuid", "/wait_player_message 'a b'",
    "/open_menu slot 0", "/use_item entity 2147483648", "/drop_item 1 0", "/break_block 1.5 2 3",
    "/move_to NaN 0 0", "/swim_to 2 2049 3", "/close_menu 18446744073709551616",
    "/send_chat §x", "/send_chat " + "😀".repeat(129), "/update_interesting_blocks add stone remove minecraft:stone",
    "/update_interesting_blocks add remove x", "/update_interesting_blocks add a add b",
    "/move_menu_item 1 2 3 1\n/move_menu_item 2 4 5 1", "/jump\nmissing slash", "/look_at 'unclosed",
  ]) {
    assert.throws(
      /** 对每条错误输入单独解析。 */
      () => parser.parse(cmd), ActionParseError, cmd)
  }
}
test("DSL 拒绝越界、冲突和错误语法", invalidCommands)

/** 只读取连接下发的空间，验证嵌套 oneof 和可选分支。 */
function spaceCheck() {
  const limit = { name: "x", spec: { kind: { $case: "range", range: { low: 0, high: 10 } } } }
  const block = { $case: "message", message: { space: { fields: [limit], requiredOneofs: [] } } }
  const parser = new ActionParser({ components: [
    { componentId: "gymcraft:look_at", space: { fields: [{ name: "block", spec: { kind: block } }], requiredOneofs: ["target"] } },
    { componentId: "gymcraft:jump" },
  ] })
  assert.match(parser.reference(), /^\/look_at/)
  assert.doesNotMatch(parser.reference(), /noop/)
  assert.equal(parser.parse("/look_at slot 12\n/look_at block 10 2 3").actions.length, 2)
  assert.throws(
    /** 未启用的动作不可用。 */
    () => parser.parse("/noop"), /unavailable/)
  assert.throws(
    /** 嵌套坐标超出环境边界。 */
    () => parser.parse("/jump\n/look_at block 11 0 0"), /Line 2.*block.x/)
}
test("空间快照过滤命令并检查嵌套边界", spaceCheck)

/** 复用同一份二进制观测，逐字符比较三种输出。 */
function renderParity() {
  const observation = ProtoMcObservation.decode(Buffer.from(reference.proto, "base64"))
  const renderer = new ObservationRenderer()
  assert.equal(renderer.renderFull(observation), reference.full)
  assert.equal(renderer.renderFeedback(observation), reference.feedback)
  assert.equal(renderer.renderState(observation), reference.state)
  const custom = new ObservationRenderer({ feedbackFields: ["gymcraft:menu"] })
  assert.match(custom.renderFeedback(observation), /menu_slots/)
  assert.doesNotMatch(custom.renderState(observation), /menu_slots/)
  assert.match(custom.renderState(observation), /New message received/)
  const empty = ProtoMcObservation.create({ header: { gameTick: 3n }, nearbyBlocks: {}, menu: {}, chat: {}, healthLog: {} })
  assert.equal(renderer.renderState(empty), "game_tick=3")
  assert.equal(renderer.renderFeedback(empty), "")
  assert.throws(
    /** 未知反馈位不能静默遗漏。 */
    () => new ObservationRenderer({ feedbackFields: ["unknown"] }), /未知/)
}
test("Nunjucks 全帧、反馈和状态与 Python 输出一致，空列表不渲染", renderParity)

/** 项目 llm.toml 的显式字段优先，缺失字段继续使用 profile 设置。 */
function configPriority(t) {
  const directory = mkdtempSync(join(tmpdir(), "gymcraft-llm-config-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, "llm.toml")
  const profile = {
    task: "PROFILE_TASK", default_timeout_seconds: 2, max_timeout_seconds: 6, max_invalid_retries: 1,
    float_precision: 0, feedback_fields: [],
  }
  writeFileSync(path, 'task="PROJECT_TASK"\ndefault_timeout_seconds=8\nmax_timeout_seconds=12\n' +
    'max_invalid_retries=5\n[render]\nfloat_precision=4\nfeedback_fields=["gymcraft:menu"]\n')
  assert.deepEqual(loadLLMConfig(path, profile), {
    task: "PROJECT_TASK", defaultTimeout: 8, maxTimeout: 12, retries: 5,
    render: { floatPrecision: 4, feedbackFields: ["gymcraft:menu"] },
  })
  writeFileSync(path, '[render]\nfloat_precision=3\n')
  assert.deepEqual(loadLLMConfig(path, profile), {
    task: "PROFILE_TASK", defaultTimeout: 2, maxTimeout: 6, retries: 1,
    render: { floatPrecision: 3, feedbackFields: [] },
  })
}
test("项目 LLM 配置优先于 profile，未设置字段使用 profile", configPriority)
