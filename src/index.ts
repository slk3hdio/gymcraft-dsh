import type { Context, Volatile } from "@deepseek-ai/cordis"
import type { Agent } from "@deepseek-ai/dsh-agent"
import type { Session } from "@deepseek-ai/dsh-session"
import type {} from "@deepseek-ai/dsh-session-store"
import type {} from "@deepseek-ai/dsh-working-directory"
import { listEnvironments } from "gymcraft"
import { recoverObservation } from "./observation.js"
import { Game } from "./game.js"
import { GymcraftRemoteService } from "./service.js"
import { resolveSettings } from "./settings.js"
import { readWorkspaceSettings, saveWorkspaceSettings } from "./workspace.js"
import type { GameStatus, SaveWorkspaceRequest, StartRequest } from "./protocol.js"
import type { Overrides } from "./options.js"
export { Config } from "./settings.js"

export const name = "gymcraft"
export const inject = ["agents", "sessions", "tools"]

/** 注册工作区 Remote 操作和观测钩子，不添加斜杠命令或修改其他工具策略。 */
export function apply(ctx: Context, settings: { overrides: Volatile<Overrides> }): void {
  const games = new Map<Session, Game>()
  const starting = new Map<Session, AbortController>()

  /** 根据 Remote 字符串标识查找已加载会话。 */
  function sessionOf(sessionId: string): Session {
    const session = ctx.sessions.get(sessionId as Session["id"])
    if (!session) throw Error("目标会话不存在或尚未加载")
    return session
  }

  /** 返回会话当前工作目录，供配置读写与环境发现共用。 */
  function directoryOf(session: Session): string {
    return ctx.get("workingDirectory")?.get(session) ?? session.header.cwd ?? process.cwd()
  }

  /** 关闭精确匹配的会话，也撤销可能尚未完成的启动。 */
  async function stop(session: Session): Promise<void> {
    starting.get(session)?.abort()
    const game = games.get(session)
    if (!game) return
    games.delete(session)
    await game.close()
  }

  /** 拒绝误触发的二次重置，成功登记后再提交任务。 */
  async function start(agent: Agent, request: StartRequest, signal: AbortSignal): Promise<void> {
    const { session } = agent
    if (games.has(session) || starting.has(session)) throw Error("游戏正在运行，请先停止当前环境")
    if (agent.status !== "idle") throw Error("请在 Agent 空闲时启动游戏")
    const controller = new AbortController()
    starting.set(session, controller)
    const abort = AbortSignal.any([signal, controller.signal])
    try {
      const game = await Game.start(agent, directoryOf(session), request.task,
        request.entityUuid, abort, settings.overrides.get(), request.address)
      games.set(session, game)
      try {
        abort.throwIfAborted()
        game.begin()
      } catch (error) {
        await stop(session)
        throw error
      }
    } finally {
      starting.delete(session)
    }
  }

  /** 生成面板状态；查询本身不会连接游戏或唤醒冷会话。 */
  function status(sessionId: string): GameStatus {
    const session = ctx.sessions.get(sessionId as Session["id"])
    const agent = ctx.agents.get(sessionId as Session["id"])
    if (!session) {
      return { available: false, agentReady: false, phase: "unavailable", text: "目标会话未加载", steps: 0 }
    }
    const game = games.get(session)
    if (!game) {
      const phase = starting.has(session) ? "starting" : "stopped"
      return { available: true, agentReady: Boolean(agent), phase,
        text: phase === "starting" ? "正在启动环境" : "未连接", steps: 0 }
    }
    const snapshot = game.snapshot
    return { available: true, agentReady: Boolean(agent), phase: snapshot.done ? "ended" : "running",
      text: game.status, entityUuid: snapshot.entityUuid, steps: snapshot.steps }
  }

  // 所有 UI 操作复用这里的同一实现，模型侧仍只获得动作工具。
  new GymcraftRemoteService(ctx, {
    status,
    /** 自动列出当前工作区地址的环境，不修改任何配置。 */
    async environments(sessionId, signal) {
      signal.throwIfAborted()
      const session = sessionOf(sessionId)
      const { config } = resolveSettings(directoryOf(session), settings.overrides.get())
      const items = await listEnvironments(config.environment.address)
      signal.throwIfAborted()
      return { address: config.environment.address, items }
    },
    /** 读取当前工作区文件与全局回退后的有效值。 */
    workspace(sessionId) {
      return readWorkspaceSettings(directoryOf(sessionOf(sessionId)), settings.overrides.get())
    },
    /** 使用读取版本保存完整工作区草稿。 */
    saveWorkspace(sessionId, request: SaveWorkspaceRequest) {
      return saveWorkspaceSettings(directoryOf(sessionOf(sessionId)), settings.overrides.get(),
        request.revision, request.values)
    },
    /** 启动前解析目标 Agent，实体仅作为本次请求参数传递。 */
    async start(sessionId, request, signal) {
      sessionOf(sessionId)
      const agent = ctx.agents.get(sessionId as Session["id"])
      if (!agent) throw Error("请先在 DSH 中打开目标会话，再启动环境")
      await start(agent, request, signal)
      return status(sessionId)
    },
    /** 停止后返回最新面板状态。 */
    async stop(sessionId) {
      await stop(sessionOf(sessionId))
      return status(sessionId)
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
