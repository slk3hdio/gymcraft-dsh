import type { Context, Volatile } from "@deepseek-ai/cordis"
import type { Agent } from "@deepseek-ai/dsh-agent"
import type { Session } from "@deepseek-ai/dsh-session"
import type {} from "@deepseek-ai/dsh-session-store"
import type {} from "@deepseek-ai/dsh-working-directory"
import type { ApprovalOutcome } from "@deepseek-ai/dsh-user-approval"
import { SessionController } from "gymcraft-llm"
import { recoverObservation } from "./observation.js"
import { Game } from "./game.js"
import { GymcraftRemoteService } from "./service.js"
import { readWorkspaceSettings, saveWorkspaceSettings } from "./workspace.js"
import type { ApprovalRequest, GameStatus, SaveWorkspaceRequest, StartRequest } from "./protocol.js"
import type { Overrides } from "./options.js"
export { Config } from "./settings.js"

export const name = "gymcraft"
export const inject = ["agents", "sessions", "tools"]

interface PendingApproval {
  requestId: string
  operation: "start" | "stop"
  reason: string
  finish(outcome: ApprovalOutcome): void
}

/** 注册 DSH 面板、管理工具和观测钩子，保留宿主原有权限与其他工具。 */
export function apply(ctx: Context, settings: { overrides: Volatile<Overrides> }): void {
  const games = new Map<Session, Game>()
  const approvals = new Map<Session, Map<string, PendingApproval>>()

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

  /** 每个 Agent 只创建一个适配器，管理工具随 Agent 生命周期存在。 */
  function adapter(agent: Agent): Game {
    let game = games.get(agent.session)
    if (!game) {
      game = new Game(agent, () => directoryOf(agent.session), () => settings.overrides.get())
      games.set(agent.session, game)
    }
    return game
  }

  /** 取消一个会话的全部待审批请求并释放会话引用，迟到按钮不能影响后续局次。 */
  function cancelApprovals(session: Session): void {
    const pending = approvals.get(session)
    if (!pending) return
    approvals.delete(session)
    for (const item of pending.values()) item.finish("cancelled")
  }

  // GymCraft 只接受当前会话面板的明确点击，其他自动应答器不能放行。
  ctx.on("approval/request", async (request, next) => {
    if (request.toolName !== "gymcraft_start" && request.toolName !== "gymcraft_stop") return next()
    const { session } = request.agent
    const requestId = request.callId
    if (!requestId || approvals.get(session)?.has(requestId)) return "unavailable"
    const operation = request.toolName === "gymcraft_start" ? "start" : "stop"
    const reason = request.reason ?? "GymCraft " + operation
    return new Promise<ApprovalOutcome>(resolve => {
      let timer: ReturnType<typeof setTimeout>
      const pending: PendingApproval = {
        requestId, operation, reason,
        finish(outcome) {
          clearTimeout(timer)
          request.signal?.removeEventListener("abort", abort)
          const pending = approvals.get(session)
          pending?.delete(requestId)
          if (pending?.size === 0) approvals.delete(session)
          resolve(outcome)
        },
      }
      const abort = () => pending.finish("cancelled")
      if (!approvals.has(session)) approvals.set(session, new Map())
      approvals.get(session)!.set(requestId, pending)
      timer = setTimeout(() => pending.finish("unavailable"), 60_000)
      request.signal?.addEventListener("abort", abort, { once: true })
    })
  }, { prepend: true })

  /** 面板停止未连接会话时直接返回，避免无意义提示。 */
  async function stop(session: Session): Promise<void> {
    const game = games.get(session)
    if (game?.controller.currentGame) await game.stop()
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
      return { available: true, agentReady: Boolean(agent), phase: "stopped", canStop: false, text: "未连接", steps: 0 }
    }
    const current = game.controller.status()
    const phase = current.phase === "awaiting_start" || current.phase === "starting" ? "starting"
      : current.phase === "ended" || current.phase === "faulted" ? "ended"
        : game.controller.currentGame ? "running" : "stopped"
    const canStop = Boolean(game.controller.currentGame) &&
      (current.phase === "running" || current.phase === "ended" || current.phase === "faulted")
    const pending = approvals.get(session)?.values().next().value as PendingApproval | undefined
    return { available: true, agentReady: Boolean(agent), phase, canStop, text: game.status,
      entityUuid: current.entityUuid, steps: current.steps,
      ...(pending ? { approval: { requestId: pending.requestId, operation: pending.operation, reason: pending.reason } } : {}) }
  }

  new GymcraftRemoteService(ctx, {
    status,
    /** 自动列出当前工作区地址的环境，不修改任何配置。 */
    async environments(sessionId, signal) {
      const session = sessionOf(sessionId)
      const agent = ctx.agents.get(sessionId as Session["id"])
      const controller = agent ? adapter(agent).controller : new SessionController({
        directory: directoryOf(session), overrides: () => settings.overrides.get(),
      })
      return controller.listEnvironments(signal)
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
    /** 面板明确按钮复用公共启动路径，成功后只提交一次任务。 */
    async start(sessionId, request: StartRequest, signal) {
      sessionOf(sessionId)
      const agent = ctx.agents.get(sessionId as Session["id"])
      if (!agent) throw Error("请先在 DSH 中打开目标会话，再启动环境")
      await adapter(agent).start(request, signal)
      return status(sessionId)
    },
    /** 停止后返回最新面板状态。 */
    async stop(sessionId) {
      await stop(sessionOf(sessionId))
      return status(sessionId)
    },
    /** 面板按钮只完成仍存在的本次请求，重复点击不会再次执行启停。 */
    approve(sessionId, request: ApprovalRequest) {
      const pending = approvals.get(sessionOf(sessionId))?.get(request.requestId)
      if (!pending) throw Error("GymCraft 授权请求不存在、已拒绝或已过期")
      pending.finish(request.allowed ? "allowed-once" : "rejected")
      return status(sessionId)
    },
  })

  ctx.on("agent/created",
    /** 创建管理工具；恢复历史会话时只清理临时观测，不连接游戏。 */
    async ({ agent, source }) => {
      adapter(agent)
      if (source === "resume" || source === "compact") await recoverObservation(agent.session)
      return undefined
    })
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
        games.get(agent.session)?.committed()
      }
    })
  ctx.on("agent/status",
    /** 驱动器空闲时回收被取消的临时输入和终局观测。 */
    ({ agent, status }) => {
      if (status === "idle") games.get(agent.session)?.idle()
    })
  ctx.on("agent/disposed",
    /** 销毁代理时释放连接，不阻塞其他会话。 */
    ({ agent }) => {
      cancelApprovals(agent.session)
      const game = games.get(agent.session)
      games.delete(agent.session)
      void game?.dispose().catch(report)
    })
  ctx.effect(
    /** 卸载插件时等待所有连接完成关闭。 */
    () => async () => {
      for (const session of approvals.keys()) cancelApprovals(session)
      await Promise.all(Array.from(games.values(), game => game.dispose()))
      games.clear()
      approvals.clear()
    })
}

/** 报告异步释放失败，不输出模型请求内容。 */
function report(error: unknown): void {
  console.warn("GymCraft 会话关闭失败", error)
}
