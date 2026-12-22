import { createTypertRemoteInfo } from "@deepseek-ai/dsh-typert-protocol/remote-info"
import type { TypertRemoteCodecSpec, TypertRemoteParameterSpec, TypertRemoteSpec } from "@deepseek-ai/dsh-typert-protocol"
import { z } from "zod"

/** 生成延迟创建的客户端编解码器；宿主仍在业务边界校验所有输入。 */
function codec(name: string, create: () => z.ZodType = () => z.any()): TypertRemoteCodecSpec {
  return { mode: "strict", typeSymbol: "gymcraft-dsh#" + name, create }
}

/** 创建一个普通 JSON 参数，严格模式与普通模式共享相同的运行时检查。 */
function parameter(name: string, create?: () => z.ZodType): TypertRemoteParameterSpec {
  const value = codec(name, create)
  return { name, source: "json", codec: value, strictCodec: value }
}

const sessionId = () => parameter("sessionId", () => z.string())
const result = () => codec("result")

/** 与 Host Remote 方法一一对应的轻量描述，避免客户端依赖斜杠命令。 */
const spec = {
  package: "gymcraft-dsh",
  methods: {
    "gymcraft/status": {
      service: "gymcraft", invocation: { kind: "direct" }, parameters: [sessionId()], result: result(),
    },
    "gymcraft/environments": {
      service: "gymcraft", invocation: { kind: "direct" }, parameters: [sessionId()], result: result(),
      cancellation: { parameter: "signal" },
    },
    "gymcraft/workspace": {
      service: "gymcraft", invocation: { kind: "direct" }, parameters: [sessionId()], result: result(),
    },
    "gymcraft/saveWorkspace": {
      service: "gymcraft", invocation: { kind: "direct" },
      parameters: [sessionId(), parameter("request")], result: result(),
    },
    "gymcraft/start": {
      service: "gymcraft", invocation: { kind: "direct" },
      parameters: [sessionId(), parameter("request")], result: result(), cancellation: { parameter: "signal" },
    },
    "gymcraft/stop": {
      service: "gymcraft", invocation: { kind: "direct" }, parameters: [sessionId()], result: result(),
    },
    "gymcraft/approve": {
      service: "gymcraft", invocation: { kind: "direct" },
      parameters: [sessionId(), parameter("request")], result: result(),
    },
  },
} satisfies TypertRemoteSpec

/** 可挂载到当前 Client Context 的 GymCraft Remote 描述。 */
export const gymcraftRemote = createTypertRemoteInfo(spec, z)

/** 面板可调用的操作名。 */
export type RemoteOperation = keyof typeof spec.methods
