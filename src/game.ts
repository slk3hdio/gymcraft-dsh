import type { Agent } from "@deepseek-ai/dsh-agent"
import { createUserMessage, type ToolCallId } from "@deepseek-ai/dsh-llm"
import { defineTool } from "@deepseek-ai/dsh-tools"
import type {} from "@deepseek-ai/dsh-user-approval"
import { SessionController, type ControllerResult } from "gymcraft-llm"
import type { Overrides } from "./options.js"
import { ObservationOverlay } from "./observation.js"
import type { StartRequest } from "./protocol.js"

/** DSH 会话适配器：公共游戏状态与 Agent 工具、审批和折叠观测之间的桥梁。 */
export class Game {
  readonly overlay: ObservationOverlay
  readonly controller: SessionController
  private unregisterAction?: () => void
  private readonly management: (() => void)[] = []
  private begunInstance?: number
  private disposed = false

  /** 每个 Agent 创建独立适配器，目录和全局覆盖均在每次操作时读取最新值。 */
  constructor(private readonly agent: Agent, directory: () => string, overrides: () => Overrides) {
    this.overlay = new ObservationOverlay(agent.session)
    this.controller = new SessionController({
      directory, overrides,
      hooks: {
        onFrame: (frame, callId) => this.overlay.capture(frame, callId),
        onGameChange: game => {
          if (game && !game.snapshot().done) this.registerAction()
          else {
            this.retire()
            if (!game) this.overlay.idle(true)
          }
        },
        onActiveChange: active => active ? this.registerAction() : this.retire(),
      },
      confirm: async (request, signal) => {
        const approval = agent.ctx.get("approval")
        if (!approval) return "unavailable"
        const details = request.operation === "start"
          ? `服务 ${request.address}\n实体 ${request.entityUuid}\n任务 ${request.task}\n` +
            `Reset ${JSON.stringify(request.resetOptions)}\n${request.impact}`
          : `实体 ${request.entityUuid}\n步数 ${request.steps}\n${request.impact}`
        return approval.request({
          agent, toolName: "gymcraft_" + request.operation, callId: request.requestId as ToolCallId,
          reason: "GymCraft " + (request.operation === "start" ? "启动授权" : "停止授权") + "\n" + details,
          signal,
        })
      },
    })
    this.registerManagement()
  }

  /** 面板启动仍要求 Agent 空闲，成功后才提交一次实际任务。 */
  async start(request: StartRequest, signal: AbortSignal): Promise<ControllerResult> {
    if (!request.entityUuid.trim()) throw Error("请在 GymCraft 工作区面板中选择环境实体")
    if (this.agent.status !== "idle") throw Error("请在 Agent 空闲时启动游戏")
    const result = await this.controller.startFromPanel({
      entityUuid: request.entityUuid, task: request.task, expectedAddress: request.address,
    }, signal)
    if (!result.ok) throw Error(result.message)
    signal.throwIfAborted()
    const game = this.controller.currentGame
    if (game && this.begunInstance !== game.instanceId) {
      this.begunInstance = game.instanceId
      this.agent.followup(createUserMessage({ source: { kind: "user" }, content: [{
        type: "text", text: game.task,
      }] }))
    }
    return result
  }

  /** 面板停止使用按钮本身作为本次授权，不恢复环境基线。 */
  async stop(): Promise<ControllerResult> {
    const result = await this.controller.stopFromPanel()
    if (!result.ok) throw Error(result.message)
    return result
  }

  /** 查询当前面板状态文本，不发出 RPC。 */
  get status(): string {
    const snapshot = this.controller.status()
    if (snapshot.phase === "awaiting_start" || snapshot.phase === "starting") return "正在启动环境"
    if (snapshot.phase === "awaiting_stop" || snapshot.phase === "stopping") return "正在停止环境"
    if (!this.controller.currentGame) return "未连接"
    return "GymCraft " + snapshot.entityUuid + " · " + snapshot.steps + " 步 · " +
      (snapshot.phase === "ended" ? "回合已结束" : snapshot.phase === "faulted" ? "连接故障" : "已连接")
  }

  /** 返回侧边栏结构化状态。 */
  get snapshot(): { entityUuid?: string; steps: number; done: boolean } {
    const snapshot = this.controller.status()
    return { entityUuid: snapshot.entityUuid, steps: snapshot.steps,
      done: snapshot.phase === "ended" || snapshot.phase === "faulted" }
  }

  /** 注册四个管理工具，模型不能指定地址、工作区、reset 配置或授权结果。 */
  private registerManagement(): void {
    const output = {
      schema: { type: "string" as const },
      /** 管理结果只保存操作文本，不包含常驻观测。 */
      render: (_args: unknown, value: string) => [{ type: "text" as const, text: value }],
    }
    this.management.push(this.agent.ctx.tools.register(defineTool({
      name: "gymcraft_list_environments",
      description: "List GymCraft environments at the configured project address. Does not connect or reset anything.",
      parameters: {}, output,
      execute: async (_args, exec) => {
        if (exec.agent !== this.agent) throw Error("请在所属 Agent 中查询环境")
        return JSON.stringify(await this.controller.listEnvironments(exec.signal))
      },
    })))
    this.management.push(this.agent.ctx.tools.register(defineTool({
      name: "gymcraft_status",
      description: "Read this session's GymCraft phase, entity, steps and end reason without an RPC.",
      parameters: {}, output,
      execute: async (_args, exec) => {
        if (exec.agent !== this.agent) throw Error("请在所属 Agent 中查询状态")
        return JSON.stringify(this.controller.status())
      },
    })))
    this.management.push(this.agent.ctx.tools.register(defineTool({
      name: "gymcraft_start",
      description: "Request one user-approved GymCraft start. Connects and resets exactly once after approval. " +
        "Call gymcraft_list_environments first when entity_uuid is not configured.",
      parameters: {
        entity_uuid: { type: "string", description: "Full environment entity UUID; falls back to project configuration" },
        task: { type: "string", description: "Task for this run; falls back to project and host defaults" },
      }, output,
      execute: async (args: { entity_uuid?: string; task?: string }, exec) => {
        if (exec.agent !== this.agent) throw Error("请在启动游戏的 Agent 中执行")
        const result = await this.controller.start({
          entityUuid: args.entity_uuid, task: args.task, requestId: exec.callId,
        }, exec.signal)
        return result.message
      },
    })))
    this.management.push(this.agent.ctx.tools.register(defineTool({
      name: "gymcraft_stop",
      description: "Request one separate user-approved stop. Waits for in-flight actions and closes without reset.",
      parameters: {}, output,
      execute: async (_args, exec) => {
        if (exec.agent !== this.agent) throw Error("请在所属 Agent 中停止游戏")
        return (await this.controller.stop({ requestId: exec.callId }, exec.signal)).message
      },
    })))
  }

  /** 注册当前动作空间独有的工具，旧局执行器不会沿用到新局。 */
  private registerAction(): void {
    if (this.disposed || this.unregisterAction) return
    const game = this.controller.currentGame
    if (!game || game.snapshot().done) return
    this.unregisterAction = this.agent.ctx.tools.register(defineTool({
      name: "gymcraft_execute_action",
      description: game.actionDescription,
      parameters: { actions: { type: "string", required: true, description: "One /command per line" } },
      output: {
        schema: { type: "string" as const },
        /** 工具历史只保存 feedback，最新状态由 overlay 附加。 */
        render: (_args, value) => [{ type: "text", text: value }],
      },
      execute: async ({ actions }, exec) => {
        if (exec.agent !== this.agent) throw Error("请在启动游戏的 Agent 中执行")
        return (await this.controller.execute(actions, exec.callId, exec.signal)).feedback
      },
    }))
  }

  /** 撤下动作工具，不影响管理工具和其他扩展工具。 */
  private retire(): void {
    this.unregisterAction?.()
    this.unregisterAction = undefined
  }

  /** 有效助手消息提交后确认对应首帧，失败重试仍保留完整首帧。 */
  committed(): void {
    const game = this.controller.currentGame
    const frame = game?.currentFrame()
    if (!game || !frame) return
    game.acknowledge(frame.id)
    this.overlay.committed(frame.id)
  }

  /** Agent 空闲时归档中间帧，并在终局总结后移除临时观测。 */
  idle(): void {
    this.overlay.idle(this.controller.currentGame?.snapshot().done ?? false)
  }

  /** 销毁 Agent 或卸载插件时释放全部工具和连接。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.retire()
    for (const unregister of this.management.splice(0)) unregister()
    this.overlay.restore()
    await this.controller.dispose()
  }
}
