# Antigravity Gemini Bridge

面向 **Antigravity** 的本地 MCP 插件：内置高安全本地 MCP 服务端与单账号网页端 Gemini 子代理驱动，用于在自己的开发机上将代码审查、调研或阶段性修复任务交给已登录的 Gemini 网页端协同处理。

> [!WARNING]
> **使用前请务必了解（协议与风控边界）**
> 本项目通过 Windows UI Automation（辅助功能树）操作你**本人已登录的官方浏览器窗口**，不抓取 Cookie、不逆向私有 API、不挂 CDP 调试端口、也不支持多账号池。  
> 但它本质上仍属于对消费级网页端 UI 的自动化辅助交互，**并非 Google 官方提供的程序化 API 通道**，也无法保证绝对“检测不到”或“零风控风险”。请仅用于个人低频、单任务串行辅助开发；如需高频、无人值守或生产级调用，请使用官方 Gemini API / Vertex AI。

## 核心能力

- **高安全本地 MCP 服务端（20 个工具）**（设计参考 [Sword-New-New/Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge)）
  - 只读探查：`file_access_scope`、`list_directory`、`search_files`、`read_file`、`read_lines`、`read_project_files`
  - 安全编辑：`apply_patch`（SHA-256 乐观锁）、`patch_project_files`、`write_file`、`write_project_files`、`move_file`、`delete_file`（两段式移入回收站）
  - Git 操作：`git_read`、`git_write`（参数数组调用，避免 shell 注入）
  - 运行与协作：`run_command`、`command_status`、`stop_command`、`run_task`、`approval_status`、`report_progress`
  - 鉴权：支持 OAuth 2.0 PKCE + 动态客户端注册，以及免跳转 256-bit Secret-URL 模式
  - 控制面隔离：`/internal/*` 仅监听本机回环并校验 `X-Bridge-Control-Token`
  - **默认三态权限策略**：新工作区默认除 `git_push` 为 `ask`（需人工审批）外，其余读写与本地命令操作默认为 `allow`；可在控制面板中按工作区随时调整为 `allow` / `ask` / `deny`
- **单账号网页端 Gemini 子代理驱动**（设计参考 [amlyczz/dsh-agy-link](https://github.com/amlyczz/dsh-agy-link)）
  - 基于纯 C# 5 Windows UI Automation，支持驱动 Edge / Chrome / Brave 中的 Gemini 网页端（或可选 `Gemini.exe`）
  - 派发任务时自动尝试切换至「任务」模式，支持会话线程持久化复用、发送后状态校验、自然语言提示词拼接、Markdown 回复采集、接管检测与一键停止
- **Antigravity 插件工具（9 个 + App-only 面板辅助接口）**
  - `gemini_subagent_run` / `gemini_subagent_status` / `gemini_subagent_steer` / `gemini_subagent_cancel`
  - `gemini_web_probe`、`bridge_manage_workspaces`、`bridge_manage_approvals`、`bridge_local_mcp_control`、`open_bridge_panel`

## 快速上手

1. **安装与构建**
   ```bash
   npm install
   npm run build
   npm test
   npm run install-plugin
   ```
2. **配置公网 HTTPS 地址（供 Gemini 网页端连接）**
   - 本插件默认不内置任何公网域名（`DEFAULT_PUBLIC_URL` 为空）。
   - 打开 **Gemini Bridge 控制面板** → 展开「本地 MCP 服务与配对地址」→ 填写你自己的公网 HTTPS 域名（如 Tailscale Funnel 或 Cloudflare Tunnel 地址，例如 `https://your-host.example.com`），保存并启动服务。
   - 在 Gemini 网页端「设置 → 已关联应用 → 自定义」中填入面板生成的 OAuth `/mcp` 地址（或免跳转 Secret-URL）。
   - **OAuth 授权验证**（使用 `/mcp` 端点时会弹出「授权连接 Antigravity Gemini Bridge」页面）：回到 **Gemini Bridge 控制面板** →「本地 MCP 服务与配对地址」→ 点击 **「展开配置」** → 点击 **「显示连接凭据」** → 复制 **`LOGIN_PASSWORD`** 右侧的值，粘贴到授权页面的「登录密码」输入框后点击 **「确认授权」**（使用 Secret-URL 直连模式则无需输入密码）。
3. **打开并登录网页端 Gemini**
   - 在 Edge / Chrome / Brave 中登录你的单账号 `https://gemini.google.com/app`（建议安装为 Edge 应用窗口保持独立）。
   - 在控制面板点击「探测窗口」确认 `Web 已就绪`，添加本地项目工作区。
4. **按需放开必要权限**
   - 首次调用时，建议在 Gemini 网页端的连接器授权提示中，以及控制面板的「工作区与三态权限策略」里，按需将**有必要的常用权限改为「允许」**（例如读取、编辑、常用本地命令），避免每次操作都频繁弹窗打断；同时建议将 `git_push` 等不可逆/外发操作保持为 **「询问」**。

## 安全、隐私与合理使用建议

- **切勿泄露运行态凭据**：本地运行生成的 `credentials.json`、`settings.json`、`Secret-URL`、`LOGIN_PASSWORD`、`CLIENT_SECRET` 等数据均保存在插件数据目录中，严禁提交至 Git 仓库或分享给他人。
- **按需启停**：不使用时建议在控制面板点击「停止」关闭本地 MCP 服务，减少公网端口暴露时间。
- **低频串行、遇限即停**：一次只运行一个任务，遇到人机验证、临时限流或额度提示时请立即停下人工处理，不要尝试绕过或连续重试。
- **个人自用**：请勿将本项目用于多号轮询、接口转发、商业代跑或违反目标平台服务条款的用途。

## 常用命令

```bash
npm install          # 安装依赖
npm run build        # 构建控制面板 ui/dist/panel.html
npm test             # 运行全部单元与端到端测试
npm run install-plugin # 安装/覆盖到 ~/.gemini/config/plugins/antigravity-gemini-bridge
```

## 免责声明

本项目按“现状（AS IS）”提供，仅供个人学习与本地开发效率研究使用。使用本项目所产生的一切账号风控、服务限制、数据变动或合规风险均由使用者自行承担。
