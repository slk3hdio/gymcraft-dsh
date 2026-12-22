# GymCraft DSH

在 DeepSeek Harness 中通过四个管理工具和一个运行期动作工具操作已有的 GymCraft 环境。DSH 负责选模型、工具循环和上下文管理。插件沿用宿主的其他工具和权限策略，无需更换模型连接或启动 Python 进程。

## 安装

当前适配 DSH `0.3.0-rc.4`，Node.js `^24.22.3 || >=26.13.1`，GymCraft 协议 v2。使用支持侧边栏面板和原生工具的 DSH 配置。按 [DSH 组合包说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/user/develop/basic/publish.zh.md) 使用以下命令安装并启动。请将包路径替换为实际绝对路径，示例使用内置 `web`，也可将两处 `web` 换成现有交互式 profile 的名字。

```sh
dsh plugin --profile web add D:/projects/minecraft/gymcraft-dsh/gymcraft-dsh-0.1.12.tgz
dsh --profile web
```

安装时 DSH 会在 profile 目录调用 pnpm 下载依赖。包内已编入 `gymcraft-llm` 公共包、GymCraft TypeScript SDK 和内联 Nunjucks 模板，运行时无需相邻源码仓库。

## 全局配置

在 DSH 的「插件 → 已安装 → gymcraft-dsh」详情页设置所有工作区共用的默认服务地址、默认任务和运行参数，点击「保存」。本机默认地址为 `localhost:50051`。实体 UUID 不属于全局配置，改在当前会话的右侧 GymCraft 工具 Tab 中选择。「恢复默认」指恢复下面列出的全局内置默认值。

界面直接显示并保存完整默认值：

| 配置 | 默认值 |
| --- | --- |
| 服务地址 | `localhost:50051` |
| 默认任务 | `Beat the game.` |
| 随机种子 | 不指定，随机生成 |
| 禁用原版 AI | 关闭 |
| 每步动作上限 | `9`；`0` 或负数表示不限制 |
| 回合步数上限 | 不统一指定；parkour=`256`、iron_mining=`128`、mining=`512`、warden=`256`，其他环境忽略 |
| 默认 / 最长动作超时 | `10` / `60` 秒 |
| 非法动作重试次数 | `3` |
| 观测小数位数 | `2` |
| 工具历史反馈字段 | 动作结果、聊天、受伤记录 |

内置组件参数已按服务端 `applyOptions()` 覆盖全部 15 个组件、21 个可 reset 修改的键，不包括 space spec、动作负载、观测输出和 `swing_interval_ticks` / `scan_bounds` 等不可通过 options 修改的字段。默认值取自组件类初始值：

| 组件 | 参数与默认值 |
| --- | --- |
| `move_to` / `swim_to` | `speed=1.0` |
| `break_block` / `set_block` | `reach_distance=4.5` |
| `pick_up_item` | `pickup_reach=1.5`、`speed=1.0` |
| `use_item` | `block_reach_distance=4.5`、`entity_reach_distance=3.0` |
| `look_at` | `description_max_lines=8` |
| `respawn` | `keep_inventory=true` |
| `nearby_blocks` / `interesting_blocks` | `max_blocks=128`、`max_visited=256` |
| `nearby_entities` / `nearby_items` | `radius=16`、`max_entities/max_items=512` |
| `world` | `structure_chunk_radius=4` |
| `chat` / `health_log` | `max_messages/max_records=16` |

具体环境构造器可以覆盖这些初始值，例如 general 的 `nearby_blocks.max_blocks=32`、parkour 为 `64`，iron_mining 和 mining 的 `pickup_reach=2.0`。当前 RPC 不提供组件 options schema 或当前值查询，因此插件以组件类默认值作为内置回退；组件参数跨 reset 持久，未指定的键保持当前值。

界面设置保存在当前 DSH profile，影响该 profile 下的所有项目。启动时按字段依次取本次任务、工作目录下的 TOML 和界面设置，项目文件与组件参数均优先于同名 profile 设置。点击「恢复默认」会填入以上值并清除额外组件设置，但仍需点击「保存」才会生效；如果已保存的配置本来就是内置默认值，则只提示无需保存。手动改回原值不会显示未保存状态。保存不会改写项目文件、连接服务器或干扰正在进行的游戏。新设置在下次启动时生效；服务端可能跨 reset 保留组件参数。

## 右侧会话环境面板

在当前会话的右侧工具页选择「GymCraft 环境」；如果首页没有固定卡片，可从「更多工具」打开。面板由宿主直接绑定当前会话，不再提供会话下拉框。打开后自动读取该会话工作区的配置并调用 `ListEnvironments` 检测服务地址下的环境。下拉框显示环境类型、实体 UUID 和占用状态，已占用项不可选择。只有一个空闲环境时会自动选中；选择记录仅保存在浏览器中，不写入 TOML。

状态卡片显示连接状态、步数和当前实体。填写「本次任务」并选择实体后，点击「启动并重置」。留空时使用工作区的默认任务。目标会话必须已经在 DSH 中打开，且 Agent 处于空闲状态。点击「停止」会撤下动作工具，等待在途动作并释放连接，不会额外 reset。回合自然结束后也需先停止，才能再次启动。模型主动结束回答不会关闭环境，直接发消息即可继续。

**启动会执行一次 reset，恢复环境基线。** 插件加载、打开历史会话、查询状态均不会连接游戏；打开面板或点击「刷新」只会查询环境列表。连接仅属于启动它的 Agent，进程重启后不会自动恢复。

### 工作区配置

面板下方显示与全局设置相同的字段。首次读取或某个字段未在项目中显式设置时，使用当前全局值。点击「保存」只把显式覆盖写入当前工作目录的 `.gymcraft/environment.toml` 和 `.gymcraft/llm.toml`，不会写入实体 UUID。清空字段会删除对应覆盖并恢复全局继承；「跟随全局」会移除所有工作区覆盖并使用当前全局值。顶层未建模字段会保留。

未知或第三方组件参数也按原始 `componentId` 和参数键显示并允许编辑：字符串、数字、布尔值使用对应控件，数组和对象使用 JSON 编辑器。原始命名空间不会被改写，普通保存不会过滤未知项；跟随全局会删除这些工作区覆盖。服务端仍会校验组件是否已装配、参数键和值类型是否受支持，未知或非法项可能导致 reset 失败，插件不会为了让启动成功而静默丢弃它们。JSON 语法无效时原始输入和错误提示会保留，整表保存会被禁用；修正、撤销修改或跟随全局后才能保存。

保存使用文件版本检查；如果读取后文件被外部修改，插件会拒绝覆盖并保留当前草稿，需先复制要保留的内容、撤销草稿并刷新，再重新合并。存在未保存草稿时不能刷新；切换或隐藏 Tab 会保留草稿和运行状态，不可见时暂停状态轮询。保存后自动重新检测环境；如果服务地址改变，旧实体会失效，不能用于新地址。工作区配置在下次启动时读取，不会重置正在运行的游戏。

`environment.toml` 支持 SDK 的 `[reset]` 和 `[reset.options.components.*]` 配置。模型启动可读取 `environment.entity_uuid`，面板选择与保存仍使用本次选择且不写入该字段：

```toml
[environment]
address = "127.0.0.1:50051"

[reset.options]
disable_vanilla_ai = true
```

## 模型管理工具与授权

`gymcraft_list_environments`、`gymcraft_status`、`gymcraft_start` 和 `gymcraft_stop` 从插件加载起可用，停止后仍保留。模型启动时可通过 `entity_uuid` 指定目标，否则读取 `.gymcraft/environment.toml` 的 `environment.entity_uuid`；缺失时先列举再指定，不会自动选择空闲实体。面板保存仍不写入实体字段。

启动与停止分别通过 DSH 用户审批服务申请一次性授权。启动确认展示地址、完整 UUID、任务和 reset 影响；停止确认展示当前实体与步数。GymCraft 审批统一由当前会话面板处理，点击「允许本次」才返回 `allowed-once`；其他自动应答器不能放行。拒绝、取消、超时或审批服务不可用均不产生启停副作用。模型启动直接返回工具结果并沿用当前工具循环，面板启动才提交一次任务。

## 动作与观测

运行期间新增 `gymcraft_execute_action`，终局或停止后撤下，四个管理工具不受影响。其 `actions` 字符串每行一个命令，工具说明根据 Connect 返回的动作空间生成。示例要求环境同时支持跳跃和等待。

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

源代码构建使用相邻的 `../gymcraft-llm/packages/typescript` 和 `../withme/src/main/typescript`。先在 SDK 目录执行 `npm ci` 和 `npm run build`，再在公共包目录执行 `npm ci` 和 `npm run build`，最后回到本仓库执行以下命令。公共包锁定 SDK 提交 `9fe0e9feebd156aa1b653d63e01232fe040bbe91` 与协议 v2。

```sh
npm ci
npm test
npm pack
```

- `src/llm/index.ts` 保留旧入口并转发 `gymcraft-llm`；动作声明、DSL、空间校验、渲染和 J2 模板均在公共包维护。
- `src/client.tsx` 提供全局配置页和当前会话的右侧环境 Tab，`src/settings.ts` 保留 Schemastery 设置架构。
- `src/index.ts` 接入 DSH Remote 服务和生命周期，`src/service.ts` 定义面板操作，`src/workspace.ts` 负责带版本检查的 TOML 读写。
- `src/game.ts` 包装公共 `SessionController` 并注册管理工具，`src/observation.ts` 管理 DSH notice、折叠投影与异常恢复。
- `tests/python-*.json` 保存 Python 端基准。测试比较动作 protobuf 字节和三种渲染文本，并用 DSH Agent Loop 测试套件、脚本模型和本地模拟 gRPC 服务验证会话行为。运行测试无需模型密钥或 Minecraft 服务器。

## 发布

- 推送到 `main` 或提交 PR 时，[CI 工作流](.github/workflows/ci.yml) 会把相邻的 `slk3hdio/gymcraft` 与 `slk3hdio/gymcraft-llm` 检出到 `deps/` 并链接成锁文件期望的同级目录，在 Node.js 24 下构建两个本地依赖后执行 `npm ci` 与 `npm test`。
- 发布时先更新 `package.json` 的 `version` 并提交，再推送同名标签：`git tag v0.1.13 && git push origin v0.1.13`。[Release 工作流](.github/workflows/release.yml) 校验 tag 与 `package.json` 版本一致后重新测试、打包，发布到 npm，并创建附带 `.tgz` 与 `SHA256SUMS.txt` 的 GitHub Release。
- npm 发布默认使用 OIDC Trusted Publishing，仓库无需长期 token（npmjs.com 已登记仓库 `slk3hdio/gymcraft-dsh`、workflow `release.yml`）；若仓库设置了 `NPM_TOKEN` secret 则优先使用它，仅用于首次引导发布。注意：npmjs.com 上的 Trusted Publisher 必须勾选 **Allow npm publish**（默认只有 `npm stage publish` 权限，直接发布会报 403）；全新包首次发布会先显示 `0.0.0-stage` 占位版本，待 npm 自动校验完成后正式版本才可见。

