import test from "node:test"
import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server, ServerCredentials } from "@grpc/grpc-js"
import { Context } from "@deepseek-ai/cordis"
import Commands from "@deepseek-ai/dsh-commands"
import { defineTool } from "@deepseek-ai/dsh-tools"
import { createUserMessage, LlmAdapter } from "@deepseek-ai/dsh-llm"
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { ConnectResponse, ResetResponse, StepResponse, GymEnvServiceService } from "../node_modules/gymcraft/dist/generated/gymcraft/gym/rpc/env_service.js"
import * as plugin from "../dist/index.js"

/** 本地模拟游戏服务，记录全部操作并返回递增的唯一状态。 */
async function serverFixture(t, until) {
  const server = new Server()
  const log = { resets: [], steps: [], closes: 0 }
  server.addService(GymEnvServiceService, {
    /** 握手只开放跳跃。 */
    connect({ request }, done) {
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
        observation: { header: { gameTick: BigInt(n), lastActionDescription: "FEEDBACK_" + n + "!" },
          self: { name: "STATE_" + n + "!" } },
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
  writeFileSync(join(cwd, "environment.toml"), '[environment]\naddress="127.0.0.1:' + port + '"\nentity_uuid="test"\n[reset]\nseed=0\n')
  writeFileSync(join(cwd, "llm.toml"), 'task="TEST_TASK"\ndefault_timeout_seconds=8\n')
  t.after(
    /** 仅清理本测试创建的随机临时目录和 RPC 服务。 */
    () => { server.forceShutdown(); rmSync(cwd, { recursive: true, force: true }) })
  return { cwd, log }
}

/** 使用 DSH 实际请求协议，按预设次序返回工具调用和最终文本。 */
class ScriptedModel extends LlmAdapter {
  requests = []
  script = []

  /** 捕获模型实际读取的完整输入并输出一轮响应。 */
  async *stream(request) {
    this.requests.push(JSON.parse(JSON.stringify({ messages: request.messages, tools: request.tools })))
    const cmd = this.script.shift()
    const block = cmd
      ? { type: "tool-call", name: cmd === "other" ? "other" : "gymcraft_execute_action",
        id: "call_" + this.requests.length, arguments: JSON.stringify(cmd === "other" ? {} : { actions: cmd }) }
      : { type: "text", text: "finished" }
    yield { type: "block-start", index: 0, blockType: block.type }
    yield { type: "block-end", index: 0, block }
    yield { type: "finish", reason: { kind: cmd ? "tool-calls" : "stop" } }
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
  await ctx.plugin(Commands)
  await ctx.plugin(plugin)
  const driver = await mountAgentLoopTestHarness(ctx)
  const agent = await driver.create("test-1", { provider: "test", model: "dummy" }, { cwd })
  const untouched = await driver.create("test-2", { provider: "test", model: "dummy" }, { cwd })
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
  /** 执行用户命令，返回命令本身的结果。 */
  async function command(sub) {
    return (await ctx.commands.execute(agent, "/gymcraft " + sub, [], new AbortController().signal)).result
  }
  // 首次启动只在 .gymcraft 下生成模板，不读取旧配置或重置环境。
  const configDir = join(cwd, ".gymcraft")
  const missing = await command("start")
  assert.equal(missing.kind, "error")
  assert.match(missing.text, /\.gymcraft\/environment\.toml/)
  assert.match(readFileSync(join(configDir, "environment.toml"), "utf8"), /# entity_uuid/)
  copyFileSync(join(cwd, "environment.toml"), join(configDir, "environment.toml"))
  const noTask = await command("start")
  assert.equal(noTask.kind, "error")
  assert.match(noTask.text, /\.gymcraft\/llm\.toml/)
  assert.equal(log.resets.length, 0)
  copyFileSync(join(cwd, "llm.toml"), join(configDir, "llm.toml"))

  // 连续动作间插入另一个工具以及不应推进的非法 DSL。
  model.script = ["/jump", "other", "/noop", ...Array(98).fill("/jump")]
  const started = await command("start")
  assert.equal(started.kind, "success", started.text)
  await agent.whenIdle()
  if (errors.length) throw errors[0]
  assert.equal(log.steps.length, 99)
  assert.equal(otherCalls, 1)
  assert.equal(log.resets[0].seed, 0)
  assert.equal(log.resets[0].options.disable_vanilla_ai, true)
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
  await interruptedSession(ctx, agent)
  assert.equal(log.resets.length, 1)
  assert.equal(log.steps.length, 100)
}
/** 重放带有临时用户块和工具块的投影，模拟进程在提交助手响应前退出。 */
async function interruptedSession(ctx, agent) {
  const session = agent.session
  const events = await session.readEvents()
  const byId = new Map()
  for (const event of events) {
    const message = event.type === "user/message" ? event.data : event.type === "tool/result" ? event.data.message : null
    if (message && /STATE_[01]!/.test(JSON.stringify(message.content))) byId.set(message.id, event)
  }
  const before = session.deriveMessages()
  for (const seq of [...session.surface.nodes]) {
    const current = events[seq]
    const op = { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
    if (current.type === "user/message" && byId.has(current.data.id)) {
      session.append(current.type, byId.get(current.data.id).data, op)
    }
    if (current.type === "tool/result" && byId.has(current.data.message.id)) {
      session.append(current.type, byId.get(current.data.message.id).data, op)
    }
  }
  assert.match(JSON.stringify(session.deriveMessages()), /STATE_0!/)
  assert.match(JSON.stringify(session.deriveMessages()), /STATE_1!/)
  await ctx.serial("agent/created", { agent, source: "resume" })
  assert.deepEqual(session.deriveMessages(), before)
}

test("DSH 原生循环连续执行 100 步，其他工具可用，状态不会堆积", { timeout: 30000 }, realLoop)
