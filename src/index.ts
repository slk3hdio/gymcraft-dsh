import type { Context, Volatile } from "@deepseek-ai/cordis"
import type { Agent } from "@deepseek-ai/dsh-agent"
import type {} from "@deepseek-ai/dsh-commands"
import type { Session } from "@deepseek-ai/dsh-session"
import type {} from "@deepseek-ai/dsh-working-directory"
import { recoverObservation } from "./observation.js"
import { Game } from "./game.js"

import type { Overrides } from "./options.js"
export { Config } from "./settings.js"

export const name = "gymcraft"
export const inject = ["commands", "agents", "sessions", "tools"]

/** 注册交互式命令和观测钩子，不改变模型配置、工具策略或未启动游戏的会话。 */
export function apply(ctx: Context, settings: { overrides: Volatile<Overrides> }): void {
  const games = new Map<Session, Game>()
  const starting = new Map<Session, AbortController>()

  /** 关闭精确匹配的会话，也撤销可能尚未完成的启动。 */
  async function stop(session: Session): Promise<void> {
    starting.get(session)?.abort()
    const game = games.get(session)
    if (!game) return
    games.delete(session)
    await game.close()
  }

  /** 拒绝误触发的二次重置，成功登记后再提交任务。 */
  async function start(agent: Agent, task: string, signal: AbortSignal): Promise<string> {
    const { session } = agent
    if (games.has(session) || starting.has(session)) throw Error("游戏正在运行，请先 /gymcraft stop")
    if (agent.status !== "idle") throw Error("请在 Agent 空闲时启动游戏")
    const controller = new AbortController()
    starting.set(session, controller)
    const abort = AbortSignal.any([signal, controller.signal])
    try {
      const root = ctx.get("workingDirectory")?.get(session) ?? session.header.cwd ?? process.cwd()
      const game = await Game.start(agent, root, task, abort, settings.overrides.get())
      games.set(session, game)
      try {
        abort.throwIfAborted()
        game.begin()
        return game.status
      } catch (error) {
        await stop(session)
        throw error
      }
    } finally {
      starting.delete(session)
    }
  }

  // 斜杠命令由用户发起，模型侧只暴露动作工具。
  ctx.commands.register({
    name: "gymcraft",
    description: "启动、查看或停止 Minecraft 环境。start 会恢复环境基线。",
    input: { hint: "start [任务] | status | stop" },
    /** 根据子命令操作当前游戏，返回仅用户可见的状态。 */
    async handler({ agent, rawInput, signal }) {
      const input = rawInput.trim()
      const session = agent.session
      if (input === "status") {
        return { kind: "success", text: games.get(session)?.status ?? (starting.has(session) ? "正在启动" : "未连接") }
      }
      if (input === "stop") {
        await stop(session)
        return { kind: "success", text: "已停止 GymCraft" }
      }
      const match = /^start(?:\s+([\s\S]*))?$/.exec(input)
      if (!match) return { kind: "error", text: "用法：/gymcraft start [任务] | status | stop" }
      try {
        return { kind: "success", text: await start(agent, match[1] ?? "", signal) }
      } catch (error) {
        return { kind: "error", text: error instanceof Error ? error.message : String(error) }
      }
    },
  })

  ctx.on("agent/created",
    /** 恢复历史会话时仅清理未完成的临时观测，不连接游戏。 */
    async ({ agent, source }) => {
      if (source === "resume" || source === "compact") await recoverObservation(agent.session)
      return undefined
    })

  // 记录观测通知的真实提交位置，钩子本身不修改持久日志。
  ctx.on("session/event",
    /** 将当前事件交给同一 Session 的观测管理器。 */
    (session, event) => games.get(session)?.overlay.observe(event))
  ctx.on("agent/pre-step",
    /** 下游接纳后才附加状态，拒绝或取消不执行任何游戏动作。 */
    async ({ agent, signal, turn, step }, next) => {
      const decision = await next()
      const game = games.get(agent.session)
      if (!game || signal.aborted || decision.kind === "reject") return decision
      return { ...decision, messages: game.overlay.attach(decision.messages, { turn, step }) }
    }, { prepend: true })
  ctx.on("agent/assistant-stream",
    /** 只有成功提交助手消息后才清除状态，失败重试复用同一输入。 */
    ({ agent, frame }) => {
      if (frame.type === "end" && frame.outcome.kind === "committed" && frame.outcome.eventType === "assistant/message") {
        games.get(agent.session)?.overlay.committed()
      }
    })
  ctx.on("agent/status",
    /** 驱动器空闲时回收被取消的临时输入和终局观测。 */
    ({ agent, status }) => {
      if (status !== "idle") return
      games.get(agent.session)?.idle()
    })
  ctx.on("agent/disposed",
    /** 销毁代理时释放连接，不阻塞其他会话。 */
    ({ agent }) => { void stop(agent.session).catch(report) })
  ctx.effect(
    /** 卸载插件时等待已经启动的连接完成关闭。 */
    () => async () => {
      for (const controller of starting.values()) controller.abort()
      await Promise.all(Array.from(games.keys(), stop))
    })
}

/** 报告异步释放失败，不输出模型请求内容。 */
function report(error: unknown): void {
  console.warn("GymCraft 会话关闭失败", error)
}
