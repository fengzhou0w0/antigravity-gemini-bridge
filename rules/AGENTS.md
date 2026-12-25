# Antigravity Gemini Bridge

本插件仅保留 MCP 功能，用于：
1. 提供内置的升级版高安全本地 MCP 服务（多工作区、SHA-256 乐观锁补丁、两段式安全回收站、三态权限与审批队列、可控命令执行、`report_progress` 与 `owner_notes`）。
2. 通过单账号 Windows UIA 驱动，将已登录的网页端 Gemini 作为 Antigravity 的子代理调度：
   - `gemini_web_probe`：探测网页端 Gemini 与本地 MCP 状态。
   - `gemini_subagent_run`：派发调研/代码审阅/编码任务给网页端 Gemini，并自动绑定会话凭证回收进度与结果。
   - `gemini_subagent_status` / `gemini_subagent_steer` / `gemini_subagent_cancel`：轮询、发送中途引导指令或取消任务。
   - `bridge_manage_workspaces` / `bridge_manage_approvals` / `bridge_local_mcp_control` / `open_bridge_panel`：管理工作区、审批队列、服务启停与可视化面板。

当任务需要委派给网页端 Gemini 子代理时，先确认 `gemini_web_probe` 或在失败时提示用户打开/登录 Gemini 网页端；若返回 `awaiting_approval` 或 `awaiting_takeover`，如实告知用户并在审批或确认后继续轮询。调用 `gemini_subagent_run` 传入 `task` 时，必须使用简短、直接、口语化的纯文本，仿照真实用户日常提问方式，禁止使用 Markdown 排版、加粗、标题或编号清单。
