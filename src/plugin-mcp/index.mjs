import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ensureDir, readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import {
  APP_URI,
  DEFAULT_LOCAL_MCP_PORT,
  DEFAULT_PUBLIC_URL,
  DEFAULT_RELAY_SERVER_URL,
  PLUGIN_NAME,
  PLUGIN_VERSION,
} from '../common/types.mjs';
import { createWindowsGeminiWebDriver } from '../driver/win-uia-driver.mjs';
import { startRelayBrowserLogin } from '../local-mcp/relay-client.mjs';
import { createSubagentOrchestrator } from '../subagent/orchestrator.mjs';
import { createLocalMcpManager } from './local-mcp-manager.mjs';
import { createPluginUpdater } from './updater.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const PANEL_HTML_PATH = path.join(PLUGIN_ROOT, 'ui', 'dist', 'panel.html');

function parseDataDir() {
  const arg = process.argv.find((a) => a.startsWith('--data-dir='));
  if (arg) {
    const val = arg.slice('--data-dir='.length).trim();
    if (val) return val;
  }
  return path.join(PLUGIN_ROOT, 'data');
}

const DATA_DIR = parseDataDir();
ensureDir(DATA_DIR);

const localMcp = createLocalMcpManager({ dataDir: DATA_DIR });
const driver = createWindowsGeminiWebDriver({ dataDir: DATA_DIR });
const orchestrator = createSubagentOrchestrator({ driver, localMcp, dataDir: DATA_DIR });
const updater = createPluginUpdater({
  pluginRoot: PLUGIN_ROOT,
  dataDir: DATA_DIR,
  stopBeforeApply: () => localMcp.stop(),
});

function withSubagentDiagnostics(res) {
  if (!res || typeof res !== 'object') return res;
  if (!res.jobId && res.status !== 'busy') return res;
  return {
    ...res,
    webIsGenerating: Boolean(res.webIsGenerating ?? false),
    lastMcpToolCallAt: res.lastMcpToolCallAt ?? null,
    lastMcpToolName: res.lastMcpToolName ?? null,
    respCount: Number(res.respCount ?? res.baselineRespCount ?? 0),
    baselineRespCount: Number(res.baselineRespCount ?? 0),
    lastProgressAt: res.lastProgressAt ?? null,
    idleSinceLastToolMs: typeof res.idleSinceLastToolMs === 'number' ? res.idleSinceLastToolMs : null,
    pendingNotesCount: Number(res.pendingNotesCount ?? 0),
  };
}

function readSavedLocalMcpConfig() {
  const settings = readJsonSafe(path.join(localMcp.localDataDir, 'settings.json'), {}) || {};
  const creds = readJsonSafe(path.join(localMcp.localDataDir, 'credentials.json'), null);
  const relayCreds = readJsonSafe(path.join(localMcp.localDataDir, 'relay-credentials.json'), null);
  const port = Number(settings.port || DEFAULT_LOCAL_MCP_PORT);
  const publicMode = settings.publicMode === 'relay' ? 'relay' : 'external';
  const publicUrl = String(settings.publicUrl || DEFAULT_PUBLIC_URL).trim().replace(/\/+$/, '');
  const relayServerUrl = String(
    settings.relayServerUrl || relayCreds?.serverUrl || DEFAULT_RELAY_SERVER_URL,
  ).trim().replace(/\/+$/, '') || DEFAULT_RELAY_SERVER_URL;
  const relayOrigin = String(relayCreds?.origin || settings.relayOrigin || '').trim().replace(/\/+$/, '');
  const relaySlug = String(relayCreds?.slug || settings.relaySlug || '').trim();
  const hasRelayToken = Boolean(relayCreds?.token);
  const effectivePublicUrl = publicMode === 'relay' ? relayOrigin : publicUrl;
  const secretPath = publicMode === 'relay'
    ? (creds?.SECRET_URL_TOKEN ? `/mcp/${creds.SECRET_URL_TOKEN}` : '')
    : (creds?.SECRET_URL_TOKEN ? `/s/${creds.SECRET_URL_TOKEN}/mcp` : '');
  return {
    port,
    publicMode,
    publicUrl,
    effectivePublicUrl,
    relay: {
      serverUrl: relayServerUrl,
      origin: relayOrigin,
      slug: relaySlug,
      hasToken: hasRelayToken,
    },
    oauthMcpUrl: effectivePublicUrl ? `${effectivePublicUrl}/mcp` : '',
    secretMcpUrl: effectivePublicUrl && secretPath ? `${effectivePublicUrl}${secretPath}` : '',
  };
}

async function buildDashboardSnapshot() {
  const savedConfig = readSavedLocalMcpConfig();
  const [health, webProbe] = await Promise.all([
    localMcp.probeHealth(savedConfig.port).catch(() => null),
    driver.probe().catch((err) => ({ running: false, hasComposer: false, error: err.message })),
  ]);
  let internalStatus = null;
  if (health?.ok) {
    internalStatus = await localMcp.internalRequest('GET', '/internal/status').catch(() => null);
  }
  return {
    version: PLUGIN_VERSION,
    localMcp: {
      running: Boolean(health?.ok),
      health,
      status: internalStatus,
      config: savedConfig,
      runtime: localMcp.getRuntimeInfo().runtime,
    },
    geminiWeb: webProbe,
    subagentJobs: orchestrator.listJobs(15),
  };
}

const server = new McpServer({
  name: PLUGIN_NAME,
  version: PLUGIN_VERSION,
});

server.registerResource(
  'bridge-panel',
  APP_URI,
  {
    title: 'Gemini Bridge 控制面板',
    description: '管理单账号网页端 Gemini 子代理、本地 MCP 启停、工作区权限、实时审批队列与任务进度。',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { prefersBorder: false },
    },
  },
  async () => {
    const html = fs.existsSync(PANEL_HTML_PATH)
      ? fs.readFileSync(PANEL_HTML_PATH, 'utf8')
      : '<!doctype html><html><body><h3>Bridge panel bundle missing. Run npm run build.</h3></body></html>';
    return {
      contents: [
        { uri: APP_URI, mimeType: 'text/html;profile=mcp-app', text: html },
      ],
    };
  },
);

server.registerTool(
  'open_bridge_panel',
  {
    title: '打开 Gemini Bridge 控制面板',
    description: '打开 Antigravity Gemini Bridge 可视化控制面板，管理本地 MCP 服务、工作区与权限、审批队列及网页端 Gemini 子代理状态。',
    inputSchema: {},
    _meta: {
      ui: { resourceUri: APP_URI, prefersBorder: false },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Gemini Bridge', hideFloatingComposer: false },
          { type: 'global', title: 'Gemini Bridge' },
        ],
      },
    },
  },
  async () => {
    const snapshot = await buildDashboardSnapshot();
    const mcpState = snapshot.localMcp.running ? '运行中' : '未启动';
    const webState = snapshot.geminiWeb.running && snapshot.geminiWeb.hasComposer ? '已就绪' : '未连接';
    return {
      content: [
        {
          type: 'text',
          text: `Gemini Bridge 控制面板已打开。本地 MCP：${mcpState}；网页端 Gemini：${webState}；待审批：${snapshot.localMcp.status?.pendingCount || 0}。`,
        },
      ],
      structuredContent: snapshot,
    };
  },
);

server.registerTool(
  'gemini_subagent_run',
  {
    title: '派发任务给网页端 Gemini 子代理',
    description: '以单账号驱动网页端 Gemini 执行调研/审阅/编码任务，自动绑定本地 MCP 会话凭证并实时回收进度、审批需求、诊断状态（webIsGenerating/lastMcpToolCallAt/lastMcpToolName/respCount/baselineRespCount/lastProgressAt/idleSinceLastToolMs/pendingNotesCount）与最终 Markdown 回复。',
    inputSchema: {
      task: z.string().min(1).describe('交给网页端 Gemini 子代理的任务描述'),
      projectDir: z.string().optional().describe('可选本地工作区根目录（自动登记并绑定给该会话）'),
      sessionId: z.string().optional().describe('可选复用同一会话 ID（继续原对话线程）'),
      newChat: z.boolean().optional().describe('是否强制新开对话线程，默认 false'),
      mode: z.enum(['inherit', 'read_only', 'ask']).optional().describe('会话安全模式，默认 inherit'),
      connectorName: z.string().optional().describe('Gemini 网页端已配对连接器名称，默认 Gemini Bridge'),
      waitMs: z.number().int().min(0).max(300_000).optional().describe('最长等待毫秒数，默认 90000'),
    },
  },
  async (args) => {
    const res = withSubagentDiagnostics(await orchestrator.runTask(args));
    return {
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  'gemini_subagent_status',
  {
    title: '查询网页端 Gemini 子代理任务状态',
    description: '轮询或获取指定 jobId 的最新状态、实时进度 timeline、待审批列表、诊断字段（webIsGenerating/lastMcpToolCallAt/lastMcpToolName/respCount/baselineRespCount/lastProgressAt/idleSinceLastToolMs/pendingNotesCount）与最终回复。可选 waitUntilChangeMs 实现后端长轮询等待变化或终态提前返回。',
    inputSchema: {
      jobId: z.string().min(1),
      waitUntilChangeMs: z.number().int().min(0).max(120_000).optional().describe('可选等待变化毫秒数（默认 0，范围 0~120000）；大于 0 时在 status/progressUpdates/pendingApprovals/response 长度/webIsGenerating/lastMcpToolCallAt 任一变化或进入终态时提前返回'),
    },
  },
  async ({ jobId, waitUntilChangeMs = 0 }) => {
    const res = withSubagentDiagnostics(await orchestrator.getJobStatus(jobId, { waitUntilChangeMs }));
    return {
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  'gemini_subagent_steer',
  {
    title: '向运行中的子代理发送中途引导指令',
    description: '通过本地 MCP 的 owner_notes 机制向正在执行任务的网页端 Gemini 发送补充要求或纠偏指令（依赖网页端下一次 MCP 工具调用带回）；可选 fallbackToUia 在网页未生成时通过 UIA 同线程追加跟进消息。',
    inputSchema: {
      jobId: z.string().min(1),
      text: z.string().min(1),
      mode: z.enum(['steer', 'note']).optional().describe('默认 steer'),
      fallbackToUia: z.boolean().optional().describe('当网页端未在生成（webIsGenerating=false）时，是否通过 UIA 在同一对话线程追加简短跟进消息，默认 false'),
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  async ({ jobId, text, mode = 'steer', fallbackToUia = false }) => {
    const res = await orchestrator.steerJob(jobId, text, mode, { fallbackToUia });
    return {
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  'gemini_subagent_cancel',
  {
    title: '取消网页端 Gemini 子代理任务',
    description: '停止网页端 Gemini 当前生成，并终止该会话下所有运行中的本地 MCP 命令。',
    inputSchema: {
      jobId: z.string().min(1),
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  async ({ jobId }) => {
    const res = await orchestrator.cancelJob(jobId);
    return {
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  'gemini_web_probe',
  {
    title: '探测单账号网页端 Gemini 与本地 MCP 状态',
    description: '检查 Windows UIA 能否检测到已打开的网页端 Gemini 窗口与输入框，以及可选自动启动浏览器打开 Gemini。',
    inputSchema: {
      autoLaunch: z.boolean().optional().describe('未检测到窗口时是否自动启动浏览器打开 Gemini Web'),
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  async ({ autoLaunch = false }) => {
    const web = autoLaunch ? await driver.ensureReady({ autoLaunch: true }) : await driver.probe();
    const health = await localMcp.probeHealth().catch(() => null);
    const result = {
      geminiWeb: web,
      localMcpRunning: Boolean(health?.ok),
      localMcpHealth: health,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  },
);

server.registerTool(
  'bridge_manage_workspaces',
  {
    title: '管理本地 MCP 工作区与权限策略',
    description: '查询、添加、移除、设置默认工作区，或更新工作区三态权限策略（read / write / delete / git_write / git_push / command）。',
    inputSchema: {
      action: z.enum(['list', 'add', 'remove', 'set_default', 'set_policy', 'set_drive_roots']),
      path: z.string().optional(),
      name: z.string().optional(),
      projectId: z.string().optional(),
      makeDefault: z.boolean().optional(),
      allowed: z.boolean().optional(),
      policy: z.record(z.string(), z.unknown()).optional(),
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  async (args) => {
    await localMcp.ensureRunning();
    let result;
    switch (args.action) {
      case 'list': {
        const st = await localMcp.internalRequest('GET', '/internal/status');
        result = { workspaces: st.workspaces, policies: st.policies };
        break;
      }
      case 'add':
        result = await localMcp.internalRequest('POST', '/internal/workspaces/add', {
          path: args.path,
          name: args.name,
          makeDefault: Boolean(args.makeDefault),
        });
        break;
      case 'remove':
        result = await localMcp.internalRequest('POST', '/internal/workspaces/remove', {
          projectId: args.projectId,
        });
        break;
      case 'set_default':
        result = await localMcp.internalRequest('POST', '/internal/workspaces/default', {
          projectId: args.projectId,
        });
        break;
      case 'set_policy':
        result = await localMcp.internalRequest('POST', '/internal/policies/save', {
          projectId: args.projectId,
          policy: args.policy || {},
        });
        break;
      case 'set_drive_roots':
        result = await localMcp.internalRequest('POST', '/internal/workspaces/drive-roots', {
          allowed: Boolean(args.allowed),
        });
        break;
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  },
);

server.registerTool(
  'bridge_manage_approvals',
  {
    title: '管理本地 MCP 审批队列',
    description: '列出或处理待审批请求（allow_once / allow_similar / allow_all / deny / cancel）。',
    inputSchema: {
      action: z.enum(['list', 'decide']),
      id: z.string().optional(),
      decision: z.enum(['allow_once', 'allow_similar', 'allow_all', 'deny', 'cancel']).optional(),
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  async ({ action, id, decision }) => {
    await localMcp.ensureRunning();
    const result = action === 'list'
      ? await localMcp.internalRequest('GET', '/internal/approvals')
      : await localMcp.internalRequest('POST', '/internal/approvals/decide', { id, decision });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  },
);

server.registerTool(
  'bridge_local_mcp_control',
  {
    title: '启停与配置本地 MCP 服务',
    description: '查询、配置、启动、停止或重启内置升级版 Streamable HTTP 本地 MCP 服务。',
    inputSchema: {
      action: z.enum(['status', 'start', 'stop', 'restart', 'configure']),
      port: z.number().int().min(1024).max(65535).optional(),
      publicUrl: z.string().optional(),
      publicMode: z.enum(['external', 'relay']).optional(),
      relayServerUrl: z.string().optional(),
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  async ({ action, port, publicUrl, publicMode, relayServerUrl }) => {
    const settingsPath = path.join(localMcp.localDataDir, 'settings.json');
    const prevSettings = readJsonSafe(settingsPath, {}) || {};
    const effectivePort = port !== undefined ? Number(port) : Number(prevSettings.port || DEFAULT_LOCAL_MCP_PORT);
    const effectivePublicUrl = publicUrl !== undefined
      ? String(publicUrl).trim().replace(/\/+$/, '')
      : String(prevSettings.publicUrl || DEFAULT_PUBLIC_URL).trim().replace(/\/+$/, '');
    const effectivePublicMode = publicMode !== undefined
      ? publicMode
      : (prevSettings.publicMode === 'relay' ? 'relay' : 'external');
    const effectiveRelayServerUrl = relayServerUrl !== undefined
      ? (String(relayServerUrl).trim().replace(/\/+$/, '') || DEFAULT_RELAY_SERVER_URL)
      : (String(prevSettings.relayServerUrl || DEFAULT_RELAY_SERVER_URL).trim().replace(/\/+$/, '') || DEFAULT_RELAY_SERVER_URL);
    const startOpts = {
      port: effectivePort,
      publicUrl: effectivePublicUrl,
      publicMode: effectivePublicMode,
      relayServerUrl: effectiveRelayServerUrl,
    };
    const nextSettings = {
      ...prevSettings,
      port: effectivePort,
      publicUrl: effectivePublicUrl,
      publicMode: effectivePublicMode,
      relayServerUrl: effectiveRelayServerUrl,
    };
    let result;
    if (action === 'configure') {
      writeJsonAtomic(settingsPath, nextSettings);
      const running = await localMcp.probeHealth(prevSettings.port).catch(() => null);
      if (running?.ok) {
        result = { ok: true, health: await localMcp.restart(startOpts) };
      } else {
        result = { ok: true, saved: nextSettings, health: null };
      }
    } else if (action === 'start') {
      if (
        port !== undefined ||
        publicUrl !== undefined ||
        publicMode !== undefined ||
        relayServerUrl !== undefined
      ) {
        writeJsonAtomic(settingsPath, nextSettings);
      }
      result = { ok: true, health: await localMcp.start(startOpts) };
    } else if (action === 'stop') {
      result = { ok: true, ...(await localMcp.stop()) };
    } else if (action === 'restart') {
      if (
        port !== undefined ||
        publicUrl !== undefined ||
        publicMode !== undefined ||
        relayServerUrl !== undefined
      ) {
        writeJsonAtomic(settingsPath, nextSettings);
      }
      result = { ok: true, health: await localMcp.restart(startOpts) };
    } else {
      result = {
        ok: true,
        health: await localMcp.probeHealth(port ?? effectivePort),
        config: readSavedLocalMcpConfig(),
        runtime: localMcp.getRuntimeInfo().runtime,
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  },
);

// App-only UI helper (hidden from LLM tool list)
server.registerTool(
  'bridge_get_panel_state',
  {
    title: '读取面板完整状态',
    description: '仅面板 UI 使用，返回本地 MCP 连接地址/Secret-URL、网页端探活状态、工作区策略、审批队列与子代理任务。',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const snapshot = await buildDashboardSnapshot();
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: snapshot,
    };
  },
);

// App-only secrets helper (hidden from LLM tool list)
server.registerTool(
  'bridge_get_panel_secrets',
  {
    title: '读取面板连接凭据',
    description: '仅面板 UI 使用，读取本地 MCP OAuth 凭据与 Secret-URL 用于展示和一键复制。',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const creds = readJsonSafe(path.join(localMcp.localDataDir, 'credentials.json'), null);
    const cfg = readSavedLocalMcpConfig();
    const data = {
      exists: Boolean(creds),
      port: cfg.port,
      publicMode: cfg.publicMode,
      publicUrl: cfg.publicUrl,
      effectivePublicUrl: cfg.effectivePublicUrl,
      oauthMcpUrl: cfg.oauthMcpUrl,
      secretMcpUrl: cfg.secretMcpUrl,
      localMcpUrl: `http://127.0.0.1:${cfg.port}/mcp`,
      clientId: creds?.CLIENT_ID || '',
      clientSecret: creds?.CLIENT_SECRET || '',
      loginPassword: creds?.LOGIN_PASSWORD || '',
    };
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: data,
    };
  },
);

// App-only Windows native folder picker (hidden from LLM tool list)
server.registerTool(
  'bridge_pick_workspace_folder',
  {
    title: '弹出系统文件夹选择器',
    description: '仅面板 UI 使用，唤起 Windows 原生文件夹选择窗口，返回用户选中的目录绝对路径。',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    if (process.platform !== 'win32') {
      const data = { ok: false, cancelled: true, path: null, error: '仅支持 Windows 原生文件夹选择弹窗' };
      return { content: [{ type: 'text', text: data.error }], structuredContent: data };
    }
    const ps = [
      "$ProgressPreference = 'SilentlyContinue'",
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      '$form = New-Object System.Windows.Forms.Form',
      '$form.TopMost = $true',
      '$form.ShowInTaskbar = $false',
      '$form.Opacity = 0',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dlg.Description = '选择要交给 Gemini Bridge 托管的项目文件夹'",
      '$dlg.ShowNewFolderButton = $true',
      '$res = $dlg.ShowDialog($form)',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { Write-Output $dlg.SelectedPath }',
      '$form.Dispose()',
    ].join('\n');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    const data = await new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', encoded],
        { timeout: 120_000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve({ ok: false, cancelled: true, path: null, error: err.message });
            return;
          }
          const picked = String(stdout || '').trim();
          if (!picked) {
            resolve({ ok: true, cancelled: true, path: null });
            return;
          }
          resolve({ ok: true, cancelled: false, path: picked });
        },
      );
    });
    return {
      content: [{ type: 'text', text: data.path || 'cancelled' }],
      structuredContent: data,
    };
  },
);

// App-only clipboard helper for sandboxed MCP App iframes (hidden from LLM tool list)
server.registerTool(
  'bridge_copy_to_clipboard',
  {
    title: '写入系统剪贴板',
    description: '仅面板 UI 使用，在 iframe 沙箱禁用 navigator.clipboard 时将文本写入系统剪贴板。',
    inputSchema: {
      text: z.string().min(1).max(16_384),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ text }) => {
    const data = await new Promise((resolve) => {
      let cmd;
      let args;
      let payload;
      if (process.platform === 'win32') {
        cmd = 'clip.exe';
        args = [];
        // clip.exe reads UTF-16LE reliably with BOM or plain ASCII/UTF-16LE; use UTF-16LE + BOM.
        payload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
      } else if (process.platform === 'darwin') {
        cmd = 'pbcopy';
        args = [];
        payload = Buffer.from(text, 'utf8');
      } else {
        cmd = 'xclip';
        args = ['-selection', 'clipboard'];
        payload = Buffer.from(text, 'utf8');
      }
      const child = execFile(cmd, args, { timeout: 5_000, windowsHide: true }, (err) => {
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        resolve({ ok: true });
      });
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(payload);
      }
    });
    return {
      content: [{ type: 'text', text: data.ok ? 'copied' : (data.error || 'failed') }],
      structuredContent: data,
    };
  },
);

// App-only Relay login helper (hidden from LLM tool list)
server.registerTool(
  'bridge_relay_login',
  {
    title: '登录内置固定中转服务',
    description: '仅面板 UI 使用，打开中转服务登录页并通过本机回环回调自动保存固定地址与中转凭证。',
    inputSchema: {
      relayServerUrl: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ relayServerUrl } = {}) => {
    const settingsPath = path.join(localMcp.localDataDir, 'settings.json');
    const relayCredsPath = path.join(localMcp.localDataDir, 'relay-credentials.json');
    const prevSettings = readJsonSafe(settingsPath, {}) || {};
    const targetServerUrl = String(
      relayServerUrl || prevSettings.relayServerUrl || DEFAULT_RELAY_SERVER_URL,
    ).trim().replace(/\/+$/, '') || DEFAULT_RELAY_SERVER_URL;

    const res = await startRelayBrowserLogin({
      relayServerUrl: targetServerUrl,
      openBrowser: true,
      onCredentials: async ({ serverUrl, token, origin, slug }) => {
        writeJsonAtomic(
          relayCredsPath,
          {
            serverUrl,
            token,
            origin,
            slug,
            updatedAt: new Date().toISOString(),
          },
          { mode: 0o600 },
        );
        const cur = readJsonSafe(settingsPath, {}) || {};
        writeJsonAtomic(settingsPath, {
          ...cur,
          publicMode: 'relay',
          relayServerUrl: serverUrl,
          relayOrigin: origin,
          relaySlug: slug,
        });
        const running = await localMcp.probeHealth(cur.port).catch(() => null);
        if (running?.ok) {
          await localMcp.restart({
            port: Number(cur.port || DEFAULT_LOCAL_MCP_PORT),
            publicMode: 'relay',
            relayServerUrl: serverUrl,
          });
        }
      },
    });
    return {
      content: [{ type: 'text', text: res.loginUrl }],
      structuredContent: { ok: res.ok, loginUrl: res.loginUrl, callbackPort: res.callbackPort },
    };
  },
);

// App-only Relay logout helper (hidden from LLM tool list)
server.registerTool(
  'bridge_relay_logout',
  {
    title: '退出内置固定中转登录',
    description: '仅面板 UI 使用，清除本地保存的中转登录凭证与固定域名。',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const settingsPath = path.join(localMcp.localDataDir, 'settings.json');
    const relayCredsPath = path.join(localMcp.localDataDir, 'relay-credentials.json');
    try {
      if (fs.existsSync(relayCredsPath)) fs.unlinkSync(relayCredsPath);
    } catch {
      // ignore
    }
    const cur = readJsonSafe(settingsPath, {}) || {};
    writeJsonAtomic(settingsPath, {
      ...cur,
      relayOrigin: '',
      relaySlug: '',
    });
    const running = await localMcp.probeHealth(cur.port).catch(() => null);
    if (running?.ok && cur.publicMode === 'relay') {
      await localMcp.restart({
        port: Number(cur.port || DEFAULT_LOCAL_MCP_PORT),
        publicMode: 'relay',
        relayServerUrl: cur.relayServerUrl || DEFAULT_RELAY_SERVER_URL,
      });
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { ok: true },
    };
  },
);

// App-only updater tools (hidden from LLM tool list)
server.registerTool(
  'bridge_check_update',
  {
    title: '检查插件更新',
    description: '仅面板 UI 使用，检查 GitHub Releases 最新版本。',
    inputSchema: {
      force: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ force = false } = {}) => {
    const res = await updater.checkForUpdates({ force });
    return {
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  'bridge_apply_update',
  {
    title: '一键更新插件',
    description: '仅面板 UI 使用，下载并校验最新 Release 更新包，自动备份后覆盖插件目录。',
    inputSchema: {
      forceCheck: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ forceCheck = true } = {}) => {
    const res = await updater.applyUpdate({ forceCheck });
    return {
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
