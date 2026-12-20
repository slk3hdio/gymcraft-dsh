import type { Session, SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session"
import { createUserMessage, type UserMessage } from "@deepseek-ai/dsh-llm"

type ToolEvent = SessionEvent<"tool/result">
type Overlay = { seq: SessionSeq; original: ToolEvent | UserMessage }

/** 每个 Agent 只持有一份待恢复的投影，不修改历史中其他工具的原始返回值。 */
export class ObservationOverlay {
  private latest?: ToolEvent
  private pending?: { original: UserMessage; id: string }
  private active?: Overlay
  private readonly calls = new Set<string>()

  /** 绑定当前 Agent 的会话，所有替换均局限于该会话。 */
  constructor(private readonly session: Session) {}

  /** 记录真正进入游戏工具的调用编号，区分同一批的其他工具。 */
  expect(callId: string): void {
    this.calls.add(callId)
  }

  /** 只记录提交的节点位置，避免在 session/event 回调中递归写日志。 */
  observe(event: SessionEvent): void {
    if (event.type === "tool/result" && event.surfaceOp === "append" && this.calls.delete(event.data.message.toolCallId)) {
      this.latest = event
    }
    if (event.type === "user/message" && event.data.id === this.pending?.id) {
      this.active = { seq: event.seq, original: this.pending.original }
      this.pending = undefined
    }
  }

  /** 在本次输入末尾附加单份观测，优先使用本轮用户输入或本工具刚提交的结果。 */
  attach(messages: UserMessage[], observation: string): UserMessage[] {
    this.restore()
    const last = messages.at(-1)
    const tool = this.latest
    this.latest = undefined
    if (!last && tool && this.session.surface.nodes.at(-1) === tool.seq) {
      const { message } = tool.data
      const replaced = this.session.append("tool/result", {
        ...tool.data, message: { ...message, content: [...message.content, block(message.id, observation)] },
      }, replacement(tool.seq))
      this.active = { seq: replaced.seq, original: tool }
      return messages
    }

    // 非游戏工具也会触发下一次决策。单独加入提醒，避免改写外部工具的输出与来源。
    const reuse = last?.source.kind === "user"
    const original = reuse ? last : createUserMessage({
      source: { kind: "gymcraft" }, content: [{ type: "text", text: "[GymCraft]" }],
    })
    const decorated = { ...original, content: [...original.content, block(original.id, observation)] }
    this.pending = { original, id: original.id }
    return [...(reuse ? messages.slice(0, -1) : messages), decorated]
  }

  /** 响应已提交时还原输入。若压缩已经替换节点，不复活旧内容。 */
  restore(): void {
    this.pending = undefined
    if (!this.active) return
    const { seq, original } = this.active
    if (this.session.surface.nodes.includes(seq)) {
      if ("role" in original) this.session.append("user/message", original, replacement(seq))
      else this.session.append("tool/result", original.data, replacement(seq))
    }
    this.active = undefined
  }
}

/** 在临时块中加入宿主生成的消息 ID，恢复时能区分用户原文和插件附加内容。 */
function block(id: string, observation: string) {
  return { type: "text" as const, text: prefix(id) + observation + "\n</gymcraft-observation>" }
}

/** 返回与本条消息身份绑定的开头。 */
function prefix(id: string): string {
  return "\n<gymcraft-observation message=" + JSON.stringify(id) + ">\n"
}

/** 恢复意外退出前未清理的观测。只识别附在已有内容末尾、身份匹配的单独文本块。 */
export async function recoverObservation(session: Session): Promise<void> {
  const pending = new Set<string>()
  for (const message of session.deriveMessages()) {
    if (message.role !== "user" && message.role !== "tool") continue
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
      session.append("user/message", { ...event.data, content: event.data.content.slice(0, -1) }, replacement(seq))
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
  /** 标记仅用于携带临时状态的插件上下文。 */
  interface MessageSourceMap {
    gymcraft: { kind: "gymcraft" }
  }
}
