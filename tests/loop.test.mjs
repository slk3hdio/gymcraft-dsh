import test from "node:test"
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server, ServerCredentials } from "@grpc/grpc-js"
import { Context } from "@deepseek-ai/cordis"
import Loader from "@deepseek-ai/cordis-plugin-loader"
import TypertGatewayService from "@deepseek-ai/dsh-api-gateway"
import TypertRegistry from "@deepseek-ai/dsh-typert-registry"
import ApprovalService from "@deepseek-ai/dsh-user-approval"
import SettingsForms from "@deepseek-ai/dsh-settings"
import { defineTool } from "@deepseek-ai/dsh-tools"
import { createUserMessage, LlmAdapter } from "@deepseek-ai/dsh-llm"
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { ConnectResponse, ResetResponse, StepResponse, GymEnvServiceService } from "../node_modules/gymcraft/dist/generated/gymcraft/gym/rpc/env_service.js"
import * as plugin from "../dist/index.js"

/** 本地模拟游戏服务，记录全部操作并返回递增的唯一状态。 */
async function serverFixture(t, until) {
  const server = new Server()
  const log = { connects: [], lists: 0, resets: [], steps: [], closes: 0 }
  server.addService(GymEnvServiceService, {
    /** 返回一个空闲环境和一个占用环境，供侧边栏自动发现。 */
    listEnvironments(_call, done) {
      log.lists++
      done(null, { environments: [
        { entityUuid: "test", envType: "gymcraft:test", connected: false },
        { entityUuid: "occupied", envType: "gymcraft:test", connected: true },
      ] })
    },
    /** 握手只开放跳跃。 */
    connect({ request }, done) {
      log.connects.push(request)
      done(null, ConnectResponse.create({
        protocolVersion: 2, sessionId: "game", entityUuid: request.entityUuid,
        actionSpace: { components: [{ componentId: "gymcraft:jump" }] },
      }))
    },
    /** 初始帧用位置标志验证状态替换。 */
    reset({ request }, done) {
      log.resets.push(request)
      done(null, ResetResponse.create({ observation: { header: {}, self: { name: "STATE_0!" } } }))
    },
    /** 每次推进生成唯一的反馈和状态，附带禁止进入模型的调试字段。 */
    step({ request }, done) {
      const n = log.steps.push(request)
      done(null, StepResponse.create({
        observation: { header: { gameTick: BigInt(n), lastActionStatus: "COMPLETED", lastActionDescription: "FEEDBACK_" + n + "!" },
          self: { name: "STATE_" + n + "!", x: -1.1, y: 75, z: 2.9, health: 18, maxHealth: 20 } },
        reward: 1234567, info: { internal: "SECRET_INFO" }, terminated: n === until,
      }))
    },
    /** 记录释放次数。 */
    closeSession(_call, done) { log.closes++; done(null, { closed: true }) },
  })
  const port = await new Promise(
    /** 随机选择本机端口。 */
    (resolve, reject) => server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(),
      /** 将绑定结果转为 Promise。 */
      (err, value) => err ? reject(err) : resolve(value)))
  const cwd = mkdtempSync(join(tmpdir(), "gymcraft-dsh-"))
  // 根目录放入可用的旧配置，验证插件不会误连旧环境。
  writeFileSync(join(cwd, "environment.toml"), '[environment]\naddress="127.0.0.1:' + port + '"\n[reset]\nseed=0\n')
  writeFileSync(join(cwd, "llm.toml"), 'task="TEST_TASK"\ndefault_timeout_seconds=8\n')
  t.after(
    /** 仅清理本测试创建的随机临时目录和 RPC 服务。 */
    () => { server.forceShutdown(); rmSync(cwd, { recursive: true, force: true }) })
  return { cwd, log, address: "127.0.0.1:" + port }
}

/** 使用 DSH 实际请求协议，按预设次序返回工具调用和最终文本。 */
class ScriptedModel extends LlmAdapter {
  requests = []
  script = []

  /** 捕获模型实际读取的完整输入并输出一轮响应。 */
  async *stream(request) {
    this.requests.push(JSON.parse(JSON.stringify({ messages: request.messages, tools: request.tools })))
    const entry = this.script.shift()
    const commands = Array.isArray(entry) ? entry : [entry]
    for (const [index, cmd] of commands.entries()) {
      const block = cmd
        ? { type: "tool-call", id: "call_" + this.requests.length + "_" + index,
          ...(typeof cmd === "object" ? cmd : {
            name: cmd === "other" ? "other" : "gymcraft_execute_action",
            arguments: JSON.stringify(cmd === "other" ? {} : { actions: cmd }),
          }) }
        : { type: "text", text: "finished" }
      yield { type: "block-start", index, blockType: block.type }
      yield { type: "block-end", index, block }
    }
    yield { type: "finish", reason: { kind: entry ? "tool-calls" : "stop" } }
  }
}

/** 验证插件与原生驱动、外部工具、gRPC 和会话历史共同工作。 */
async function realLoop(t) {
  const { cwd, log } = await serverFixture(t, 100)
  const ctx = new Context()
  t.after(
    /** 关闭整个测试上下文。 */
    () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const model = new ScriptedModel()
  ctx.llm.registerAdapter(["test"], model)
  await ctx.plugin(plugin)
  const driver = await mountAgentLoopTestHarness(ctx)
  const agent = await driver.create("test-1", { provider: "test", model: "dummy" }, { cwd })
  const untouched = await driver.create("test-2", { provider: "test", model: "dummy" }, { cwd })
  if (!ctx.get("typert")) await ctx.plugin(TypertRegistry)
  if (!ctx.get("remoteAccess")) {
    ctx.provide("remoteAccess", {
      /** 测试调用使用 owner 身份，不需要额外的访问策略。 */
      decide() { return { kind: "allow" } },
      /** owner 可以读取所有测试结果。 */
      allows() { return true },
    })
  }
  if (!ctx.get("typertGateway")) await ctx.plugin(TypertGatewayService)
  const peer = { id: "gateway-test", ctx, principal: { kind: "owner" },
    signal: new AbortController().signal, interactions: "answer", async dispose() {} }
  /** 通过与浏览器相同的 Host Gateway 入口调用 GymCraft Remote。 */
  function invoke(method, args = {}) {
    return ctx.typertGateway.invoke({ namespace: "gymcraft", method,
      args: { sessionId: agent.session.id, ...args }, peer })
  }
  assert.equal((await invoke("status")).phase, "stopped")
  assert.deepEqual((await invoke("workspace")).explicit, {})
  const errors = []
  ctx.on("agent/error",
    /** 收集驱动器异步错误。 */
    ({ error }) => errors.push(error))
  let otherCalls = 0
  ctx.tools.register(defineTool({
    name: "other", description: "An unrelated tool", parameters: {},
    output: { schema: { type: "string" },
      /** 返回独立工具的文本。 */
      render: (_, value) => [{ type: "text", text: value }] },
    /** 返回其他工具的标志文本。 */
    async execute() { otherCalls++; return "OTHER_RESULT" },
  }))
  /** 直接执行侧边栏共用的 Host 操作，并保留旧断言需要的结果形状。 */
  async function command(sub, entityUuid = "test") {
    const service = ctx.get("gymcraft")
    assert.ok(service)
    try {
      if (sub === "status") return { kind: "success", text: (await invoke("status")).text }
      if (sub === "stop") return { kind: "success", text: (await invoke("stop")).text }
      const match = /^start(?:\s+([\s\S]*))?$/.exec(sub)
      if (!match) throw Error("未知测试操作")
      const result = await invoke("start", { request: { entityUuid, task: match[1] ?? "" } })
      return { kind: "success", text: result.text }
    } catch (error) {
      return { kind: "error", text: error instanceof Error ? error.message : String(error) }
    }
  }
  assert.equal(ctx.get("commands")?.find(agent, "gymcraft"), undefined)
  // 未选择实体时启动会拒绝，但不会自动创建或读取旧配置。
  const configDir = join(cwd, ".gymcraft")
  const missing = await command("start", "")
  assert.equal(missing.kind, "error")
  assert.match(missing.text, /选择环境实体/)
  assert.equal(existsSync(configDir), false)
  mkdirSync(configDir, { recursive: true })
  copyFileSync(join(cwd, "environment.toml"), join(configDir, "environment.toml"))
  copyFileSync(join(cwd, "llm.toml"), join(configDir, "llm.toml"))
  const detected = await invoke("environments")
  assert.equal(detected.items.length, 2)
  assert.equal(detected.items.find(item => item.entityUuid === "test")?.connected, false)
  assert.equal(detected.items.find(item => item.entityUuid === "occupied")?.connected, true)
  await assert.rejects(
    /** 发现地址与工作区新地址不一致时，必须在连接和 reset 前拒绝。 */
    ctx.get("gymcraft").start(agent.session.id,
      { entityUuid: "test", task: "TEST_TASK", address: "127.0.0.1:1" }, new AbortController().signal),
    /地址已变化/)
  assert.equal(log.resets.length, 0)

  // 连续动作间插入另一个工具以及不应推进的非法 DSL。
  model.script = ["/jump", "other", "/noop", ...Array(98).fill("/jump")]
  const started = await command("start")
  assert.equal(started.kind, "success", started.text)
  await agent.whenIdle()
  if (errors.length) throw errors[0]
  assert.equal(log.steps.length, 99)
  assert.equal(otherCalls, 1)
  assert.equal(log.resets[0].seed, 0)
  assert.equal(log.resets[0].options.disable_vanilla_ai, false)
  assert.equal(log.steps[0].timeoutSeconds, 8)
  assert.equal((await command("start")).kind, "error")
  assert.equal(log.resets.length, 1)
  assert.equal(ctx.tools.get("gymcraft_execute_action", untouched), undefined)
  assert.ok(ctx.tools.get("gymcraft_execute_action", agent))
  assert.ok(ctx.tools.get("other", agent))
  // 模型主动停下后，用户继续任务无需重置。
  model.script = ["/jump"]
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "continue" }] }))
  await agent.whenIdle()
  if (errors.length) throw errors[0]
  assert.equal(log.steps.length, 100)
  assert.equal(model.requests.length, 104)
  for (const [i, req] of model.requests.entries()) {
    const body = JSON.stringify(req.messages)
    assert.equal(JSON.stringify(req.tools).includes("gymcraft_execute_action"), i < 103)
    assert.match(JSON.stringify(req.tools), /other/)
    const step = i <= 1 ? i : i === 2 ? 1 : i >= 103 ? 100 : Math.min(i - 2, 99)
    assert.deepEqual(body.match(/STATE_\d+!/g), ["STATE_" + step + "!"], "请求 " + i)
    assert.equal(body.match(/FEEDBACK_\d+!/g)?.length ?? 0, step)
    assert.doesNotMatch(body, /SECRET_INFO|1234567/)
    assert.match(body, /TEST_TASK/)
    if (i >= 2) assert.match(body, /OTHER_RESULT/)
    if (i >= 3) assert.match(body, /action-error/)
  }
  assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /STATE_\d+!/)
  assert.equal(ctx.tools.get("gymcraft_execute_action", agent), undefined)
  assert.match((await command("status")).text, /已结束/)
  // 终局后继续普通对话，不应再注入过期游戏状态。
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "hello" }] }))
  await agent.whenIdle()
  assert.doesNotMatch(JSON.stringify(model.requests.at(-1).messages), /STATE_\d+!/)
  assert.equal(log.steps.length, 100)
  assert.equal((await command("stop")).kind, "success")
  assert.equal(log.closes, 1)
  assert.ok(ctx.tools.get("other", agent))
  await checkTranscript(agent.session)
  await interruptedSession(ctx, agent)
  assert.equal(log.resets.length, 1)
  assert.equal(log.steps.length, 100)
}

/** 检查聊天与轨迹实际消费的追加事件，防止替换事件生成重复的用户记录或覆盖工具。 */
async function checkTranscript(session) {
  const humans = [], notices = [], results = []
  for (const event of await session.readEvents()) {
    if (event.type === "system/message" && event.surfaceOp !== "append") {
      assert.deepEqual(event.data.message.content, [])
      assert.deepEqual(event.data.message.source.sections, [])
    }
    if (event.type === "tool/result") {
      assert.equal(event.surfaceOp, "append")
      assert.doesNotMatch(JSON.stringify(event.data), /STATE_\d+!/)
      results.push(event.data.message)
    }
    if (event.type !== "user/message") continue
    assert.equal(event.surfaceOp, "append")
    if (event.data.source.kind === "user") humans.push(event.data.content[0].text)
    if (event.data.source.kind === "gymcraft") notices.push(event.data)
  }
  assert.deepEqual(humans, ["TEST_TASK", "continue", "hello"])
  assert.equal(results.length, 102)
  assert.equal(notices.length, 104)
  const fresh = notices.filter(
    /** 缓存复用只显示当前状态，不算一次新动作。 */
    message => !message.source.reused)
  assert.equal(fresh.length, 101)
  assert.match(fresh[0].source.summary, /初始观测/)
  assert.match(fresh[1].source.summary, /第 1 步 · \/jump · 完成 · 生命 18\/20 · 坐标 -2, 75, 2 · Tick 1/)
  assert.match(notices[2].source.summary, /^沿用/)
  assert.match(notices[3].source.summary, /^沿用/)
  for (const [step, message] of fresh.entries()) {
    const { source, content } = message
    assert.equal(source.form, "notice")
    assert.equal(source.gameStep, step)
    assert.equal(source.tick, String(step))
    assert.ok(source.turn >= 1 && source.step >= 1)
    assert.ok(content[0].text.startsWith("GymCraft · "))
    assert.doesNotMatch(content[0].text, /STATE_|\n/)
    assert.ok(content[1].text.includes("STATE_" + step + "!"))
    if (step > 0) {
      const result = results.find(
        /** 以调用 ID 关联反馈，不能假设中间没有别的工具。 */
        item => item.toolCallId === source.callId)
      assert.ok(result.content[0].text.includes("FEEDBACK_" + step + "!"))
    }
  }
}

/** 恢复会话时清理未撤回的通知，同时保留旧版用户消息和工具结果中的原文。 */
async function interruptedSession(ctx, agent) {
  const session = agent.session
  const events = await session.readEvents()
  const before = session.deriveMessages()
  const sample = events.find(
    /** 选出一个原始通知模拟进程中断。 */
    event => event.type === "user/message" && event.data.source.kind === "gymcraft")
  const { source, content } = sample.data
  session.append("user/message", createUserMessage({ source, content }), { surfaceOp: "append" })
  const missing = new Set(["user/message", "tool/result"])
  for (const seq of [...session.surface.nodes]) {
    const event = events[seq]
    if (!event || !missing.delete(event.type)) continue
    const message = event.type === "user/message" ? event.data : event.data.message
    const oldBlock = { type: "text", text: "\n<gymcraft-observation message=" + JSON.stringify(message.id) +
      ">\nOLD_STATE\n</gymcraft-observation>" }
    const decorated = { ...message, content: [...message.content, oldBlock] }
    session.append(event.type, event.type === "user/message" ? decorated : { ...event.data, message: decorated },
      { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
  }
  assert.equal(missing.size, 0)
  assert.match(JSON.stringify(session.deriveMessages()), /STATE_0!/)
  assert.match(JSON.stringify(session.deriveMessages()), /OLD_STATE/)
  await ctx.serial("agent/created", { agent, source: "resume" })
  assert.deepEqual(session.deriveMessages(), before)
}

test("DSH 原生循环 100 步，观测独立折叠并与工具记录对应", { timeout: 30000 }, realLoop)

/** 同一条助手回复中提出多次调用，验证中间状态在轨迹可查且不进入下一次模型请求。 */
async function parallelCalls(t) {
  const { cwd, log } = await serverFixture(t, 2)
  const dir = join(cwd, ".gymcraft")
  mkdirSync(dir)
  copyFileSync(join(cwd, "environment.toml"), join(dir, "environment.toml"))
  const ctx = new Context()
  t.after(
    /** 回收当前测试的独立驱动。 */
    () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const model = new ScriptedModel()
  model.script = [["/jump\n/jump", "/jump"]]
  ctx.llm.registerAdapter(["test"], model)
  await ctx.plugin(plugin)
  const driver = await mountAgentLoopTestHarness(ctx)
  const agent = await driver.create("multi", { provider: "test", model: "dummy" }, { cwd })
  const started = await ctx.get("gymcraft").start(agent.session.id,
    { entityUuid: "test", task: "连续跳跃" }, new AbortController().signal)
  assert.equal(started.phase, "running")
  await agent.whenIdle()
  assert.equal(log.steps.length, 2)
  assert.equal(model.requests.length, 2)
  const body = JSON.stringify(model.requests[1].messages)
  assert.deepEqual(body.match(/STATE_\d+!/g), ["STATE_2!"])
  assert.deepEqual(body.match(/FEEDBACK_\d+!/g), ["FEEDBACK_1!", "FEEDBACK_2!"])
  const notices = []
  for (const e of await agent.session.readEvents()) {
    if (e.type === "user/message" && e.data.source.kind === "gymcraft") notices.push(e.data)
  }
  assert.equal(notices.length, 3)
  assert.match(notices[1].content[0].text, /第 1 步 · \/jump → \/jump/)
  assert.match(notices[1].content[1].text, /STATE_1!/)
  assert.notEqual(notices[1].source.callId, notices[2].source.callId)
  assert.equal(notices[2].source.gameStep, 2)
  await ctx.get("gymcraft").stop(agent.session.id)
}
test("多次工具调用的轨迹逐步保留，模型只见最终状态", parallelCalls)

/** 用实际 Cordis 插件配置作为项目文件的回退，检查连接、组件合并与配置优先级。 */
async function configuredGame(t) {
  const { cwd, log, address } = await serverFixture(t, 1)
  const projectServer = await serverFixture(t, 1)
  const ctx = new Context()
  t.after(
    /** 释放已安装的测试插件。 */
    () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const model = new ScriptedModel()
  ctx.llm.registerAdapter(["test"], model)
  await ctx.plugin(Loader)
  ctx.loader.builtins.gymcraft = plugin
  const id = await ctx.loader.create({ name: "cordis:gymcraft", config: { overrides: {
    address, task: "UI_TASK", seed: 0, disable_vanilla_ai: false,
    max_actions_per_step: 0, default_timeout_seconds: 3, max_timeout_seconds: 7,
    feedback_fields: [], float_precision: 0,
    components: { nearby_blocks: { max_blocks: 8, max_visited: 64 } },
  } } })
  const driver = await mountAgentLoopTestHarness(ctx)
  const agent = await driver.create("settings", { provider: "test", model: "dummy" }, { cwd })
  /** 在同一会话中执行面板操作，显式传入自动检测后选择的实体。 */
  async function command(action, entityUuid = "from-file") {
    const service = ctx.get("gymcraft")
    const result = action === "status" ? service.status(agent.session.id)
      : action === "stop" ? await service.stop(agent.session.id)
        : await service.start(agent.session.id,
          { entityUuid, task: action.replace(/^start(?:\s+|$)/, "") }, new AbortController().signal)
    await agent.whenIdle()
    return result.text
  }
  // 只依赖界面设置也能启动，且不会在工作目录生成配置文件。
  const root = join(cwd, ".gymcraft")
  model.script = ["/jump"]
  assert.match(await command("start", "from-settings"), /from-settings/)
  assert.match(JSON.stringify(model.requests[0].messages), /UI_TASK/)
  assert.equal(existsSync(root), false)
  assert.equal(log.resets[0].seed, 0)
  assert.equal(log.resets[0].options.disable_vanilla_ai, false)
  assert.equal(log.resets[0].options.max_actions_per_step, 0)
  assert.equal(log.resets[0].options.max_steps, undefined)
  assert.equal(log.resets[0].options.components.move_to.speed, 1)
  assert.equal(log.steps[0].timeoutSeconds, 3)
  assert.match(JSON.stringify(model.requests[1].messages), /x=-1 y=75 z=3/)
  await command("stop")

  // 项目显式字段优先，缺失字段和组件参数回退到 profile。
  mkdirSync(root)
  const original = '[environment]\naddress="' + projectServer.address + '"\n[reset]\nseed=9\n' +
    '[reset.options]\nmax_steps=33\ndisable_vanilla_ai=true\n' +
    '[reset.options.components."gymcraft:nearby_blocks"]\nmax_blocks=6\n'
  writeFileSync(join(root, "environment.toml"), original)
  writeFileSync(join(root, "llm.toml"),
    'task="FILE_TASK"\ndefault_timeout_seconds=8\nmax_timeout_seconds=12\n[render]\nfloat_precision=2\n')
  const offset = model.requests.length
  model.script = ["/jump"]
  await command("start DIRECT_TASK")
  assert.match(JSON.stringify(model.requests[offset].messages), /DIRECT_TASK/)
  assert.doesNotMatch(JSON.stringify(model.requests[offset].messages), /FILE_TASK/)
  assert.equal(log.resets.length, 1)
  assert.deepEqual(projectServer.log.resets[0].options.components["gymcraft:nearby_blocks"],
    { max_blocks: 6, max_visited: 64 })
  assert.equal(projectServer.log.resets[0].options.max_steps, 33)
  assert.equal(projectServer.log.resets[0].options.max_actions_per_step, 0)
  assert.equal(projectServer.log.resets[0].options.disable_vanilla_ai, true)
  assert.equal(projectServer.log.resets[0].seed, 9)
  assert.equal(projectServer.log.steps[0].timeoutSeconds, 8)
  assert.match(JSON.stringify(model.requests[offset + 1].messages), /x=-1.1 y=75 z=2.9/)
  // 界面更新只在下一次显式启动时读取，当前连接和回合不变。
  // 使用 DSH 实际的配置投影和修改服务，仅将持久化层替换为内存中的 Loader。
  ctx.provide("profileContext", { home: cwd, name: "test" })
  ctx.provide("configEditor", {
    /** 返回当前活动插件。 */
    entries() { return [ctx.loader.store[id]] },
    /** 模拟没有额外继承层的 profile。 */
    configuration() {
      const entry = ctx.loader.store[id]
      return [{ entry, inherited: {}, override: entry.options.config }]
    },
    /** 将设置服务生成的配置交给宿主更新。 */
    async edit(entry, change) {
      await ctx.loader.update(id, { config: change(entry.options.config, {}) })
    },
  })
  await ctx.plugin(SettingsForms)
  const [before] = ctx.settings.describe()
  assert.equal("entity_uuid" in before.value.overrides, false)
  const next = { address, task: "NEXT_TASK" }
  await ctx.settings.mutate(id, [{ op: "set", path: ["overrides"], value: next }], before.revision)
  const [after] = ctx.settings.describe()
  assert.deepEqual(after.value.overrides, { ...next, components: {} })
  assert.ok(after.revision > before.revision)
  assert.match(await command("status"), /from-file/)
  assert.equal(log.resets.length, 1)
  assert.equal(projectServer.log.resets.length, 1)
  await command("stop")
  assert.match(await command("start"), /from-file/)
  assert.equal(projectServer.log.resets[1].seed, 9)
  assert.equal(projectServer.log.resets[1].options.disable_vanilla_ai, true)
  const latestTask = model.requests.at(-1).messages.filter(
    /** 历史任务会保留在上下文中，只检查本次启动提交的最新用户任务。 */
    message => message.role === "user" && message.source.kind === "user").at(-1).content[0].text
  assert.equal(latestTask, "FILE_TASK")
  assert.equal(readFileSync(join(root, "environment.toml"), "utf8"), original)
  await command("stop")
  // 文件存在但未显式设置地址时，SDK 的默认地址不能盖住 profile 地址。
  writeFileSync(join(root, "environment.toml"), original.replace(/address="[^"]+"\n/, ""))
  assert.match(await command("start"), /from-file/)
  assert.equal(log.resets.length, 2)
  assert.equal(projectServer.log.resets.length, 2)
  await command("stop")
  await ctx.settings.mutate(id, [{ op: "set", path: ["overrides"], value: {} }], after.revision)
  assert.deepEqual(ctx.settings.describe()[0].value.overrides, { components: {} })
}
test("项目 TOML 优先于插件配置，缺失字段回退到插件配置", configuredGame)

/** 验证会话目录切换后，环境发现、启动和停止都会重新读取新目录的配置。 */
test("会话工作目录变化后读取新目录的 .gymcraft 配置", { timeout: 30000 }, async t => {
  const first = await serverFixture(t, 100)
  const second = await serverFixture(t, 100)
  for (const fixture of [first, second]) {
    const configDir = join(fixture.cwd, ".gymcraft")
    mkdirSync(configDir, { recursive: true })
    copyFileSync(join(fixture.cwd, "environment.toml"), join(configDir, "environment.toml"))
    copyFileSync(join(fixture.cwd, "llm.toml"), join(configDir, "llm.toml"))
  }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  let directory = first.cwd
  ctx.provide("workingDirectory", {
    defaultDirectory: first.cwd,
    /** 返回当前会话目录，模拟 DSH 工作区切换。 */
    get: () => directory,
    /** 测试不校验真实文件系统。 */
    ensure: async () => directory,
    /** 测试不涉及远端执行宿主。 */
    host: () => undefined,
  })
  const model = new ScriptedModel()
  model.script = ["/jump"]
  ctx.llm.registerAdapter(["test"], model)
  await ctx.plugin(plugin)
  const driver = await mountAgentLoopTestHarness(ctx)
  const agent = await driver.create("switch-dir", { provider: "test", model: "dummy" }, { cwd: first.cwd })
  const service = ctx.get("gymcraft")
  directory = second.cwd
  const listed = await service.environments(agent.session.id, new AbortController().signal)
  assert.equal(listed.address, second.address)
  const started = await service.start(agent.session.id,
    { entityUuid: "test", task: "SECOND_DIR", address: second.address }, new AbortController().signal)
  assert.equal(started.phase, "running")
  assert.equal(started.canStop, true)
  await agent.whenIdle()
  assert.equal(second.log.resets.length, 1)
  assert.equal(first.log.resets.length, 0)
  assert.equal(second.log.steps.length, 1)
  assert.equal(first.log.steps.length, 0)
  const stopped = await service.stop(agent.session.id)
  assert.equal(stopped.canStop, false)
  assert.equal(second.log.closes, 1)
  directory = first.cwd
  assert.equal((await service.environments(agent.session.id, new AbortController().signal)).address, first.address)
})


/** 验证四个管理工具在真实模型循环中分别申请启停授权，拒绝路径不产生副作用。 */
test("模型管理工具分别授权启停并保留会话隔离", { timeout: 30000 }, async t => {
  const { cwd, log } = await serverFixture(t, 100)
  const configDir = join(cwd, ".gymcraft")
  mkdirSync(configDir)
  copyFileSync(join(cwd, "environment.toml"), join(configDir, "environment.toml"))
  copyFileSync(join(cwd, "llm.toml"), join(configDir, "llm.toml"))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  if (!ctx.get("approval")) await ctx.plugin(ApprovalService)
  const outcomes = ["rejected", "allowed-once", "rejected", "allowed-once"]
  let automatic = 0
  ctx.on("approval/request", async () => {
    automatic++
    return "allowed-once"
  })
  const model = new ScriptedModel()
  ctx.llm.registerAdapter(["test"], model)
  await ctx.plugin(plugin)
  const driver = await mountAgentLoopTestHarness(ctx)
  const agent = await driver.create("management", { provider: "test", model: "dummy" }, { cwd })
  const other = await driver.create("management-other", { provider: "test", model: "dummy" }, { cwd })
  const approvals = []
  let deciding = false
  const approvalDriver = setInterval(async () => {
    if (deciding) return
    const current = ctx.get("gymcraft").status(agent.session.id)
    if (!current.approval) return
    deciding = true
    try {
      const { requestId, operation, reason } = current.approval
      assert.ok(reason.includes("GymCraft"))
      assert.equal(current.canStop, false, "等待授权期间不能在面板上再次停止")
      approvals.push({ toolName: "gymcraft_" + operation, requestId })
      const outcome = outcomes.shift() ?? "unavailable"
      await ctx.get("gymcraft").approve(agent.session.id, { requestId, allowed: outcome === "allowed-once" })
    } finally { deciding = false }
  }, 2)
  t.after(() => clearInterval(approvalDriver))
  const call = (name, args = {}) => ({ name, arguments: JSON.stringify(args) })
  model.script = [
    call("gymcraft_list_environments"), call("gymcraft_status"),
    call("gymcraft_start", { entity_uuid: "test", task: "MODEL_TASK" }),
    call("gymcraft_start", { entity_uuid: "test", task: "MODEL_TASK" }),
    call("gymcraft_stop"), call("gymcraft_stop"),
  ]
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "manage" }] }))
  await agent.whenIdle()
  clearInterval(approvalDriver)
  assert.equal(log.lists, 1)
  assert.equal(log.connects.length, 1)
  assert.equal(log.resets.length, 1)
  assert.equal(log.steps.length, 0)
  assert.equal(log.closes, 1)
  assert.equal(approvals.length, 4)
  assert.deepEqual(approvals.map(item => item.toolName),
    ["gymcraft_start", "gymcraft_start", "gymcraft_stop", "gymcraft_stop"])
  assert.equal(automatic, 0, "自动应答器不能代替面板授权")
  assert.equal(ctx.tools.get("gymcraft_execute_action", other), undefined)
  for (const name of ["gymcraft_list_environments", "gymcraft_status", "gymcraft_start", "gymcraft_stop"]) {
    assert.ok(ctx.tools.get(name, agent), name)
    assert.ok(ctx.tools.get(name, other), name)
  }
  for (const [index, request] of model.requests.entries()) {
    const tools = JSON.stringify(request.tools)
    for (const name of ["gymcraft_list_environments", "gymcraft_status", "gymcraft_start", "gymcraft_stop"]) {
      assert.match(tools, new RegExp(name))
    }
    assert.equal(tools.includes("gymcraft_execute_action"), index === 4 || index === 5)
    if (index < 4 || index === 6) assert.doesNotMatch(JSON.stringify(request.messages), /STATE_0!/)
  }
  assert.match(JSON.stringify(model.requests[4].messages), /STATE_0!/)
  assert.match(JSON.stringify(model.requests[5].messages), /STATE_0!/)
  assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /STATE_0!/)
  const events = await agent.session.readEvents()
  const tasks = events.filter(event => event.type === "user/message" && event.data.source.kind === "user")
  assert.deepEqual(tasks.map(event => event.data.content[0].text), ["manage"])
  await ctx.get("gymcraft").stop(agent.session.id)
})
