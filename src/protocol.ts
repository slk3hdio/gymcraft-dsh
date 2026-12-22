import type { Overrides } from "./options.js"
import type { WorkspaceSnapshot } from "./workspace.js"

export type { Overrides, WorkspaceSnapshot }

/** 侧边栏展示的进程内游戏状态，不作为跨重启的持久记录。 */
export interface GameStatus {
  available: boolean
  agentReady: boolean
  phase: "unavailable" | "stopped" | "starting" | "running" | "ended"
  /** Host 当前是否存在可由面板立即停止的活动连接；启动中或已有待处理启停时为 false。 */
  canStop?: boolean
  text: string
  entityUuid?: string
  steps: number
  approval?: ApprovalStatus
}

/** 当前会话面板需要用户明确处理的一次启停授权。 */
export interface ApprovalStatus {
  requestId: string
  operation: "start" | "stop"
  reason: string
}

/** 面板按钮提交的授权决定，仅对当前待处理请求生效一次。 */
export interface ApprovalRequest {
  requestId: string
  allowed: boolean
}

/** 一个可由用户选择的环境，connected 项不能再次启动。 */
export interface EnvironmentItem {
  entityUuid: string
  envType: string
  connected: boolean
}

/** 指定工作区地址下自动发现的环境。 */
export interface EnvironmentList {
  address: string
  items: EnvironmentItem[]
}

/** 启动请求中的实体只存在于本次操作，不写入全局或工作区配置。 */
export interface StartRequest {
  entityUuid: string
  task: string
  /** 客户端完成环境发现时的地址，Host 用它拒绝过期选择。 */
  address?: string
}

/** 工作区保存请求携带读取版本和稀疏显式覆盖，未覆盖字段继续继承全局值。 */
export interface SaveWorkspaceRequest {
  revision: string
  values: Overrides
}
