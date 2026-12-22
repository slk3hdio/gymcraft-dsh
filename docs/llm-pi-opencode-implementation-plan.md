# GymCraft LLM 独立包与 Pi、OpenCode 2 插件实现计划

**建议顺序**　先提取 `gymcraft-llm`，用现有 DSH 插件验证行为兼容，再交付 Pi，最后交付 OpenCode 2。两个新宿主可以在公共接口稳定后独立开发。

**交付目标**　用户可亲自操作，也可让模型查询环境、申请启动或停止游戏。每次启停都需要用户授权。启动后由宿主的原生工具循环决定何时调用动作、何时结束回答。保留宿主已有工具、权限审批和模型连接。运行时使用 TypeScript 编译产物和 GymCraft gRPC 客户端，无需 Python、模型代理或额外常驻进程。

## 1. 范围与基线

| 仓库 | 职责 | 本次交付 |
| --- | --- | --- |
| `withme` | 模组、协议和基础 SDK | 继续使用 `src/main/typescript`，不放入 LLM 逻辑 |
| `gymcraft-llm` | 宿主无关的 GymCraft 交互 | 新建独立仓库，提供 TypeScript 类型、ESM 包、测试基准 |
| `gymcraft-dsh` | DSH 适配 | 迁移到公共包，保留设置页、会话面板、折叠观测与轨迹 |
| `gymcraft-pi` | Pi 扩展 | 新建独立仓库，提供命令、动作工具和临时观测 |
| `gymcraft-opencode` | OpenCode 2 服务端插件 | 新建独立仓库，提供同等游戏能力，按会话隔离 |

五个仓库在开发机上可放在同一个父目录。用户安装插件时无需检出相邻仓库。首版 Pi 和 OpenCode 提供命令与模型工具，并通过 TOML 读取配置，图形设置页、历史轨迹查看器及 OpenCode 1 兼容留待后续评估。

设计基于 DSH 插件当前 `0.1.12` 工作树、GymCraft TS SDK `1.3.3` 和协议 v2。Pi 按 `@earendil-works/pi-coding-agent@1.10.0` 验证，OpenCode 按 `@opencode/plugin@2.6.6` 验证。OpenCode 1 的 [消息转换钩子也参与摘要生成](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/session/compaction.ts#L346-L354)，不能直接套用本文的 OpenCode 2 方案。

## 2. 三个宿主共用的交互约定

### 2.1 用户操作、模型工具与配置

DSH 保留会话面板，Pi 与 OpenCode 各注册一个 `/gymcraft` 命令。三个宿主都向模型提供以下四个管理工具，以及运行期间的动作工具。手动入口与模型工具复用同一套会话操作，调用来源由宿主提供。

| 用户命令 | 模型工具与参数 | 用户授权 | 操作与返回值 |
| --- | --- | --- | --- |
| `/gymcraft list` | `gymcraft_list_environments()` | 无需额外确认 | 仅对配置地址调用 ListEnvironments，返回环境类型、实体 UUID 和占用状态 |
| `/gymcraft status` | `gymcraft_status()` | 无需额外确认 | 读取当前会话的阶段、实体、步数和结束原因，不发 RPC |
| `/gymcraft start [--entity <UUID>] [任务]` | `gymcraft_start({ entity_uuid?, task? })` | 每次确认 | 授权后执行一次 Connect 和一次 Reset，返回实体、实际任务与启动结果 |
| `/gymcraft stop` | `gymcraft_stop()` | 每次确认 | 仅关闭当前会话的游戏，等待在途动作后调用 CloseSession，返回停止结果，不 reset |
| 游戏内动作 | `gymcraft_execute_action({ actions })` | 无需逐批额外确认 | 仅在运行中接受动作。调用 Step，返回即时反馈 |

四个管理工具从插件加载起可用，停止后仍保留。所有工具继续遵守宿主自身的权限策略。模型不能指定服务地址、工作区、目标会话、reset 配置或授权结果。配置修改仍由用户操作。

- 配置根目录取宿主提供的会话工作目录。解析 `.gymcraft/environment.toml` 和 `.gymcraft/llm.toml`，不回退到工作目录根部的同名文件。读取和列举不写配置。
- Pi 和 OpenCode 优先采用显式 `--entity`，其次读取 `environment.entity_uuid`。缺失时提示先列举再指定，不自动重置任意空闲实体。DSH 面板手动启动仍使用面板选择。模型调用时可通过 `entity_uuid` 提名目标，否则读取项目中配置的 UUID。缺失时返回可纠正的错误，提示先调用 `gymcraft_list_environments`。三个宿主均在授权前解析唯一目标。
- 任务按本次输入、项目 `task`、宿主默认任务、内置默认任务的顺序取值。其余设置按项目显式字段、宿主设置、共同默认值逐项合并。保留 `false`、`0`、空反馈列表、组件命名空间和第三方参数。模型密钥、`[completions]` 与历史长度由宿主管理。
- 以 DSH 当前有效默认值为兼容基线，包括动作超时 10 秒、最长 60 秒、非法动作重试 3 次。现有 `loadLLMConfig` 单独调用时的重试回退值为 2，迁移时保留低层 API 行为，由统一的会话配置解析器传入插件默认值。测试区分文件省略、显式设置和宿主覆盖。
- 启动和停止分别授权。已启动时拒绝第二次启动，切换实体必须先获准停止，再单独申请启动。回合自然结束自动禁止新动作，仍可查询状态及申请释放连接。

### 2.2 启停的一次性授权

1. **检查前置条件。** 只允许当前会话的主 Agent 发起管理操作。先验证状态和参数，再申请授权。未连接时停止直接返回“未连接”，重复启动返回“已启动”，都不弹窗或发送 RPC。
2. **展示本次影响。** 启动确认显示服务地址、完整 UUID、实际任务、关键 reset 选项和“将恢复环境基线”。停止确认显示当前实体、步数和“等待在途动作完成后断开，不恢复基线”。模型提供的参数只作为数据展示。
3. **等待用户选择。** 模型发起时必须通过宿主交互界面取得本次明确同意。手动斜杠命令也走确认流程。面板上已展示目标和影响的明确操作按钮可作为该次授权。聊天里的“同意”、模型参数、历史授权及宿主自动放行都不能代替本次确认。
4. **核对并执行一次。** 授权绑定宿主会话、操作、请求 ID、目标和配置快照，停止还绑定本局实例。等待期间保留原连接和阶段，同一会话只允许一个待确认的启停请求，拒绝并发冲突操作。执行前重新检查会话、局次、配置和取消信号。任一项变化即作废，迟到的批准不得操作新一局。重复投递同一个调用只返回已有结果。
5. **拒绝与取消。** 拒绝、超时、无交互界面、授权服务不可用或请求被取消时，返回明确原因或按宿主约定终止调用，不自动重试。拒绝启动时不得 Connect 或 Reset。拒绝停止时不得撤下动作工具、清除观测或断开。会话销毁和宿主退出时取消待授权请求并正常释放资源。
6. **沿用正在运行的工具循环。** 手动启动在 Agent 空闲时提交一次任务。模型发起的启动发生在工具执行期间，不能要求 Agent 空闲。批准后直接返回启动结果，由宿主自然进入下一次决策，禁止再发一条用户消息或启动嵌套循环。首帧仅在下一次模型请求中附加。同一回复中提前生成的动作不能借启动授权直接执行。

### 2.3 动作与观测

动作工具 `gymcraft_execute_action` 的参数为必填字符串 `actions`。工具说明根据 Connect 返回的动作空间生成，只展示当前支持的命令。示例要求环境支持跳跃与等待。

```json
{"actions":"/timeout 8\n/jump\n/noop"}
```

先校验整个 DSL 批次，保留命令顺序、重复动作和菜单移动合并规则。合法批次只发送一次 Step，共享超时。服务端仍负责最终校验。语法错误返回可纠正的提示，保持上一帧和步数不变。动作在游戏内失败时仍以真实观测为准。

| 时刻 | 进入普通对话历史 | 只在本次决策输入末尾可见 |
| --- | --- | --- |
| 启动后首次决策 | 手动入口的任务正文，或模型调用启动工具的结果 | `renderFull`，含首帧全部观测 |
| 游戏动作完成 | `renderFeedback`，默认含动作结果、聊天、生命记录 | `renderState`，只含最新状态位 |
| 调用其他工具或用户继续 | 宿主原始消息 | 复用最近一次观测，不额外发送 noop |
| 一条回复含多个游戏调用 | 各自独立的工具结果 | 所有调用完成后的最后一帧 |
| 环境终止或截断 | 最后一次工具反馈 | 终局状态供本次总结，空闲后移除 |

**注入规则**　Pi 和 OpenCode 仅编辑当前请求副本。最新消息是用户输入时追加文本块，是本工具的结果时只扩充对应结果的文本。若最后一项来自其他工具、包含多组工具结果或不能安全拼接，在所有工具结果之后追加一条仅本次请求可见的用户角色观测。保持原始工具调用与结果配对，禁止将其他工具输出标成游戏反馈。每次请求最多一个带明确边界的观测块。

首帧在实际携带该帧的请求收到有效助手应答后才切换为状态位，读取上下文不能消费首帧。请求重试沿用同一帧。模型主动结束回答时，仍在运行的游戏保持连接，用户直接发消息可以继续。禁止把 reward、info、terminated、truncated 拼入决策文本。保留工具说明中对游戏聊天、名称和物品文本的非可信数据提示。

“仅最新”约束插件注入的文本。模型自行复述、宿主请求调试日志和用户主动保存的内容另行处理。DSH 维持现有 notice 与会话投影机制，允许原始事件日志留存轨迹。Pi 与 OpenCode 默认不往持久化历史写入临时状态。

## 3. 公共包拆分

### 3.1 文件迁移清单

| 当前 DSH 实现 | 迁入 `gymcraft-llm` | 留在 DSH |
| --- | --- | --- |
| `src/llm/` | 动作声明、分词、解析、空间校验、渲染、TOML 加载和全部 J2 模板 | 旧导出路径的兼容转发 |
| `src/game.ts` | 连接、重置、批次串行、错误计数、状态快照、工具说明生成、关闭 | Agent 绑定、工具注册、任务提交、状态文案 |
| `src/observation.ts` | 从真实观测提取步数、tick、动作名、状态摘要所需数据，渲染三种文本 | notice、中文标题、callId 关联、中间帧归档、投影与异常恢复 |
| `src/settings.ts`、`src/options.ts` | 配置类型、默认值、逐字段合并、组件校验 | Schemastery、界面标签、表单字段和 profile 绑定 |
| `src/workspace.ts`、`src/client.tsx`、Remote 服务 | 复用公共配置读取与校验 | 工作区写入、版本冲突检测、设置页、环境面板及 RPC 协议 |
| `tests/llm.test.mjs`、`tests/python-*.json` | 动作编码和渲染基准、配置单测 | 旧入口导入测试与宿主集成测试 |

保持一个不引入文件系统、gRPC 和 Nunjucks 的 `gymcraft-llm/options` 入口，供 DSH 浏览器端使用。主入口只服务于宿主进程。公共包不得引用 Cordis、Pi、OpenCode、React 或任何模型客户端。

### 3.2 建议公开接口

| 接口 | 契约 |
| --- | --- |
| `ActionParser`、`ActionParseError`、`ObservationRenderer`、`loadLLMConfig` | 保留当前可独立调用的解析、渲染和配置 API |
| `resolveSettings(directory, overrides)` | 返回合并并校验后的环境、任务、渲染和超时配置快照 |
| `listEnvironments(address)` | 复用 SDK 查询，避免各插件分别依赖私有 SDK |
| `SessionController` | 汇合手动入口与模型工具，管理会话状态、请求去重和授权快照。由宿主注入一次性确认回调，缺失时拒绝启停。模型工具不能直接调用底层连接或关闭方法 |
| `GameSession.start(options, signal)` | 仅由控制器在授权后按已确认的配置、实体和任务连接并 reset。成功后提供工具说明和首帧，失败释放已打开的连接 |
| `game.execute(actions, signal)` | 返回 `{ feedback, frame?, ended }`。仅把 feedback 交给工具返回通道，frame 用于本次调用的轨迹与状态更新 |
| `game.snapshot()`、`game.currentFrame()` | 只读查询阶段、步数、当前实体和最近一帧。tick 用十进制字符串表示，避免 64 位精度损失 |
| `game.acknowledge(frameId)` | 仅确认对应帧已成功参与决策。迟到的确认不能消费新帧 |
| `game.close()` | 幂等关闭，拒绝新调用，等待在途 Step，释放环境 |

每帧包含局内序号、tick、状态文本、可选首帧全文和轨迹摘要所需的结构化字段。公共包仅保留最新帧，每次执行返回该步的独立快照。DSH 可以保存同一回复中的中间帧，Pi 和 OpenCode 不需要缓存整段历史。宿主会话 ID、工具 callId 与消息对象均留在适配层。

### 3.3 并发、终局与异常

1. 每个宿主会话维护独立的启动锁和游戏实例。进入启动中即拒绝第二次启动。停止或切换会话时取消待启动任务，迟到的连接只做清理，不再提交任务。
2. 每个游戏实例只允许一个在途 Step。排队动作在出队时重新检查实例、取消信号和结束状态。其他宿主工具仍按原策略执行。以宿主调用 ID 和本局编号识别重放，不能按 DSL 文本去重，同一动作允许合法重复。
3. 正常 Step 后清零非法输入计数。连续非法批次超过重试额度、环境终止或截断时立即禁止新动作，撤下工具，等用户停止后才能开新局。终局后已排队的调用也不得触达服务端。
4. 已发出的 Step 遇到取消时，不假定服务端已经取消。等待明确结果并更新状态。若 RPC 结果不明，则标记故障、清除旧帧、停止动作并提示用户检查环境，绝不自动重试或 reset。启动失败同样不自动补发 Reset。
5. 关闭前先禁止新动作，再等队列清空，最后释放连接和宿主订阅。会话销毁、插件卸载和显式停止共用同一关闭路径。游戏状态只存在于内存，恢复、分叉和新会话不继承可执行连接。

### 3.4 构建与分发

当前 SDK 的 `package.json` 标记为 `private: true`。第一阶段沿用构建时打入 SDK 的方式，不要求先发布基础 SDK，也不让用户安装本地 `file:../withme/...` 依赖。

- 公共包构建时锁定 SDK 提交与协议版本，CI 并列检出两个仓库，先生成 SDK 产物。运行代码由 esbuild 打入 SDK，类型声明一起打包或内联所需 SDK 类型。使用独立 TypeScript 消费项目检查声明，确保不存在无法解析的 `gymcraft` 或生成目录引用。
- 源码仍以 J2 文件为准。建议构建时生成模板名到源文本的映射，由 Nunjucks 编译并缓存。这样插件再次打包后不会因 `import.meta.url` 改变而找不到模板。切换前后用同一观测基准逐字符比较。
- 初期以 `npm pack` 生成带版本的公共包，在三端构建期使用同一制品并将其编入插件，显式声明仍需外置的 gRPC、protobuf、Nunjucks、TOML 运行库。宿主 SDK 交给宿主提供。锁文件、制品校验值和 CI 构建说明一起维护。
- 正式发布公共包后，可改为普通的版本化 npm 依赖。每种分发方式均要在没有相邻仓库、没有 Python、没有开发依赖的空目录验证实际安装包。检查包内容不含本地 TOML、密钥和调试记录。

## 4. 宿主适配

### 4.1 DSH 迁移

1. 在当前工作树记录测试基线。先将 `src/llm/index.ts` 改为公共包转发，保留已导出的 `./dist/llm.js`。公共包测试通过后再移除重复实现和模板复制步骤。
2. 让 `src/game.ts` 包装 `GameSession`。把每次执行返回的帧和 DSH 的 callId 一起交给 `ObservationOverlay`。在助手消息成功提交时确认首帧，继续在 `agent/pre-step` 附加独立 notice。
3. 保留 `src/index.ts` 的会话绑定、面板启停和异常恢复。保留设置保存时的版本校验、第三方组件字段、用户草稿和地址切换校验。复查浏览器构建产物没有引入服务端依赖。
4. 为当前会话的 Agent 注册四个管理工具。将动作工具的注册和撤销与管理工具分开。模型启停通过 [DSH 用户审批服务](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/interaction/user-approval/README.zh.md) 的 `ctx.approval.request` 传入 agent、toolName、callId、reason 和 signal。只有可信的人机交互应答器返回 `allowed-once` 才执行。若部署允许自动应答且无法验证用户点击，改由当前会话面板确认，无法确认则拒绝。模型启动路径跳过面板的空闲检查和 `agent.followup`，保留启动锁。
5. 跑完现有循环、面板、设置和工作区测试。对比迁移前后的模型请求、工具结果、实际 Reset 参数和逐步轨迹，确认没有回归后再开始切换另外两个插件。

### 4.2 Pi

使用 [Pi 扩展 API](https://docs.pi.dev/latest/extensions) 和 [Pi 包清单](https://docs.pi.dev/latest/packages)。在 `package.json` 的 `pi.extensions` 中声明编译入口，开发时用 `pi -e`，验收时用 `pi install` 加载实际插件目录或已发布包。

| 接入点 | 实现 |
| --- | --- |
| `pi.registerCommand("gymcraft", …)` | 从 `ctx.cwd` 读取配置。手动启动用 `ctx.isIdle()` 检查空闲，获准启动后调用 `pi.sendUserMessage(task)` 开始第一轮。手动列举和状态走界面通知 |
| `pi.registerTool` | 使用 TypeBox 声明五个工具的参数。管理工具默认启用，仅动作工具设置 `defaultActive: false`。启停与动作采用 `executionMode: "sequential"`。启动后按动作空间刷新说明。模型调用直接返回相应的操作结果或动作反馈，`details` 不放常驻观测 |
| `ctx.ui.confirm` | 先检查 `ctx.hasUI`，请求时传入明确的操作说明、超时和取消信号。仅返回 `true` 时执行。模型调用 `gymcraft_start` 不再调用 `pi.sendUserMessage` |
| `pi.getActiveTools()`、`pi.setActiveTools()` | 每次读取当前工具集，仅增删 `gymcraft_execute_action`。停止时不恢复整份旧列表，避免覆盖其他扩展在游戏期间的变化 |
| `pi.on("context", …)` | 从当前游戏读取帧，修改消息副本并返回 `{ messages }`。其他工具续轮和用户续接走同一条路径 |
| `message_end`、`agent_settled` | 只在成功的助手消息结束时确认首帧。最终空闲时清理终局注入。自动重试或压缩可能发生在 `agent_end` 之后 |
| `session_shutdown` | 退出、重载或替换会话时关闭游戏。新实例默认未连接 |

Pi 的 [扩展执行器](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/extensions/runner.ts#L1244) 会复制消息，[Agent Loop](https://github.com/earendil-works/pi/blob/v1.10.0/packages/agent/src/agent-loop.ts#L371) 在转换模型输入前执行上下文处理。无需在每步调用 `sendUserMessage`。实测需覆盖在同一会话换一个动作空间重新启动，确认旧说明和旧执行器不会沿用。

### 4.3 OpenCode 2

按 [插件包结构](https://opencode.ai/docs/build/plugins/) 提供 `@opencode/plugin` 的服务端入口，使用 `Plugin.define`。首版通过项目插件目录或 `opencode.json` 的 `plugins` 加载。按插件实例与 `sessionID` 保存游戏，校验发起 Agent，禁止其他会话、子代理或后台任务复用连接。

| 接入点 | 实现 |
| --- | --- |
| `ctx.command.transform` | 注册 `gymcraft`。根据 `ctx.location.directory` 定位配置，启动前校验会话和实体。仅手动启动获准并成功后通过 `ctx.session.prompt` 提交任务，沿用用户选择的模型、Agent 与投递参数 |
| `ctx.tool.transform` | 注册四个管理工具与一个动作工具，输入为 JSON Schema，设置 `options.codemode: false`。从工具上下文读取 sessionID、调用 ID 与 signal。模型启动只返回工具结果，不重复提交 prompt |
| `ctx.session.form` | 遵守宿主权限检查。使用[会话表单](https://opencode.ai/docs/build/plugins/server/)展示启停影响，按 sessionID 和 formID 等待本次明确选择。仅接受用户选择“允许本次”，超时或取消时撤销待处理表单。不得由插件代答，也不能把权限规则的自动允许视为用户确认 |
| `ctx.session.hook("context", …)` | 只在本次请求中调整 `event.messages` 和动作工具说明。未启动或已终局时仅移除 `gymcraft_execute_action`，保留四个管理工具。非所属 Agent 不得控制本局。终局观测的附加独立于工具可用性 |
| `ctx.event.subscribe` | 核对步骤完成、执行失败、中断、空闲与会话删除事件的触发顺序。成功步骤确认首帧，终局空闲后不再注入。删除或归档会话时释放连接 |
| `setup` 返回的清理函数 | 停止事件订阅，关闭当前插件实例持有的所有游戏 |

[OpenCode 服务端钩子](https://opencode.ai/docs/build/plugins/server/) 将普通决策、压缩、标题和临时生成分开。只给 `context` 注入状态，避免使用会写入历史的 `prompt` 或 `experimental.step`。每个请求会保留一份工具定义快照，执行器仍需检查会话与结束状态。不要为游戏动作声明可安全重放。

**优先验证以下两个问题。** [命令执行器](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/plugin/src/promise/command.ts) 返回 `Promise<void>`，需要实测当前客户端如何展示 list、status 和 stop。若服务端命令缺少用户可见回执，随同一个包提供轻量 TUI 入口和 RPC 查询，禁止为显示状态额外唤醒模型。另按 [会话钩子定义](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/plugin/src/promise/session.ts) 验证中断与失败路径，不能只依赖实验性的 idle 钩子。

## 5. 分阶段交付与验收

| 阶段 | 可独立检查的交付物 | 完成条件 |
| --- | --- | --- |
| P0 基线 | 固定 SDK、DSH、Pi、OpenCode 版本，保存模拟环境与脚本模型的输入输出 | 记录现有 DSH 测试结果、实际配置和模型请求顺序，确认两个新宿主能加载最小插件，实测三个宿主中授权提示的展示、拒绝、超时与取消 |
| P1 公共包 | `gymcraft-llm` 首个可安装制品、类型声明、测试基准 | 21 类动作与 Python 的 protobuf 编码一致，三种观测文本逐字符一致，独立消费项目通过类型检查 |
| P2 DSH | 依赖公共包的 DSH 安装包 | 旧导出、设置页、面板、100 步循环、多调用轨迹和恢复测试通过 |
| P3 Pi | 可通过 Pi 包机制安装的扩展 | 在真实 Pi 循环中用脚本模型完成下表场景，检查会话记录 |
| P4 OpenCode 2 | 可安装的服务端插件及必要的命令回执界面 | 在真实 OpenCode 2 循环中完成同一组场景，额外验证压缩、标题、工具可见性和双会话 |
| P5 联调 | 三端版本矩阵、安装说明与回归报告 | 各端从空目录安装，再分别连接专用测试世界，验证真实 reset、动作、续接、终局与释放 |

### 共用验收场景

使用本地模拟 gRPC 服务记录 Connect、Reset、Step 和 CloseSession，按步生成独立标记 `STATE_n`、`FEEDBACK_n`、`SECRET_INFO`。测试适配器捕获宿主组装后的实际模型请求，同时检查持久化历史。测试替身只用于自动化测试。

| 场景 | 必须满足的断言 |
| --- | --- |
| 工具发现与查询 | 未连接时可调用四个管理工具，list 仅查询配置地址，status 无 RPC。运行中新增动作工具，停止后管理工具仍在，其他工具不受影响 |
| 启动授权 | 手动与模型两条路径分别验证。授权前 Connect 和 Reset 均为零，批准后各一次，任务只提交一次，首帧只在下一请求中出现。缺失 UUID 或重复启动不 reset |
| 停止授权 | 模型申请停止时保持原局。批准后等待在途 Step 并只关闭一次，不 reset。拒绝后可继续动作，步数和观测不因拒绝而改变 |
| 未获授权 | 分别模拟拒绝、超时、无 UI、自动放行、伪造确认参数和用户取消。启停均不得产生副作用，工具不得自行再次申请 |
| 竞争与重放 | 等待时切换实体、改地址、换会话或更换局次，原批准无效。重放调用不重复执行。启动与动作同批时不提前推进游戏 |
| 连续 100 步 | 关闭自动压缩的基准用例中，每次请求恰有一个最新状态，历史反馈按序保留，不含调试字段。另开压缩用例验证旧观测不会由插件重复注入 |
| 混合工具 | 在两个游戏调用之间执行读文件等普通工具。工具仍可调用，原文和调用 ID 完整，游戏步数不变 |
| 并发与重复 | 一条回复同时发出两次动作，按序执行、分别回馈。第一批终止时第二批不得发送。相同 DSL 的不同调用可正常重复 |
| 错误与恢复 | 非法 DSL 不发 Step。首次模型请求失败重试仍看见完整首帧。Step 断线不重试，停止与启动竞争不会遗留连接 |
| 终局与隔离 | 分别模拟 terminated、truncated、模型主动停下、切换会话和恢复历史。终局总结后普通消息无状态，未结束时续接不用 reset，另一会话无法操作该实体 |
| 安装与持久化 | Pi 与 OpenCode 的保存消息中没有插件注入的状态块。DSH 保留可回放轨迹并恢复投影。插件运行时不依赖相邻仓库 |

前期已用 Node.js 22.19.0 和 Bun 1.4.4 分别跑通模拟服务的 100 个双动作批次。这只覆盖 SDK、解析和渲染兼容性。P3、P4 的真实宿主循环和 P5 的 Minecraft 联调仍待执行。

**回退方式**　为各宿主锁定已验收的公共包版本并保留上一版插件制品。遇到兼容性问题时只回退受影响的插件，关闭当前会话后重新加载。首版不改 TOML 结构、不重写历史会话，回退不执行 reset。
