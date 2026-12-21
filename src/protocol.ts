import type { Overrides } from "./options.js"
import type { WorkspaceSnapshot } from "./workspace.js"

export type { Overrides, WorkspaceSnapshot }

/** 侧边栏展示的进程内游戏状态，不作为跨重启的持久记录。 */
export interface GameStatus {
  available: boolean
  agentReady: boolean
  phase: "unavailable" | "stopped" | "starting" | "running" | "ended"
  text: string
  entityUuid?: string
  steps: number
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
