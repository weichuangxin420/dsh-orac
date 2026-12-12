# dsh-orac

在 DeepSeek Harness 工作区直接新建 **DSH 原生会话、MiniMax Code 会话、VPS Codex 会话、Antigravity CLI 会话、Claude Code CLI 会话或 Codex CLI 会话**（并可通过 `acpAgents` 扩展自定义 ACP Agent）。所有会话共用 DSH 的侧边栏、输入框、消息流、模型选择器（自动按当前助手隔离过滤）、停止按钮和审批体验，且新建或切换外接助手模型均不会改变 DSH 全局默认模型。MiniMax Code 还能把已有的本地对话同步到工作区。

## 它做什么

1. **同步 MiniMax Code 历史**。把 `mcode` 会话导入原工作目录对应的 DSH 工作区，保留标题、消息、思考过程和工具调用记录。
2. **继续 MiniMax Code 对话**。通过 `minimax-code` 把新消息发往同一会话。模型选择器里可以调整 MiniMax 模型和推理档位。
3. **新建 VPS Codex 会话**。在同一份 DSH 配置中启用 `dsh-codex-bridge`（VPS Codex）后，ORAC 可让远端 Codex 负责对话和工具调用。两个插件可分别安装或卸载。
4. **新建 Antigravity CLI 会话**。通过本机 `agy acp` 接入 Antigravity CLI，支持读取带推理档位的完整模型列表、独立会话绑定、重启后恢复原会话以及 DSH 单次工具审批。
5. **新建 Claude Code CLI 会话**。通过本机 `claude` 双向 `stream-json` 控制协议接入 Claude Code CLI，支持实时模型/档位发现、磁盘目录缓存、跨进程 `--resume` 恢复、执行模式切换（默认审批 / 规划模式 / 自动编辑 / 自动执行）、`can_use_tool` 单次审批、`AskUserQuestion` 交互与 Diff 预览。
6. **新建 Codex CLI 会话**。通过本机 `codex app-server --stdio` JSON-RPC 2.0 接入本机 Codex CLI，支持 `model/list` 模型与推理档位发现、磁盘目录缓存、跨进程 `thread/resume` 恢复、执行模式切换、命令/文件修改单次审批与 `requestUserInput` 交互。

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
2. 点击工作区旁边的 **＋** 或 **新建会话**，检查工作区和 **Codex 连接**。有多条连接时，可以选择主机、执行方式和已保存的模型组合。
3. 点击 **Codex**，在 DSH 原生输入框里发消息。首次发送时才会建立 SSH 连接。点击 DSH 的停止按钮会中断当前 Codex 回合。

每个新会话在所选工作区单独创建 Codex 线程。重开时继续原线程，切换独立面板的主机不会改变已有会话。请从 ORAC 选择器创建会话，普通会话的模型菜单无法建立主机绑定。新建 Codex 会话不会改变 DSH 默认模型。

- Codex 使用所选连接的模型和推理档位。工具执行目录始终来自当前 DSH 会话。需要确认的本机操作交给 DSH 单次审批，无法审批时拒绝。独立面板的自动批准和完全访问设置不会沿用。
- 支持文本和图片。文件请直接提供工作区内的路径。工具进度显示在 DSH 的思考区域，执行结果回到 Codex，DSH 不会再次执行同一工具。标题和压缩请求使用可用的 DSH 默认模型。
- 主机绑定保存在配置目录下的 `dsh-codex-bridge/orac/`。空闲五分钟后释放连接，下次发送时恢复原线程。远端线程已删除或工作区路径发生变化时，请新建会话。
- 没有启用桥接插件或尚未配置连接时，Codex 入口会给出提示。原生会话和 MiniMax Code 可继续使用。独立面板的历史会话不会自动导入。

## 创建 Antigravity CLI 会话

1. 在本机安装 Antigravity CLI（`agy`）并运行 `agy login` 完成登录；如果可执行文件不在常见 PATH 位置，可在配置中指定 `antigravityCommand`。
2. 点击工作区旁边的 **＋** 或 **新建会话**，选择工作区、**Antigravity 模型**以及对应的**推理档位**（如 `Low / Medium / High / XHigh`，均独立保存在本地，不与 MiniMax 互相覆盖）。也可点击卡片内的 **继续已有会话**，一键导入并续聊该工作区下在终端创建的 Antigravity 会话。
3. 点击 **Antigravity CLI**，在 DSH 原生输入框里发消息。首次发送时才启动该会话独立的 `agy acp` 进程，点击 DSH 停止按钮会发送 `session/cancel` 中断当前回合；在输入框底部状态栏可随时切换执行模式（默认审批 / 规划模式 / 自动编辑 / 自动执行）。

每个 Antigravity 会话在配置目录下的 `dsh-orac/antigravity/` 保存独立的会话 ID、工作区与模式绑定，模型目录持久化在 `catalog.json` 中以便重启后秒开可用；空闲五分钟后先优雅 `session/close` 再回收子进程；重启 DSH 或进程回收后再次发消息，会通过 `session/resume`（必要时回退到 `session/load`）恢复原会话，恢复失败时明确报错，不会静默创建新线程导致丢上下文。

- 支持文字、图片和文件附件转发（文本小附件自动内联，其它附件带路径/元数据引用）；思考内容流式进入 DSH 思考区，**工具调用与代码改动以独立的非可执行卡片和彩色 Unified Diff 呈现**（重启后仍可查看，点击文件路径直接打开右侧栏预览），DSH 不会重复执行工具。
- 需要确认的工具操作走 DSH 原生单次审批（仅允许单次授权 `allow_once`），审批面板直接展示工作目录、命令与彩色 Unified Diff 差异预览。
- 完整透传 `cacheReadTokens`、`totalTokens` 与上下文窗口容量；首轮推送 `session_info_update` 标题时自动写入会话标题，省去额外辅助模型调用；其它标题/压缩请求委派给可用的 DSH 默认模型。模型目录在内存与磁盘缓存 15 分钟，如遇未安装、未登录或拉取失败，点击 **重试** 会重新探测 CLI 并强制刷新。

## 会话入口与 MiniMax Code 功能

- **新建会话**。桌面端以 2×2 卡片（窄窗口单列）选择 DSH 原生会话、MiniMax Code、Codex 或 Antigravity CLI。工作区右侧的 ＋、侧边栏底部的 ORAC 按钮和 ⌘N 都会打开同一个选择器。新建任意外接助手会话均按会话独立绑定，不改变 DSH 全局默认模型。
- **工具卡片、实时进度栏、Diff 预览与输入框状态栏**：通过 `/api/dsh-orac/events` SSE 实时推送，回合执行中会在输入框上方自动展示动态进度栏与实时 Diff；结束后收拢到轮次末尾的可折叠非可执行工具卡片中（点击文件路径打开右侧栏预览）；审批面板内置命令与彩色 Diff 预览；输入框底部状态栏展示当前外接助手信息（Codex 主机/模型、Antigravity / 自定义 ACP 模式切换、MiniMax 标识）。
- **扩展任意 ACP Agent**：在 `cordis.patch.yml` 的 `config.acpAgents` 中声明任意兼容 ACP v1 的 CLI（如 Claude Code ACP、Gemini CLI 等），即可零代码获得新建卡片、独立会话恢复、工具卡片、审批 Diff 与侧边栏标记。
- **区分标记**：MiniMax Code、Codex 和 Antigravity CLI 会话在侧边栏标题前各自显示专属图标标记（手工切换会话模型后会随当前路由自动更新）。
- **看会话**：打开工作区，MiniMax Code 里属于该目录的会话会作为普通会话出现（标题取自首条提问）。
- **继续对话**：直接点进去发消息。你看到的是 DSH 的原生对话界面，实际回答来自 MiniMax Code；思考过程显示在「思考」折叠块里，工具调用显示为工具卡片。
- **切模型**：会话顶部模型选择器里选 `MiniMax Code` 下的模型；推理档位（low/medium/high/xhigh/max）随模型给出。
- **手动同步**：让 Agent 调用 `minimax_sync` 工具，或在重启/10 分钟后自动进行。
- **看状态**：设置 → 插件 → dsh-orac 的详情页有一张只读卡片（每 5 秒自动刷新），显示插件版本、MiniMax Code / Codex / Antigravity CLI 的可用状态（含连接数或已发现模型数）、会话目录、已镜像会话数、实时监听状态、上次同步结果和上次错误。
- **附件**：图片会按 ACP 的 image 块转给 MiniMax（问题文字不会被图片挤掉）；文件附件暂不支持，会在提示里说明。
- **选模型**：选择器里可以直接选 MiniMax 模型（例如 M4 需要单独额度）和 Antigravity 模型，两者各自记住上次的选择，互不覆盖。

## 配置（`cordis.patch.yml` 的 `config`）

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `command` | 自动探测 | `mcode` 可执行文件；默认先找 `~/.nvm/versions/node/*/bin/mcode`，再找 PATH |
| `antigravityCommand` | 自动探测 | `agy` 可执行文件；默认查找 `PATH`、`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` |
| `claudeCodeCommand` | 自动探测 | `claude` 可执行文件；默认查找 `PATH`、`~/.local/bin`、`~/.nvm/versions/node/*/bin`、`/opt/homebrew/bin`、`/usr/local/bin` |
| `codexCliCommand` | 自动探测 | `codex` 可执行文件；默认查找 `PATH`、`~/.local/bin`、`~/.nvm/versions/node/*/bin`、`/opt/homebrew/bin`、`/usr/local/bin` |
| `acpAgents` | `[]` | 自定义 ACP v1 Agent 列表，每项包含 `{ id, name, command, args?, description?, env? }` |
| `model` | MiniMax Code 当前默认模型 | 镜像会话绑定、且新建会话使用的模型 |
| `permissionMode` | `auto` | MiniMax Code 的工具权限模式：`default` / `auto` / `bypassPermissions` |
| `syncOnStart` | `true` | 启动时是否立刻镜像一次 |
| `syncIntervalMinutes` | `10` | 自动同步间隔，`0` 关闭 |
| `sessionStore` | `~/.minimax/v2/sessions` | MiniMax Code 的会话存档目录 |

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
- **工具归属**：MiniMax Code 的工具在它自己进程里执行，DSH 的工具 schema 不会转发给它。因此适配器不产生 `tool-call-delta`（否则 DSH 会自己再执行一遍），工具活动以「思考」流里的 `⏺` 行呈现。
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
host/custom-acp.js     通用自定义 ACP v1 Agent 中心（config.acpAgents 零代码扩展）
host/store.js          插件状态（会话映射、模型目录缓存、并发安全持久化）
host/index.js          插件入口：生命周期、状态/活动/模式/历史接口、孤儿绑定清理、定时同步与 minimax_sync 工具
```
