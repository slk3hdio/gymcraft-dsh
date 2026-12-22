import type { Context } from "@deepseek-ai/cordis"
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol"
import type { ApprovalRequest, EnvironmentList, GameStatus, SaveWorkspaceRequest, StartRequest, WorkspaceSnapshot } from "./protocol.js"

/** Host 与 Client 共用的操作实现，启动和停止不经过命令服务。 */
export interface GymcraftOperations {
  status(sessionId: string): GameStatus
  environments(sessionId: string, signal: AbortSignal): Promise<EnvironmentList>
  workspace(sessionId: string): WorkspaceSnapshot
  saveWorkspace(sessionId: string, request: SaveWorkspaceRequest): WorkspaceSnapshot
  start(sessionId: string, request: StartRequest, signal: AbortSignal): Promise<GameStatus>
  stop(sessionId: string): Promise<GameStatus>
  approve(sessionId: string, request: ApprovalRequest): GameStatus
}

/** 将 GymcraftOperations 暴露为当前插件私有的 Typert Remote 命名空间。 */
export class GymcraftRemoteService extends TypertRemoteService {
  /** 在现有 apply 插件 fiber 中注册服务，生命周期由该 fiber 管理。 */
  constructor(ctx: Context, private readonly operations: GymcraftOperations) {
    super(ctx, "gymcraft")
  }

  /** 返回一个会话的即时游戏状态。 */
  @Remote
  status(sessionId: string): GameStatus {
    return this.operations.status(sessionId)
  }

  /** 自动发现工作区地址下已挂载的环境。 */
  @Remote
  environments(sessionId: string, signal: AbortSignal): Promise<EnvironmentList> {
    return this.operations.environments(sessionId, signal)
  }

  /** 读取工作区有效配置及文件版本。 */
  @Remote
  workspace(sessionId: string): WorkspaceSnapshot {
    return this.operations.workspace(sessionId)
  }

  /** 以乐观锁保存工作区 TOML。 */
  @Remote
  saveWorkspace(sessionId: string, request: SaveWorkspaceRequest): WorkspaceSnapshot {
    if (!request || typeof request.revision !== "string" || typeof request.values !== "object" || request.values === null) {
      throw TypeError("工作区保存请求无效")
    }
    return this.operations.saveWorkspace(sessionId, request)
  }

  /** 校验选择并启动、重置环境。 */
  @Remote
  start(sessionId: string, request: StartRequest, signal: AbortSignal): Promise<GameStatus> {
    if (!request || typeof request.entityUuid !== "string" || typeof request.task !== "string" ||
      (request.address !== undefined && typeof request.address !== "string")) {
      throw TypeError("环境启动请求无效")
    }
    return this.operations.start(sessionId, request, signal)
  }

  /** 等待在途动作结束后释放环境连接。 */
  @Remote
  async stop(sessionId: string): Promise<GameStatus> {
    return this.operations.stop(sessionId)
  }

  /** 仅由当前会话面板的明确按钮完成一次性启停授权。 */
  @Remote
  approve(sessionId: string, request: ApprovalRequest): GameStatus {
    if (!request || typeof request.requestId !== "string" || typeof request.allowed !== "boolean") {
      throw TypeError("GymCraft 授权请求无效")
    }
    return this.operations.approve(sessionId, request)
  }
}
