# dsh-orac

把 **MiniMax Code**（`mcode acp`）接入 DeepSeek Harness：MiniMax 的会话会以**原生 DSH 会话**的形式出现在对应工作区里，点开后可以继续对话，回答由 MiniMax Code 自己产生。

## 它做什么

两件事：

1. **镜像会话**：把 `mcode` 已有的会话写成一等公民的 DSH 会话（`session.v4.jsonl.zstd`），带标题、用户消息、助手回答、思考过程和工具调用记录，挂在会话原工作目录所属的工作区下。
2. **注册模型路由** `minimax-code`：镜像会话被绑定到这个路由上，所以你在 DSH 里发消息时，请求会转给 MiniMax Code 的同一个会话，而不是 DeepSeek。模型选择器里也能看到 MiniMax Code 的模型（M4 / M3.1-Flash / M3 等）和推理档位。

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

## 使用

- **新建会话时选类型**：侧边栏的「新建会话」会先弹出选择器——**DSH 原生会话**（用 DSH 里配置的模型）或 **MiniMax Code 会话**（模型路由绑到 `minimax-code`，回答由 mcode 产生）。两种会话都进入左侧列表，各自保留历史。选择器顶部可以挑工作区，默认最近更新的那个。
- **其他入口**：工作区标题右侧的 ＋、侧边栏底部的 MiniMax 按钮、以及 ⌘N 都会先弹出同一个选择器（选择器里选「DSH 原生会话」就还是原来的行为）。
- **区分标记**：MiniMax Code 的会话在列表标题前有一枚 MiniMax 官方标记（白色透明版，镜像来的会话和用选择器新建的会话都有）。
- **看会话**：打开工作区，MiniMax Code 里属于该目录的会话会作为普通会话出现（标题取自首条提问）。
- **继续对话**：直接点进去发消息。你看到的是 DSH 的原生对话界面，实际回答来自 MiniMax Code；思考过程显示在「思考」折叠块里，工具调用显示为工具卡片。
- **切模型**：会话顶部模型选择器里选 `MiniMax Code` 下的模型；推理档位（low/medium/high/xhigh/max）随模型给出。
- **手动同步**：让 Agent 调用 `minimax_sync` 工具，或在重启/10 分钟后自动进行。
- **看状态**：设置 → 插件 → dsh-orac 的详情页有一张只读卡片（每 5 秒自动刷新），显示插件版本、会话目录、已镜像会话数、可用模型数、实时监听是否生效、上次同步结果和上次错误。
- **附件**：图片会按 ACP 的 image 块转给 MiniMax（问题文字不会被图片挤掉）；文件附件暂不支持，会在提示里说明。
- **选模型**：选择器里可以直接选 MiniMax 模型（例如 M4 需要单独额度），会记住上次的选择。

## 配置（`cordis.patch.yml` 的 `config`）

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `command` | 自动探测 | `mcode` 可执行文件；默认先找 `~/.nvm/versions/node/*/bin/mcode`，再找 PATH |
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

## 已知限制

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
host/acp.js            ACP v1 stdio 客户端（请求/通知/权限应答）
host/session-store.js  读取 mcode 会话存档、折叠成轮次
host/turns.js          轮次 -> DSH 会话事件
host/importer.js       镜像：创建 + 增量追加 + 挂工作区
host/adapter.js        minimax-code 模型路由（stream 映射）
host/store.js          插件状态（会话映射、模型目录缓存）
host/index.js          插件入口：生命周期、定时同步、minimax_sync 工具
```
