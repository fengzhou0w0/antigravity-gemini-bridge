---
name: gemini-web-subagent
description: 使用 Antigravity Gemini Bridge 将调研、代码审查或编码任务委派给单账号网页端 Gemini 子代理，并配合升级版高安全本地 MCP 进行工作区授权、审批处理与实时引导。
---

# 网页端 Gemini 子代理协作流程

1. **探测连接状态**：调用 `gemini_web_probe` 检查本地 MCP 服务是否运行以及 Windows UIA 是否能定位到已登录的网页端 Gemini 窗口与输入框。未启动时可传 `autoLaunch: true` 自动打开浏览器。
2. **派发任务**：调用 `gemini_subagent_run({ task, projectDir, sessionId?, mode? })`。
   - 需要严格只读审查时传 `mode: "read_only"`。
   - 后续追问复用同一个 `sessionId`，驱动会自动切换回对应对话线程。
   - `task` 必须写成**像真人平时聊天一样的简短纯文本**（直接说想做什么、看什么问题，禁止使用 Markdown 标题、加粗、代码块或编号清单）。
3. **处理暂停状态**：
   - `status === "awaiting_approval"`：提示用户在控制面板或通过 `bridge_manage_approvals` 处理待审批写操作/命令。
   - `status === "awaiting_takeover"`：提示用户在网页端 Gemini 窗口完成一次性授权或确认。
   - `status === "running"`：可继续调用 `gemini_subagent_status({ jobId })`，或调用 `gemini_subagent_steer({ jobId, text })` 下发中途纠偏指令。
4. **收尾与配对**：
   - 在 Gemini 网页端「设置 → 已关联应用 → 自定义」填入面板展示的 OAuth `/mcp` 地址或免跳转 Secret-URL。
   - 可复用 Tailscale Funnel 或 Cloudflare Tunnel 暴露公网 HTTPS，切勿泄露 Secret-URL。
