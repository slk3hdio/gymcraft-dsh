# GymCraft DSH

在 DeepSeek Harness 中用一个原生工具操作已有的 GymCraft 环境。DSH 负责选模型、工具循环和上下文管理。插件沿用宿主的其他工具和权限策略，无需更换模型连接或启动 Python 进程。

## 安装

当前适配 DSH `0.3.0-rc.4`，Node.js `^24.22.3 || >=26.13.1`，GymCraft 协议 v2。使用支持交互命令和原生工具的 DSH 配置。按 [DSH 组合包说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/user/develop/basic/publish.zh.md) 使用以下命令安装并启动。请将包路径替换为实际绝对路径，示例使用内置 `web`，也可将两处 `web` 换成现有交互式 profile 的名字。

```sh
dsh plugin --profile web add D:/projects/minecraft/gymcraft-dsh/gymcraft-dsh-0.1.3.tgz
dsh --profile web
```

安装时 DSH 会在 profile 目录调用 pnpm 下载依赖。包内已编入 GymCraft TypeScript SDK 并带有 Nunjucks 模板，运行时无需相邻的 GymCraft 源码。

## 插件配置

在游戏内创建或挂载环境，然后在 DSH 的「插件 → 已安装 → gymcraft-dsh」详情页填入服务地址、实体 UUID 和默认任务，点击「保存」。本机默认地址为 `localhost:50051`。配置好 UUID 后可以直接启动，无需创建 TOML 文件。

- **环境重置** 包含随机种子、禁用原版 AI、每步动作上限和任务环境支持的回合步数上限。
- **动作与观测** 包含批次默认超时、最长超时、非法动作重试次数、观测小数位数及反馈字段。勾选的字段随工具结果保留。开启自定义后全部取消勾选会将所有字段放到最新观测，关闭自定义则沿用文件设置。
- **组件参数** 包含动作距离和速度、复活保留物品、观测半径、条数等。只填写目标环境已装配的组件。服务端会跨 reset 保留组件参数，清空界面覆盖后若项目也没有设置该参数，服务端仍可能沿用上一次的值。

界面设置保存在当前 DSH profile，影响该 profile 下的所有项目。启动时按字段依次取命令中的任务、界面设置、工作目录下的 TOML 和默认值。组件按参数合并。留空或选择「沿用项目配置」可恢复单项继承，点击「全部沿用项目配置」后保存可清空全部覆盖。保存不会改写项目文件、连接服务器或干扰正在进行的游戏。新设置在下次 `/gymcraft start` 时生效。

## 开始一局

如果不同项目使用不同的实体，可在插件界面留空实体 UUID，在各会话工作目录下分别配置 `.gymcraft/environment.toml`。界面未配置 UUID 且文件缺失时，首次启动会创建配置模板。将示例 UUID 换成受控实体的 UUID。支持 SDK 的 `[reset]` 和 `[reset.options.components.*]` 配置。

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
| reset 首帧 | 任务正文之后的独立完整观测 |
| 动作结果、聊天、生命记录 | 普通工具结果，随对话历史保留 |
| 自身、世界、附近实体与方块、关注方块、掉落物、菜单 | 每次决策仅附加最近一次 reset 或 step 的状态 |
| reward、info、终止标志 | 不拼入观测文本 |

### 在聊天和轨迹里查看观测

聊天中，用户气泡只显示任务或后续输入。展开工作步骤，找到来源为 `gymcraft` 的上下文记录。折叠时可看到「第 1 步 · /jump · 完成 · 生命 18/20 · 坐标 -2, 75, 2 · Tick 120」，点击可查看观测正文。摘要只显示环境提供的字段，坐标为所在方块。超长文本受 DSH 聊天界面的展示上限约束。

在轨迹中搜索 `GymCraft` 或步号。每条观测的首行用于预览，打开详情查看状态。来源中记录游戏步号、游戏刻及对应的工具调用 ID。模型一次调用多个动作工具时，各批次分别留档，仅最后一帧进入下一次请求。其他工具、语法纠错和继续对话可能复用缓存，标记为「沿用」，不会额外推进游戏。

插件在 `agent/pre-step` 末尾加入原生 `notice` 消息。助手回复提交后，通过 [DSH 会话投影](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/core/session-store/README.zh.md) 将该通知替换为空区段，保留用于回放的原始记录。用户输入和工具结果原样保留。升级前已写入的聊天和轨迹仍按原格式显示。

“仅最新”针对正常循环的模型输入。DSH 追加式事件日志仍可保存曾经附加的观测，如果进程意外退出，恢复会话时会依据消息 ID 清理仍可识别的临时观测块。模型自行复述的内容和宿主生成的压缩摘要也不受插件控制。游戏中的聊天、名称和物品描述来自环境，请保留合适的宿主工具审批策略。

## 可选配置

可在会话工作目录下提供 `.gymcraft/llm.toml`。模型配置、API 密钥及历史长度由 DSH 管理，插件忽略 Python 示例的 `[completions]` 和 `history_turns`。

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
- `src/client.tsx` 提供插件配置页，`src/settings.ts` 合并配置页覆盖和项目文件。
- `src/index.ts` 接入 DSH 命令和生命周期，`src/game.ts` 管理连接和串行动作，`src/observation.ts` 管理模型可见的临时观测。
- `tests/python-*.json` 保存 Python 端基准。测试比较动作 protobuf 字节和三种渲染文本，并用 DSH Agent Loop 测试套件、脚本模型和本地模拟 gRPC 服务验证会话行为。运行测试无需模型密钥或 Minecraft 服务器。
