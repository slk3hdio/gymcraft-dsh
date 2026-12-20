# GymCraft DSH

在 DeepSeek Harness 中用一个原生工具操作已有的 GymCraft 环境。DSH 负责选模型、工具循环和上下文管理。插件沿用宿主的其他工具和权限策略，无需更换模型连接或启动 Python 进程。

## 安装

当前适配 DSH `0.3.0-rc.4`，Node.js `^24.22.3 || >=26.13.1`，GymCraft 协议 v2。使用支持交互命令和原生工具的 DSH 配置。按 [DSH 组合包说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/user/develop/basic/publish.zh.md) 使用以下命令安装并启动。请将包路径替换为实际绝对路径，示例使用内置 `web`，也可将两处 `web` 换成现有交互式 profile 的名字。

```sh
dsh plugin --profile web add D:/projects/minecraft/gymcraft-dsh/gymcraft-dsh-0.1.0.tgz
dsh --profile web
```

安装时 DSH 会在 profile 目录调用 pnpm 下载依赖。包内已编入 GymCraft TypeScript SDK 并带有 Nunjucks 模板，运行时无需相邻的 GymCraft 源码。

## 开始一局

如果之前把 `environment.toml` 和 `llm.toml` 放在工作目录根部，请将已有配置移入 `.gymcraft/`。插件只读取新路径。

先在游戏内创建或挂载环境，再在 DSH 会话工作目录下准备 `.gymcraft/environment.toml`。首次启动时若文件缺失，插件会创建目录和配置模板，填写实体 UUID 后再启动。将示例 UUID 换成受控实体的 UUID。支持 SDK 的 `[reset]` 和 `[reset.options.components.*]` 配置。

```toml
[environment]
address = "127.0.0.1:50051"
entity_uuid = "00000000-0000-0000-0000-000000000000"

[reset.options]
disable_vanilla_ai = true
```

**启动会执行一次 reset，恢复环境基线。** 确认目标后，在空闲的 DSH 会话里输入以下命令。

```text
/gymcraft start 收集木头，取得一块原木后汇报
```

- `/gymcraft status` 查看实体、步数和回合状态。
- 模型可以主动结束当前回答。回合仍在进行时，直接发消息即可继续，无需再次启动。
- `/gymcraft stop` 撤下工具，等待在途动作并释放连接。不会额外 reset。即使回合已经终止，重新启动前也要先 stop。
- 插件加载、打开历史会话、查询状态均不会连接游戏。连接仅属于启动它的 Agent，进程重启后不会自动恢复。

## 动作与观测

模型只得到一个新增工具 `gymcraft_execute_action`。其 `actions` 字符串每行一个命令，工具说明根据 Connect 返回的动作空间生成。示例要求环境同时支持跳跃和等待。

```json
{"actions":"/timeout 8\n/jump\n/noop"}
```

每批只提交一次 Step，批内顺序执行，共用超时。菜单移动沿用 Python 合并规则。语法错误整批拒绝并返回纠正提示，连续错误超过重试额度时撤下工具。RPC 执行结果不明时不会自动重试。收到 terminated 或 truncated 时停止接受新动作，保留最终观测供模型总结。

| 内容 | 在模型请求中的位置 |
| --- | --- |
| reset 首帧 | 启动任务末尾的一次完整观测 |
| 动作结果、聊天、生命记录 | 普通工具结果，随对话历史保留 |
| 自身、世界、附近实体与方块、关注方块、掉落物、菜单 | 每次决策仅附加最近一次 reset 或 step 的状态 |
| reward、info、终止标志 | 不拼入观测文本 |

在 `agent/pre-step` 中，插件优先将状态附到最新用户消息或本插件的工具结果。若最后一条来自其他工具，则追加一条独立的临时提示，保留外部工具原文。助手回复提交后通过 [DSH 会话投影](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/core/session-store/README.zh.md) 恢复原文。独立提示会留下简短的 `[GymCraft]` 标记。不会用额外的动作刷新状态。

“仅最新”针对正常循环的模型输入。DSH 追加式事件日志仍可保存曾经附加的观测，如果进程意外退出，恢复会话时会依据消息 ID 清理仍可识别的临时观测块。模型自行复述的内容和宿主生成的压缩摘要也不受插件控制。游戏中的聊天、名称和物品描述来自环境，请保留合适的宿主工具审批策略。

## 可选配置

可在会话工作目录下提供 `.gymcraft/llm.toml`。命令行任务优先于文件中的任务。模型配置、API 密钥及历史长度由 DSH 管理，插件忽略 Python 示例的 `[completions]` 和 `history_turns`。

```toml
task = "收集木头"
default_timeout_seconds = 10
max_timeout_seconds = 60
max_invalid_retries = 2

[render]
float_precision = 2
feedback_fields = ["last_actions", "gymcraft:chat", "gymcraft:health_log"]
```

## 本地开发

源代码构建使用相邻的 `../withme/src/main/typescript`，需要包含 `loadEnvironmentConfig` 的 SDK。先在该 SDK 目录执行 `npm ci` 和 `npm run build`，再回到本仓库执行以下命令。

```sh
npm ci
npm test
npm pack
```

- `src/llm/` 包含独立的动作声明、DSL 解析、空间校验、渲染和 Jinja2 移植模板，不引用 DSH。扩充命令时同步更新对应测试基准。
- `src/index.ts` 接入 DSH 命令和生命周期，`src/game.ts` 管理连接和串行动作，`src/observation.ts` 管理模型可见的临时观测。
- `tests/python-*.json` 保存 Python 端基准。测试比较动作 protobuf 字节和三种渲染文本，并用 DSH Agent Loop 测试套件、脚本模型和本地模拟 gRPC 服务验证会话行为。运行测试无需模型密钥或 Minecraft 服务器。
