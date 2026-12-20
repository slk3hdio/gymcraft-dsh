import type { Session, SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session"
import { boundContextSummary, createMessage, createUserMessage, type UserMessage } from "@deepseek-ai/dsh-llm"
import type { Action, Observation } from "gymcraft"
import type { ObservationRenderer } from "./llm/index.js"

type Position = { turn: number; step: number }
type Snapshot = {
  gameStep: number
  tick: string
  callId?: string
  action: string
  details: string
  state: string
  initial?: string
}

/** 从实际解析出的动作生成短标题，不把游戏聊天、物品名或任意参数写入摘要。 */
function describeBatch(actions: Action[]): string {
  const names = []
  for (const action of actions.slice(0, 2)) {
    names.push("/" + action.kind.$case.replace(/[A-Z]/g,
      /** 将协议分支名转换回 DSL 命令名。 */
      letter => "_" + letter.toLowerCase()))
  }
  return names.join(" → ") + (actions.length > 2 ? " 等 " + actions.length + " 项" : "")
}

/** 为折叠行提取动作状态和角色数值。详细观测仍由原有模板生成。 */
function describeState({ header, self }: Observation, gameStep: number): string {
  const parts = []
  if (gameStep > 0 && header.lastActionStatus) {
    parts.push(header.lastActionStatus === "COMPLETED" ? "完成" : header.lastActionStatus === "FAILED" ? "失败" : header.lastActionStatus)
  }
  if (self) {
    if (self.maxHealth > 0) parts.push("生命 " + Math.round(self.health * 10) / 10 + "/" + self.maxHealth)
    parts.push("坐标 " + [Math.floor(self.x), Math.floor(self.y), Math.floor(self.z)].join(", "))
  }
  return parts.join(" · ")
}

/** 生成独立的 DSH 通知。聊天显示简短摘要，轨迹可通过正文首行检索对应步和动作。 */
function notice(frame: Snapshot, position: Position, reused: boolean): UserMessage {
  const label = frame.gameStep ? "第 " + frame.gameStep + " 步" : "初始观测"
  const title = [reused ? "沿用" : "", label, frame.action].filter(Boolean).join(" · ")
  const summary = boundContextSummary([title, frame.details, "Tick " + frame.tick].filter(Boolean).join(" · "))
  const body = frame.initial ?? frame.state
  return createUserMessage({
    source: {
      kind: "gymcraft", form: "notice", summary, ...position, gameStep: frame.gameStep, tick: frame.tick, reused,
      ...(frame.callId ? { callId: frame.callId } : {}),
    },
    // 轨迹取第一块作为列表预览，展开后的详情和模型请求会读取两块。
    content: [
      { type: "text", text: "GymCraft · " + title + " · Tick " + frame.tick },
      { type: "text", text: "\n" + body },
    ],
  })
}

/** 用 DSH 的空区段占位撤回本插件的一条通知。空内容不进入请求，也不重设任何系统指令。 */
function clearNotice(session: Session, seq: SessionSeq, turn: number, step: number): void {
  if (!session.surface.nodes.includes(seq)) return
  const message = createMessage({ role: "system", source: { kind: "system-prompt", sections: [] }, content: [] })
  session.append("system/message", { turn, step, message }, replacement(seq))
}

/** 管理当前会话的观测。原始通知用于界面回放，模型每次只获取一帧。 */
export class ObservationOverlay {
  private latest?: Snapshot
  private readonly intermediate: Snapshot[] = []
  private position: Position = { turn: 0, step: 0 }
  private active?: SessionSeq
  private pending?: string
  private shown = false

  /** 绑定会话和渲染器，不跨 Agent 共享状态。 */
  constructor(private readonly session: Session, private readonly renderer: ObservationRenderer) {}

  /** 保存真实 reset 或 step 的输出，同一次模型响应中的多个工具调用也逐个留档。 */
  capture(observation: Observation, gameStep: number, actions: Action[] = [], callId?: string): void {
    if (this.latest && !this.shown) this.intermediate.push(this.latest)
    this.latest = {
      gameStep, callId, tick: String(observation.header.gameTick),
      action: describeBatch(actions), details: describeState(observation, gameStep),
      state: this.renderer.renderState(observation),
      initial: gameStep === 0 ? this.renderer.renderFull(observation) : undefined,
    }
    this.shown = false
  }

  /** 跟踪 DSH 决策步及通知实际提交的位置，不在事件发布期间递归写入。 */
  observe(event: SessionEvent): void {
    if (event.type === "step/start") this.position = { turn: event.data.turn, step: event.data.step }
    if (event.type === "user/message" && event.data.id === this.pending) {
      this.active = event.seq
      this.pending = undefined
      this.shown = true
    }
  }

  /** 在预备步骤的最后一条输入之后附加观测，保留用户消息和其他工具原文。 */
  attach(messages: UserMessage[], position: Position): UserMessage[] {
    this.restore()
    if (!this.latest) return messages
    this.archive()
    const message = notice(this.latest, position, this.shown)
    this.pending = message.id
    return [...messages, message]
  }

  /** 记录已被同批后续动作覆盖的中间状态，模型只看到该批的最后一帧。 */
  private archive(): void {
    for (const frame of this.intermediate.splice(0)) {
      const event = this.session.append("user/message", notice(frame, this.position, false), { surfaceOp: "append" })
      clearNotice(this.session, event.seq, this.position.turn, this.position.step)
    }
  }

  /** 成功决策后首帧增量不再重放，取消时仍可重试。 */
  committed(): void {
    if (this.latest) this.latest.initial = undefined
    this.restore()
  }

  /** 仅撤回已经写入的本次通知，压缩移除的节点不再恢复。 */
  restore(): void {
    this.pending = undefined
    if (this.active !== undefined) clearNotice(this.session, this.active, this.position.turn, this.position.step)
    this.active = undefined
  }

  /** 空闲时补录取消前已完成的动作，终局或断开后清空缓存。 */
  idle(done: boolean): void {
    this.restore()
    if (this.latest && !this.shown) {
      this.intermediate.push(this.latest)
      this.shown = true
    }
    this.archive()
    if (done) this.latest = undefined
  }
}

/** 返回与本条消息身份绑定的开头。 */
function prefix(id: string): string {
  return "\n<gymcraft-observation message=" + JSON.stringify(id) + ">\n"
}

/** 恢复意外退出前未清理的观测。仅清理插件通知及身份匹配的旧版文本块。 */
export async function recoverObservation(session: Session): Promise<void> {
  // 同时兼容 0.1.0 附在普通消息或工具结果末尾的旧格式。
  const pending = new Set<string>()
  for (const message of session.deriveMessages()) {
    if (message.role !== "user" && message.role !== "tool") continue
    if (message.source.kind === "gymcraft" && message.source.form === "notice") {
      pending.add(message.id)
      continue
    }
    if (message.content.length < 2) continue
    const last = message.content.at(-1)
    if (last?.type === "text" && last.text.startsWith(prefix(message.id)) &&
        last.text.endsWith("\n</gymcraft-observation>")) pending.add(message.id)
  }
  if (!pending.size) return
  const events = await session.readEvents()
  for (const seq of [...session.surface.nodes]) {
    const event = events[seq]
    if (event?.type === "user/message" && pending.has(event.data.id)) {
      const source = event.data.source
      if (source.kind === "gymcraft" && source.form === "notice") {
        clearNotice(session, seq, source.turn, source.step)
      } else {
        session.append("user/message", { ...event.data, content: event.data.content.slice(0, -1) }, replacement(seq))
      }
    } else if (event?.type === "tool/result" && pending.has(event.data.message.id) && event.surfaceOp !== "append") {
      const original = events[event.sourceEventSeqs?.[0] ?? -1]
      if (original?.type === "tool/result" && original.data.message.id === event.data.message.id) {
        session.append("tool/result", original.data, replacement(seq))
      }
    }
  }
}

/** 生成只覆盖一个现存节点的替换操作，保留来源用于回放。 */
function replacement(seq: SessionSeq) {
  return { surfaceOp: { op: "replace" as const, startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
}

declare module "@deepseek-ai/dsh-llm" {
  /** 保持旧版来源可读，同时给新通知记录 DSH 和游戏各自的步号。 */
  interface MessageSourceMap {
    gymcraft: { kind: "gymcraft" } & ({ form?: never } | (Position & {
      form: "notice"; summary: string; gameStep: number; tick: string; reused: boolean; callId?: string
    }))
  }
}
