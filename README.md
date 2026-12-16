# dsh-orac

在 DeepSeek Harness 工作区直接新建 **DSH 原生会话、MiniMax Code 会话、VPS Codex 会话、Antigravity CLI 会话、Claude Code CLI 会话、OpenCode 会话或 Codex CLI 会话**（并可通过 `acpAgents` 扩展自定义 ACP Agent）。所有会话共用 DSH 的侧边栏、输入框、消息流、模型选择器（自动按当前助手隔离过滤）、停止按钮和审批体验，且新建或切换外接助手模型均不会改变 DSH 全局默认模型。MiniMax Code 还能把已有的本地对话同步到工作区。

## 它做什么

1. **同步 MiniMax Code 历史**。把 `mcode` 会话导入原工作目录对应的 DSH 工作区，保留标题、消息、思考过程和工具调用记录。
2. **继续 MiniMax Code 对话**。通过 `minimax-code` 把新消息发往同一会话。模型选择器里可以调整 MiniMax 模型和推理档位。
3. **新建 VPS Codex 会话**。在同一份 DSH 配置中启用 `dsh-codex-bridge`（VPS Codex）后，ORAC 可让远端 Codex 负责对话和工具调用。两个插件可分别安装或卸载。
4. **新建 Antigravity CLI 会话**。通过本机 `agy acp` 接入 Antigravity CLI，支持读取带推理档位的完整模型列表、独立会话绑定、重启后恢复原会话以及 DSH 单次工具审批。
5. **新建 Claude Code CLI 会话**。通过本机 `claude` 双向 `stream-json` 控制协议接入 Claude Code CLI，支持实时模型/档位发现、磁盘目录缓存、跨进程 `--resume` 恢复、执行模式切换（默认模式 / 规划模式 / 自动编辑 / 自动执行）、`can_use_tool` 单次审批、`AskUserQuestion` 交互与 Diff 预览。
6. **新建 Codex CLI 会话**。通过本机 `codex app-server --stdio` JSON-RPC 2.0 接入本机 Codex CLI，支持 `model/list` 模型与推理档位发现、磁盘目录缓存、跨进程 `thread/resume` 恢复、执行模式切换、命令/文件修改单次审批与 `requestUserInput` 交互。
7. **新建 OpenCode 会话**。通过本机 `opencode acp`（Agent Client Protocol v1）接入 OpenCode CLI，支持读取并缓存全部可用模型（如 `opencode-go/...`）及每个模型的推理档位、跨进程 `session/resume` 恢复、Build/Plan 模式切换、思考流与工具卡片实时展示以及 DSH 单次审批。

## 安装

```bash
# 0. 克隆到本机（路径随意，下面用 ~/.dsh/plugins/dsh-orac）
git clone https://github.com/weichuangxin420/dsh-orac ~/.dsh/plugins/dsh-orac

# 1. 链接到 DSH profile
cd ~/.dsh/profiles/desktop
node -e '
const fs=require("fs");const p="package.json";const d=JSON.parse(fs.readFileSync(p,"utf8"));
d.dependencies["dsh-orac"]="link:"+require("os").homedir()+"/.dsh/plugins/dsh-orac";
if(!d.dsh.profile.bundles.includes("dsh-orac"))d.dsh.profile.bundles.push("dsh-orac");
fs.writeFileSync(p,JSON.stringify(d,null,2)+"\n");'
npx pnpm@11.28.5 install

# 2. 重启 DSH
```

启动后插件会自动跑一次镜像；之后监听 `~/.minimax/v2/sessions`，在终端里聊完几秒内就会出现在 DSH 里（同时保留每 10 分钟的兜底同步）。

## 创建 Codex 会话

1. 在同一个 DSH Desktop 配置中启用带有 ORAC 接口的 [Codex 桥接插件](https://github.com/weichuangxin420/dsh-codex-bridge)。首次使用时，在独立的 Codex 面板成功连接一次 SSH 主机。已有保存的连接可以直接使用。
2. 点击工作区旁边的 **＋** 或 **新建会话**，检查工作区和 **Codex 连接**。有多条连接时，可以选择主机、执行方式和已保存的模型组合。主机已有模型目录时，卡片还会列出可选的**模型**和**推理档位**，选中的组合随创建会话一起生效，并各自独立保存在本地。
3. 点击 **Codex**，在 DSH 原生输入框里发消息。首次发送时才会建立 SSH 连接。点击 DSH 的停止按钮会中断当前 Codex 回合。

每个新会话在所选工作区单独创建 Codex 线程。重开时继续原线程，切换独立面板的主机不会改变已有会话。请从 ORAC 选择器创建会话，普通会话的模型菜单无法建立主机绑定。新建 Codex 会话不会改变 DSH 默认模型。

- Codex 使用所选连接的模型和推理档位（选择器里明确选定的模型与档位优先于连接保存的默认值）。工具执行目录始终来自当前 DSH 会话。需要确认的本机操作交给 DSH 单次审批，无法审批时拒绝。独立面板的自动批准和完全访问设置不会沿用。
- VPS Codex 底栏显示当前会话的工作目录。长路径保留末尾，悬浮可查看完整路径。窄窗口收起目录时可悬浮主机名查看。模型、推理档位和执行方式放在额度提示里。
- 右侧圆环显示已用上下文比例。优先保留 DSH 原生圆环，缺少原生读数时，使用 Bridge 返回的最近一次请求用量和上下文窗口大小。悬浮 Codex 圆环可查看具体 Token 数。没有有效读数时隐藏圆环。
- 支持文本、图片和文件附件。配套 Bridge 可单独发送最多 5 个不超过 128 KiB 的文本文件，文件内容不占用正文的 12,000 字符上限。较大的文件或二进制文件会附上文件信息和可用路径。旧版 Bridge 仍将文本附件并入正文。
- 输入框下方显示当前主机的 Codex 剩余额度。悬浮或用键盘聚焦可查看各周期的本地重置时间。同一主机上的会话共享最新读数。到期时仅通过已有连接刷新，离线时隐藏过期读数。实时推送不可用时，界面会在重置后短暂重试，也可以悬浮查看最新读数。
- 工具进度显示在 DSH 的思考区域，执行结果回到 Codex，DSH 不会再次执行同一工具。标题和压缩请求使用可用的 DSH 默认模型。
- **运行中插话**：Codex 回合运行中，用 DSH 的插话模式发送消息（设置 → 通用 →「繁忙时的发送行为」选「插话发送」，或忙时按 Cmd/Ctrl+Enter），消息会在下一个 step 边界由 Codex 的 `turn/steer` 注入同一个运行中的回合，并照常出现在对话记录里；该回合会分成插话前后两段 assistant 输出。回合已经结束、消息带图片或文件、或 Bridge 版本较旧时，消息改在回合结束后作为新回合发送；`rpc_timeout` 不会自动重发。需要 `dsh-codex-bridge` 0.11.0 或更高版本。
- 主机绑定保存在配置目录下的 `dsh-codex-bridge/orac/`。空闲五分钟后释放连接，下次发送时恢复原线程。远端线程已删除或工作区路径发生变化时，请新建会话。
- 没有启用桥接插件或尚未配置连接时，Codex 入口会给出提示。原生会话和 MiniMax Code 可继续使用。独立面板的历史会话不会自动导入。

## 创建 OpenCode 会话

1. 在本机安装 OpenCode v2.5 或更高版本（`opencode` 可执行文件），并在终端完成登录（`opencode auth login`）或导入 `opencode-go` 等凭据。可用 `opencode models` 确认模型列表；如果 `opencode` 不在常见 PATH 位置，可在配置中指定 `opencodeCommand`。
2. 点击工作区旁边的 **＋** 或 **新建会话**，在 **OpenCode** 卡片里选择**模型**和**推理档位**（可先点刷新更新模型目录）。默认模型为 OpenCode 当前默认模型，选择会各自独立保存在本地，不与其它助手互相覆盖。
3. 点击 **OpenCode**，在 DSH 原生输入框里发消息。首次发送时才会启动独立的 `opencode acp` 进程；点击 DSH 停止按钮会发送 `session/cancel` 中断当前回合。

模型目录来自 ACP `session/new` 返回的 `configOptions`，并逐个模型探测其可选推理档位后缓存在配置目录 `dsh-orac/opencode/catalog.json`；可在卡片上点刷新重新探测。模型、推理档位与 Build/Plan 模式在会话空闲时切换即时生效。会话绑定（原始 OpenCode 会话 ID、工作区与模式）保存在 `dsh-orac/opencode/` 下，空闲五分钟后先优雅 `session/close` 再回收子进程，再次发送时用原会话 ID `session/resume` 恢复。工具调用由 OpenCode 自身在本机执行，需要确认的操作通过 DSH 单次审批卡片选择允许一次或拒绝。暂不支持导入终端里已有的 OpenCode 会话。

## 创建 Antigravity CLI 会话

1. 在本机安装 Antigravity CLI（`agy`）并运行 `agy login` 完成登录；如果可执行文件不在常见 PATH 位置，可在配置中指定 `antigravityCommand`。
2. 点击工作区旁边的 **＋** 或 **新建会话**，选择工作区、**Antigravity 模型**以及对应的**推理档位**（如 `Low / Medium / High / XHigh`，均独立保存在本地，不与 MiniMax 互相覆盖）。也可点击卡片内的 **继续已有会话**，一键导入并续聊该工作区下在终端创建的 Antigravity 会话。
3. 点击 **Antigravity CLI**，在 DSH 原生输入框里发消息。首次发送时才启动该会话独立的 `agy acp` 进程，点击 DSH 停止按钮会发送 `session/cancel` 中断当前回合。
4. 在会话空闲时，点击输入框下方 Antigravity 旁的模式菜单，可选择默认模式、规划模式、自动编辑或自动执行。这里控制当前助手的工作模式，DSH 的权限在输入框内单独设置。

每个 Antigravity 会话在配置目录下的 `dsh-orac/antigravity/` 保存独立的会话 ID、工作区与模式绑定，模型目录持久化在 `catalog.json` 中以便重启后秒开可用；空闲五分钟后先优雅 `session/close` 再回收子进程；重启 DSH 或进程回收后再次发消息，会通过 `session/resume`（必要时回退到 `session/load`）恢复原会话，恢复失败时明确报错，不会静默创建新线程导致丢上下文。

- 支持文字、图片和文件附件转发（文本小附件自动内联，其它附件带路径/元数据引用）；思考内容流式进入 DSH 思考区，**工具调用与代码改动以独立的非可执行卡片和彩色 Unified Diff 呈现**（重启后仍可查看，点击文件路径直接打开右侧栏预览），DSH 不会重复执行工具。
- 需要确认的工具操作走 DSH 原生单次审批（仅允许单次授权 `allow_once`），审批面板直接展示工作目录、命令与彩色 Unified Diff 差异预览。
- 完整透传 `cacheReadTokens`、`totalTokens` 与上下文窗口容量；首轮推送 `session_info_update` 标题时自动写入会话标题，省去额外辅助模型调用；其它标题/压缩请求委派给可用的 DSH 默认模型。模型目录在内存与磁盘缓存 15 分钟，如遇未安装、未登录或拉取失败，点击 **重试** 会重新探测 CLI 并强制刷新。

## 继续本机终端对话

选择工作区，在 **Claude Code CLI**、**Codex CLI** 或 **Antigravity CLI** 卡片下点 **继续已有会话**，搜索标题、消息预览或会话 ID。再次导入同一工作区内已绑定的会话会打开原有 DSH 记录。导入会写入最近 400 轮，续聊使用原始会话 ID，恢复失败会显示错误。

Claude 从当前项目的 JSONL 记录读取用户与助手文本，支持 `CLAUDE_CONFIG_DIR`。本机 Codex 通过 `thread/list` 列出最近的终端线程（最多 200 条），优先读取前 12 条的最新消息，其他条目或旧版 CLI 使用线程摘要。选定后使用 `thread/read` 读取对话。两者都只回放对话文本，历史命令不会执行。VPS Codex 仍按主机绑定。

## 额度与活动记录

- VPS Codex 和本机 Codex CLI 在底栏显示剩余百分比。悬浮或键盘聚焦查看本地重置时间、最近读取时间和连接状态。剩余不超过 10% 时提示。点击可刷新，未提供额度时显示刷新按钮。VPS 只复用已有连接，离线时显示有效缓存。本机按需启动查询进程，不创建线程。
- Antigravity CLI 在模式菜单旁显示当前模型组的 5 小时和每周剩余额度。悬浮或用键盘聚焦可查看所有模型组、最近查询时间和 CLI 提供的重置时间（本地时间）。当前模型组尚未确定时，底栏只显示「额度」入口。点击可立即重新查询。
- 额度查询使用已登录的本机 `agy usage --json`。打开 Antigravity 会话、结束一轮对话或额度到期时自动检查。并发查询合并，结果在内存中短暂复用，不创建对话。若查询失败，可在终端运行该命令检查 CLI 版本和登录状态。
- 更新插件后若底栏显示「额度 · 需重启」，请等运行中的任务结束，完全退出 DSH Desktop（macOS 按 `⌘Q`）再打开。仅刷新窗口会保留旧版 Host。
- 外接助手回复中的本地文件链接（如 `file:///work/self-check.png`）可在回复结束后点击或按回车，在当前会话的 DSH 右侧栏预览。历史回复同样适用。文件须在当前会话可访问的位置。
- 展开进度栏或轮末工具卡可筛选失败或停止的调用，查看改动文件，复制命令和输出。连续三次及以上同名成功调用会分组。执行时列表自动跟随，手动上滚暂停，回到底部后恢复。
- 标题栏统计已完成操作的累计增删行数。同一处反复修改会重复计数。文件列表优先使用 Codex 返回的完整整轮补丁计算净改动，缺少该补丁时标为累计改动。
- 工具事件采用首帧快照和后续增量，断线重连后重新拉取快照。失去实时连接时，同一活跃会话共享轮询。命令、输出和差异正文按需加载。旧版客户端仍可读取完整快照。
- **设置 → 插件 → dsh-orac → 运行诊断** 可查看 CLI 和 Node.js 版本、最近失败的助手、缓存大小及桥接服务兼容性。建议搭配 VPS Codex 0.10.0。诊断只在点击时运行版本探测。

## 会话入口与 MiniMax Code 功能

- **输入框统计**。外接助手会话隐藏输入框下方的 DSH 轮次、速度、Token、缓存和费用统计，保留助手信息与模式控件。切回 DSH 原生会话后恢复显示，不影响费用记录和统计页面。
- **工具调用统计**。进度栏右侧显示本轮工具调用总数和已完成操作的增删行数。等待审批、拒绝、失败或停止的操作不计入改动行数。每个会话保留最近 40 轮的工具记录。每轮最近 80 次调用和仍在执行的操作保留详细预览，更早的已结束操作保留名称、状态和行数。
- **新建会话**。桌面端以双列卡片（窄窗口单列）选择七个内置助手或自定义 ACP Agent。工作区右侧的 ＋、新建会话行右侧的按钮和 ⌘N 都会打开同一个选择器。新建任意外接助手会话均按会话独立绑定，不改变 DSH 全局默认模型。
- **工具卡片、实时进度栏、Diff 预览与输入框状态栏**：通过 `/api/dsh-orac/events` SSE 实时推送，回合执行中会在输入框上方自动展示动态进度栏与实时 Diff；结束后收拢到轮次末尾的可折叠非可执行工具卡片中（点击文件路径打开右侧栏预览）；审批面板内置命令与彩色 Diff 预览；输入框底部状态栏展示当前外接助手信息（Codex 主机/模型、Antigravity / 自定义 ACP 模式切换、MiniMax 标识）。
- **扩展任意 ACP Agent**：在 `cordis.patch.yml` 的 `config.acpAgents` 中声明任意兼容 ACP v1 的 CLI（如 Claude Code ACP、Gemini CLI 等），即可零代码获得新建卡片、独立会话恢复、工具卡片、审批 Diff 与侧边栏标记。
- **区分标记**：MiniMax Code、Codex 和 Antigravity CLI 会话在侧边栏标题前各自显示专属图标标记（手工切换会话模型后会随当前路由自动更新）。
- **看会话**：打开工作区，MiniMax Code 里属于该目录的会话会作为普通会话出现（标题取自首条提问）。
- **继续对话**：直接点进去发消息。你看到的是 DSH 的原生对话界面，实际回答来自 MiniMax Code；思考过程显示在「思考」折叠块里，工具调用显示为工具卡片。
- **切模型**：会话顶部模型选择器里选 `MiniMax Code` 下的模型；推理档位（low/medium/high/xhigh/max）随模型给出。
- **手动同步**：让 Agent 调用 `minimax_sync` 工具，或在重启/10 分钟后自动进行。
- **看状态**：设置 → 插件 → dsh-orac 的详情页有一张只读卡片（每 5 秒自动刷新），显示插件版本、MiniMax Code / VPS Codex / Antigravity CLI / Claude Code CLI / Codex CLI / OpenCode 的可用状态（含连接数或已发现模型数）、会话目录、已镜像会话数、实时监听状态、上次同步结果和上次错误。
- **附件**：图片会按 ACP 的 image 块转给 MiniMax（问题文字不会被图片挤掉）；文件附件暂不支持，会在提示里说明。
- **选模型**：选择器里可以直接选 MiniMax 模型（例如 M4 需要单独额度）和 Antigravity 模型，两者各自记住上次的选择，互不覆盖。

## 配置（`cordis.patch.yml` 的 `config`）

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `command` | 自动探测 | `mcode` 可执行文件；默认先找 `~/.nvm/versions/node/*/bin/mcode`，再找 PATH |
| `antigravityCommand` | 自动探测 | `agy` 可执行文件；默认查找 `PATH`、`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` |
| `claudeCodeCommand` | 自动探测 | `claude` 可执行文件；默认查找 `PATH`、`~/.local/bin`、`~/.nvm/versions/node/*/bin`、`/opt/homebrew/bin`、`/usr/local/bin` |
| `codexCliCommand` | 自动探测 | `codex` 可执行文件；默认查找 `PATH`、`~/.local/bin`、`~/.nvm/versions/node/*/bin`、`/opt/homebrew/bin`、`/usr/local/bin` |
| `opencodeCommand` | 自动探测 | `opencode` 可执行文件；默认查找 `PATH`、`~/.local/bin`、`~/.nvm/versions/node/*/bin`、`/opt/homebrew/bin`、`/usr/local/bin` |
| `acpAgents` | `[]` | 自定义 ACP v1 Agent 列表，每项包含 `{ id, name, command, args?, description?, env? }` |
| `model` | MiniMax Code 当前默认模型 | 镜像会话绑定、且新建会话使用的模型 |
| `permissionMode` | `auto` | MiniMax Code 的工具权限模式：`default` / `auto` / `bypassPermissions` |
| `syncOnStart` | `true` | 启动时是否立刻镜像一次 |
| `syncIntervalMinutes` | `10` | 自动同步间隔，`0` 关闭 |
| `sessionStore` | `~/.minimax/v2/sessions` | MiniMax Code 的会话存档目录 |
| `toolActivity` | `off` | 工具痕迹要不要写进聊天流。`off`（默认）只进 ORAC 的工具卡片；`reasoning` 写进「思考」；`text` 写进正文 |

```yaml
- insert:
    - id: dsh-orac
      name: dsh-orac
      config:
        model: minimax/MiniMax-M3.1-Flash
        permissionMode: auto
        # 可选：接入任意兼容 ACP v1 的自定义 CLI
        # acpAgents:
        #   - id: claude-code
        #     name: Claude Code
        #     command: claude-code-acp
        #     args: []
```

## 实现要点

- **历史来源**：`mcode acp` 的 `session/load` 只回放用户消息，因此镜像读取 `~/.minimax/v2/sessions/<年>/<月>/<日>/<时间>-session_<base64(id)>/messages.jsonl`；这是 MiniMax Code 自己的完整存档（用户、助手、thinking、toolCall、toolResult）。
- **只追加**：DSH 会话日志是 append-only 的。镜像先数已有 `turn/start` 事件数，只把新的轮次按连续 `seq`、非递减 `time` 追加进去；重复同步不会产生重复内容。
- **一轮一 prompt**：DSH 的一次提问对应 MiniMax Code 的一次 `session/prompt`，因此两边轮次序号始终对齐。
- **只导入已有工作区**：会话的工作目录必须已经是 DSH 工作区，避免凭空造出 `/tmp` 之类的工作区；其它会话计入 `skipped`。
- **工具归属**：外部 Agent 的工具在它自己进程里执行，DSH 的工具 schema 不会转发给它。因此适配器不产生 `tool-call-delta`（否则 DSH 会自己再执行一遍）；工具活动只写进 ORAC 的活动存储，由轮次末尾的工具卡片和输入框上方的实时活动条呈现，**不再混进模型的「思考」文本**（`toolActivity` 可以改回旧行为）。
- **停止**：DSH 取消请求时适配器发送 `session/cancel`，MiniMax Code 侧同步中断。
- **辅助调用**：标题生成、上下文压缩这类 `purpose` 请求会委派给 DSH 的默认模型，不污染 MiniMax Code 会话。

## 上下文是怎么过去的

MiniMax Code 自己维护会话历史，所以插件**只把最新一条用户输入发过去**，DSH 这边的历史、系统提示、压缩摘要都不会转发（否则等于让模型看两遍）。

这也包括 DSH 追加的上下文通知（时间采样、`<system-reminder>` 块）：它们会被识别出来并跳过，不会变成发给 MiniMax 的「用户提问」。

## MiniMax Code 已知限制

- 镜像会话里新发的消息由 MiniMax Code 回答，但 **DSH 的内置工具（读文件/搜索/子代理等）对它不可用**；它用自己那套工具。
- MiniMax Code 账号额度不足时（例如 M4 报 `insufficient balance (1008)`），该模型的回答会以错误结束；换回可用模型即可。
- 镜像只读取 `messages.jsonl`，`mcode` 产物格式变化时可能需要适配。
- 附件（图片）目前只在文本里以 `[image]` 标记，不回传图片内容。
- 镜像会话的标题使用首条提问，之后不会跟随 MiniMax Code 侧的重命名。

## 开发

```bash
npm test    # node --test tests/*.test.js
npm run check
```

目录：

```
host/acp.js            通用 ACP v1 stdio 客户端（请求/通知/权限应答/取消）
host/diff.js           零依赖 Unified Diff 生成器（审批与工具卡片共用）
host/activity.js       外接助手轮次工具活动、Diff 与待审批详情持久化存储
host/session-store.js  读取 mcode 会话存档、折叠成轮次
host/turns.js          轮次 -> DSH 会话事件
host/importer.js       镜像：创建 + 增量追加 + 挂工作区
host/adapter.js        minimax-code 模型路由（stream 映射与工具活动采集）
host/route.js          Codex / Antigravity / MiniMax 共用的会话绑定、流式输出、附件、标题与审批适配器
host/codex.js          VPS Codex 会话绑定、动态模型/档位、原生流式消息和审批
host/antigravity.js    Antigravity CLI 发现、分组模型持久化、模式切换、历史导入、独立 ACP 会话与恢复
host/claude-code.js    Claude Code CLI 发现、stream-json 双向控制协议、模型/模式切换、审批、问答与 --resume 恢复
host/codex-cli.js      本机 Codex CLI 发现、app-server JSON-RPC 2.0、模型/模式切换、审批、问答与 thread/resume 恢复
host/opencode.js       OpenCode CLI 发现、ACP 会话、模型目录与档位探测/缓存、模型/模式切换、审批与 session/resume 恢复
host/custom-acp.js     通用自定义 ACP v1 Agent 中心（config.acpAgents 零代码扩展）
host/store.js          插件状态（会话映射、模型目录缓存、并发安全持久化）
host/index.js          插件入口：生命周期、状态/活动/模式/历史接口、孤儿绑定清理、定时同步与 minimax_sync 工具
```

## 额外验证

- `npm run test:runtime -- /path/to/node_modules` 使用已安装的 DSH LLM 与 Cordis 运行时。也可传入编译好的 DSH 源码根目录并追加 `--source`。
- `npm run test:ui` 需要 React 18、React DOM 18 和 playwright-core。可通过 `NODE_PATH` 指向独立的测试依赖目录，用 `CHROME_PATH` 指定 Chrome。插件运行时不需要这些测试包。
- 完全退出 DSH Desktop 再启动以重新加载 Host。macOS 可用 ⌘Q。
