# 更新记录

## 0.5.2

- 修复：Antigravity 额度查不出来、提示「额度查询超时，点击重试」。`agy usage --json` 每次都要启动 language server、刷新账号并拉取远端配置，实测一次要 10–15 秒，而原超时只有 15 秒，冷启动时会被直接终止，额度因此被标成超时错误。现在额度查询放宽到 45 秒、模型目录发现放宽到 30 秒。

## 0.5.1

- 修复：在 ORAC 选择器里点「DSH 原生会话」时，不再复用工作区里已有的空白会话。DSH 的 `uiWorkspace.startSession` 会复用任意 blank 会话，而 ORAC 创建的 Codex 等会话在发出第一条消息前都算 blank 且保留原来的模型绑定，导致选原生却打开了之前没用过的 Codex VPS 空会话。现在原生会话由宿主新建，再打开这个新会话，使用 DSH 配置的默认模型；没有指定工作区时保持原导航行为。

## 0.5.0

- 新增 **OpenCode** 外接助手（「新建会话」选择器卡片、侧边栏标题标记、模型与推理档位选择）：通过本机 `opencode acp`（Agent Client Protocol v1）接入 OpenCode CLI。
- 模型目录来自 ACP `session/new` 的 `configOptions`，并逐个模型探测可选推理档位后缓存在 `dsh-orac/opencode/catalog.json`；卡片上可手动刷新。
- 支持 Build / Plan 模式切换、跨进程 `session/resume` 恢复、空闲五分钟后优雅关闭进程、思考流/工具卡片/Token 用量实时推送与 DSH 单次审批。
- 用 `opencodeCommand` 指定可执行文件，默认自动探测 `opencode`。

## 0.4.5

- 「新建会话」里的 VPS Codex 卡片现在可以直接选 **模型** 和 **推理档位**（与 Antigravity、Claude Code、Codex CLI 卡片一致）：卡片列出该主机缓存过的模型目录，选中的模型和档位随创建会话一起发送，并各自独立保存在本地；未选择的项沿用主机连接保存的默认值。目录来自 dsh-codex-bridge 的连接快照或本地缓存，未连接过的主机仍只显示连接摘要。

## 0.4.4

- 去掉侧边栏底部的 ORAC 入口按钮（选择器仍可从新建会话行、工作区 ＋ 和 ⌘N 打开），并移除了对应样式。
- 需要 dsh-codex-bridge 0.11.0 会话服务 API v2 的插话能力不变。

## 0.4.3

- VPS Codex 会话支持真正的「插话」：在 DSH 的插话模式下发送的消息会在下一个 step 边界通过 Codex `turn/steer` 注入正在运行的同一回合，不用等回合结束，也不会另起一个 Codex 回合。消息照常由 DSH 写进对话记录；一个回合内会出现多段 assistant 输出（插话点前后各一段）。
- 插话被明确拒绝（例如回合刚好结束）时，先消费完运行中的回合，再把消息作为新回合发送；`rpc_timeout` 等结果不确定的失败不会自动重发，直接显示错误，避免重复注入。
- 带图片或文件的消息不会触发提前让出 step 边界，仍在回合结束后发送。同一 step 里多条插话按序各自成为一个 Codex 输入项。
- 需要 dsh-codex-bridge 0.11.0（会话服务 API v2）；桥接缺少 `steer` 时自动退回原有行为。
- 修复：为插话提前结束当前 step 时，不再取消远端回合，也不会提前把活动回合标为完成。

## 0.4.2

- 额度浮层改为相对输入框停靠对齐：窄屏下额度芯片换行到左侧时，浮层不再跑出屏幕。
- 修掉切模型时偶发的「session/model-unavailable: cannot get required service "sessions" in inactive context」：面板把 uiWorkspace / remote / sessions 在插件激活时解析一次并缓存，槽位组件在插件上下文被回收后调用切模型，不会再因为读取已失效的服务而把一次成功的切换报成失败。

## 0.4.1

- 工具调用不再混进 DSH 的「思考」内容：MiniMax Code、VPS Codex、Antigravity CLI、Claude Code、本机 Codex CLI 和自定义 ACP 的工具痕迹只写进 ORAC 的活动存储，由轮次末尾的工具卡片和实时活动条呈现，思考区只留模型自己的推理。
- 需要旧行为可以设 `toolActivity: reasoning`（写进思考）或 `text`（写进正文）。

## 0.4.0

- 修复了外接助手回复中的 `file:///` 本地文件链接无法在 DSH 右侧栏打开的问题，已有会话也可直接使用。
- 长会话首次加载工具摘要，随后只推送变化项。详情按需加载，断开实时连接后同一会话共享轮询。
- 进度栏右侧显示用时、调用次数和已完成编辑的累计增删行数。可过滤失败或停止的操作、查看改动文件、复制命令与输出。
- VPS Codex 和本机 Codex CLI 都显示剩余额度、重置时间和最近更新时间。VPS 主机选择器可查看各主机余量。
- VPS Codex 底栏增加当前工作目录和上下文使用率。模型、推理档位与执行方式移入额度悬浮提示。
- Antigravity CLI 在底栏显示当前模型组的 5 小时和每周剩余额度。悬浮可查看各组的重置时间，点击可刷新。
- Claude Code CLI 和本机 Codex CLI 支持从当前工作区导入终端会话，重用原会话 ID。已导入的会话可以直接打开。
- 插件详情页增加按需诊断。新增浏览器、DSH 运行时和跨平台回归检查。
