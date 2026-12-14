# 更新记录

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
