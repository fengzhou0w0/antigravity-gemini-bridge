<h1 align="center">Antigravity Gemini Bridge</h1>

<table>
  <tr>
    <td width="136" align="center" valign="middle">
      <img width="112" height="112" src="./assets/logo.svg" alt="Antigravity Gemini Bridge" />
    </td>
    <td valign="middle">
      <p>面向 <strong>Antigravity</strong> 的本地 MCP 插件：内置高安全本地 MCP 服务端与单账号网页端 Gemini 子代理驱动。</p>
      <p>用于在自己的开发机上将代码审查、调研或阶段性修复任务交给已登录的 Gemini 网页端协同处理。</p>
    </td>
  </tr>
</table>

<p align="center">
  <a href="#核心能力">核心能力</a> |
  <a href="#快速上手">快速上手</a> |
  <a href="#安全隐私与合理使用建议">安全与隐私</a> |
  <a href="#常用命令">常用命令</a> |
  <a href="./LICENSE">GPL-3.0 许可证</a>
</p>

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
  - **并发写保护与活动观测**：工具层已接入同会话并发写操作追踪，检测到并发写/删/`git_write` 时自动升级为 `ask` 审批；`/internal/status` 透出按会话与全局的 `lastMcpToolCallAt` / `lastMcpToolName`（最多保留最近 100 个会话的 LRU 活动缓存）
- **单账号网页端 Gemini 子代理驱动**（设计参考 [amlyczz/dsh-agy-link](https://github.com/amlyczz/dsh-agy-link)）
  - 基于纯 C# 5 Windows UI Automation，支持驱动 Edge / Chrome / Brave 中的 Gemini 网页端（或可选 `Gemini.exe`）
  - 派发任务时自动尝试切换至「任务」模式，支持单账号运行租约互斥/排队保护（`BUSY`）、发送前空闲与 DOM 基线稳定校验（`WEB_GENERATING`）、双采样完成防抖、会话线程持久化复用、`AbortController` 取消联动、接管检测与一键停止
  - **实时诊断、透明引导与长轮询**：`gemini_subagent_run` / `gemini_subagent_status` 统一透出 `webIsGenerating`、`lastMcpToolCallAt`、`lastMcpToolName`、`respCount`、`baselineRespCount`、`lastProgressAt`、`idleSinceLastToolMs`、`pendingNotesCount`；`gemini_subagent_status` 支持长轮询 `waitUntilChangeMs`（`0..120000`）；`gemini_subagent_steer` 返回 `deliveryChannel: 'owner_notes'`、`deliveryHint` 并支持可选 `fallbackToUia`（带租约与空闲探测保护）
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
2. **配置公网接入方式（二选一：外置地址 / 内置固定中转）**
   - **外置公网地址**：本插件默认不内置任何公网域名（`DEFAULT_PUBLIC_URL` 为空）。打开 **Gemini Bridge 控制面板** → 展开「本地 MCP 服务与配对地址」→ 保持「外置公网地址」→ 填写你自己的公网 HTTPS 域名（推荐使用 Cloudflare Tunnel / Tailscale 暴露本机端口，例如 `https://your-host.example.com`），保存并启动服务。
   - **内置固定中转**：在同一设置区切换到「内置固定中转」→ 点击「登录并获取固定地址」→ 浏览器完成登录后自动回填固定域名，无需再开 Tailscale；默认连接 `https://relay.gemini-bridge.bar`（特别感谢上游 [Sword-New-New/Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge) 免费提供公共固定中转服务器），也可在高级设置里改用自建中转服务器或随时点击「还原默认地址」。注意流量会经过所选中转服务器转发。
   - 在 Gemini 网页端「设置 → 已关联应用 → 自定义」中填入面板生成的 OAuth `/mcp` 地址（或免跳转 Secret-URL，内置中转模式下自动兼容 `/mcp/<token>`）。
   - **OAuth 授权验证**（使用 `/mcp` 端点时会弹出「授权连接 Antigravity Gemini Bridge」页面）：回到 **Gemini Bridge 控制面板** →「本地 MCP 服务与配对地址」→ 点击 **「展开配置」** → 点击 **「显示连接凭据」** → 复制 **`LOGIN_PASSWORD`** 右侧的值，粘贴到授权页面的「登录密码」输入框后点击 **「确认授权」**（使用 Secret-URL 直连模式则无需输入密码）。
3. **打开并登录网页端 Gemini**
   - 在 Edge / Chrome / Brave 中登录你的单账号 `https://gemini.google.com/app`（建议安装为 Edge 应用窗口保持独立）。
   - 在控制面板点击「探测窗口」确认 `Web 已就绪`，添加本地项目工作区。
4. **按需放开必要权限**
   - 首次调用时，建议在 Gemini 网页端的连接器授权提示中，以及控制面板的「工作区与三态权限策略」里，按需将**有必要的常用权限改为「允许」**（例如读取、编辑、常用本地命令），避免每次操作都频繁弹窗打断；同时建议将 `git_push` 等不可逆/外发操作保持为 **「询问」**。

## 安全、隐私与合理使用建议

- **本地安全边界与控制面隔离**：
  - 本地 MCP 服务端仅监听 `127.0.0.1` 回环地址，公网入口需由用户自行通过 Tailscale Funnel、Cloudflare Tunnel 或反向代理暴露；`/internal/*` 管理接口强制校验 `X-Bridge-Control-Token`，并拒绝携带 `X-Forwarded-For` 的外部转发请求。
  - 所有文件读写与命令执行均被限制在已显式登记的工作区目录内（禁止路径穿越、协议 URL 与未授权的盘符根目录），并采用 SHA-256 乐观锁补丁与两段式回收站删除，降低误改误删风险。
- **认证与凭据隔离**：
  - 支持 OAuth 2.0 PKCE + 登录密码鉴权，或免跳转 256-bit Secret-URL 直连模式；本地生成的 `credentials.json`、`settings.json`、`runtime.json`、`Secret-URL`、`LOGIN_PASSWORD`、`CLIENT_SECRET` 等敏感信息均只保存在插件本地数据目录中，默认受 `.gitignore` 保护，**严禁提交至 Git 仓库、贴到公开工单或分享给他人**。
  - 控制面板默认收起公网地址与连接凭据，仅在手动展开并点击「显示连接凭据」时读取展示。
- **命令执行与高危操作风控**：
  - `git_write` 采用参数数组调用避免 shell 注入；复合命令（含 `&&`、`||`、管道、重定向或子 shell）禁用「允许同类」前缀放行。
  - 虽默认仅将 `git_push` 设为 `ask`（其余常用操作默认 `allow`），但对于不熟悉或包含重要数据的仓库，建议在面板中按需收紧为 `ask`，或通过会话模式（`read_only` / `ask`）临时锁定权限；每次 `git_push` 等不可逆或外发操作务必人工复核。
- **最小暴露与按需启停**：
  - 不使用时建议在控制面板点击「停止」关闭本地 MCP 服务（并同步关闭临时公网隧道），减少公网端点暴露时间；若怀疑凭据或 `Secret-URL` 泄露，请立即停止服务并轮换本地凭据。
- **合理使用与风控意识**：
  - 本项目仅通过 Windows UI Automation 辅助操作用户自己登录的单账号官方浏览器窗口（零 CDP、零抓 Cookie、零多号池），但仍请保持**低频、串行、个人自用**，一次只运行一个任务，不要用于循环批处理、接口转发、多人共享或商业代跑。
  - 一旦遇到人机验证、临时限流、异常登出或额度告警，请立即停下来人工处理，切勿尝试绕过或连续重试。

## 一键更新与自动发布

- **插件内一键更新**：打开 **Gemini Bridge 控制面板** 时会自动检查 GitHub Releases 最新版本（也可点击右上角「检查更新」）；发现新版本后会弹出更新提示条，点击「立即更新」即可自动下载、校验 SHA-256、备份旧插件目录并完成覆盖，同时保留你的本地凭据和工作区配置（源码 `.git` 开发目录会自动拦截防误覆盖）。
- **发版打包**：推送 `v*` 标签（如 `git tag v2.1.0 && git push origin v2.1.0`）会触发 `.github/workflows/release.yml`，自动构建测试并发布包含 `antigravity-gemini-bridge-v*.zip` 和 `SHA256SUMS.txt` 的 GitHub Release。

## 常用命令

```bash
npm install          # 安装依赖
npm run build        # 构建控制面板 ui/dist/panel.html
npm test             # 运行全部单元与端到端测试
npm run install-plugin # 安装/覆盖到 ~/.gemini/config/plugins/antigravity-gemini-bridge
```

## 免责声明与许可证

- 本项目为非官方社区工具，仅通过本地官方浏览器窗口与用户主动授权的本地 MCP 服务进行交互，与 Google、Microsoft 或任何第三方平台无隶属或背书关系。
- 使用本项目时，请自行遵守 Google Gemini 及相关平台的服务条款与当地法律法规；如对账号合规性有严格要求，或需要高频、无人值守、生产级自动化调用，请使用官方 Gemini API / Vertex AI。
- 本项目按 **“现状（AS IS）”** 提供，不提供任何明示或默示担保。因使用本项目引发的任何账号限制、风控封禁、服务中断、数据损失、凭据泄露或合规风险，均由使用者自行承担。
- 开源许可证：[GNU General Public License v3.0 (GPL-3.0)](./LICENSE)。
