import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ensureDir, readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import {
  DEFAULT_LOCAL_MCP_PORT,
  DEFAULT_PUBLIC_URL,
  DEFAULT_RELAY_SERVER_URL,
  PLUGIN_VERSION,
} from '../common/types.mjs';
import { createCommandRunner } from './command-runner.mjs';
import { createPermissionEngine } from './permission-engine.mjs';
import { createRelayClient } from './relay-client.mjs';
import { registerEditTools } from './tools-edit.mjs';
import { registerFileTools } from './tools-files.mjs';
import { registerGitTools } from './tools-git.mjs';
import { registerRuntimeTools } from './tools-runtime.mjs';
import { createWorkspaceRegistry } from './workspace-registry.mjs';

const LEGACY_LOCAL_MCP_DIR = process.env.GEMINI_LOCAL_MCP_DIR || 'C:\\gemini-local-mcp';

const SERVER_INSTRUCTIONS = `
You are connected to Antigravity Gemini Bridge Local MCP (v${PLUGIN_VERSION}).
Follow these engineering rules when acting as a local coding subagent:
1. Call file_access_scope first if unsure which workspace is active; always pass session_id when provided.
2. Prefer read-only exploration (list_directory, search_files, read_file, read_lines, git_read) before making edits.
3. For modifications, use apply_patch / patch_project_files with expected_sha256 from your read results to guarantee conflict-free edits.
4. For deletions, always run delete_file(mode="preview") first and confirm before mode="trash".
5. Report milestone progress using report_progress so the parent Antigravity agent can observe your steps and deliver steering notes (owner_notes).
6. If a tool returns status="pending", stop and wait for the user to approve the request rather than bypassing it.
`.trim();

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeTimingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readRawBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isLoopbackAddress(addr) {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function migrateLegacySettings(dataDir) {
  const settingsPath = path.join(dataDir, 'settings.json');
  const credsPath = path.join(dataDir, 'credentials.json');
  const legacyTray = readJsonSafe(path.join(LEGACY_LOCAL_MCP_DIR, 'tray-settings.json'), null);
  const legacyCreds = readJsonSafe(path.join(LEGACY_LOCAL_MCP_DIR, 'credentials.json'), null);

  let settings = readJsonSafe(settingsPath, null);
  if (!settings) {
    settings = {
      port: Number(legacyTray?.port || process.env.PORT || DEFAULT_LOCAL_MCP_PORT),
      publicUrl: String(legacyTray?.publicUrl || process.env.PUBLIC_URL || DEFAULT_PUBLIC_URL).replace(/\/+$/, ''),
      legacyProjectDir: typeof legacyTray?.projectDir === 'string' ? legacyTray.projectDir.trim() : '',
    };
    writeJsonAtomic(settingsPath, settings);
  }

  let credentials = readJsonSafe(credsPath, null);
  if (!credentials || !credentials.CLIENT_ID || !credentials.SECRET_URL_TOKEN) {
    credentials = {
      CLIENT_ID: credentials?.CLIENT_ID || legacyCreds?.CLIENT_ID || `mcp_${crypto.randomBytes(12).toString('hex')}`,
      CLIENT_SECRET: credentials?.CLIENT_SECRET || legacyCreds?.CLIENT_SECRET || crypto.randomBytes(24).toString('base64url'),
      LOGIN_PASSWORD: credentials?.LOGIN_PASSWORD || legacyCreds?.LOGIN_PASSWORD || crypto.randomBytes(12).toString('base64url'),
      SECRET_URL_TOKEN: credentials?.SECRET_URL_TOKEN || crypto.randomBytes(32).toString('base64url'),
      createdAt: credentials?.createdAt || new Date().toISOString(),
    };
    writeJsonAtomic(credsPath, credentials, { mode: 0o600 });
  }

  return { settings, credentials, settingsPath, credsPath };
}

function buildMcpInstance({ registry, permissions, commandRunner, dataDir, deleteSecret }) {
  const mcp = new McpServer(
    {
      name: 'antigravity-gemini-bridge-local',
      version: PLUGIN_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  const originalRegisterTool = mcp.registerTool.bind(mcp);
  mcp.registerTool = (name, config, cb) => {
    const wrappedCb = async (args, extra) => {
      const sid = typeof args?.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : null;
      permissions.recordToolCall({ sessionId: sid, toolName: name });
      return await cb(args, extra);
    };
    return originalRegisterTool(name, config, wrappedCb);
  };
  registerFileTools(mcp, { registry, permissions });
  registerEditTools(mcp, { registry, permissions, dataDir, deleteSecret });
  registerGitTools(mcp, { registry, permissions });
  registerRuntimeTools(mcp, { registry, permissions, commandRunner });
  return mcp;
}

export async function createLocalMcpServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(process.cwd(), 'data', 'local-mcp'));
  ensureDir(dataDir);

  const migrated = migrateLegacySettings(dataDir);
  const relayCredsPath = path.join(dataDir, 'relay-credentials.json');
  const savedRelayCreds = readJsonSafe(relayCredsPath, null) || {};
  const port = options.port !== undefined ? Number(options.port) : migrated.settings.port;
  const host = options.host || '127.0.0.1';
  const rawMode = options.publicMode ?? migrated.settings.publicMode ?? 'external';
  const publicMode = rawMode === 'relay' ? 'relay' : 'external';
  const externalPublicUrl = String(
    options.publicUrl !== undefined ? options.publicUrl : (migrated.settings.publicUrl || DEFAULT_PUBLIC_URL),
  ).trim().replace(/\/+$/, '');
  const relayServerUrl = String(
    options.relayServerUrl !== undefined
      ? options.relayServerUrl
      : (migrated.settings.relayServerUrl || savedRelayCreds.serverUrl || DEFAULT_RELAY_SERVER_URL),
  ).trim().replace(/\/+$/, '') || DEFAULT_RELAY_SERVER_URL;
  const relayToken = String(
    options.relayToken !== undefined ? options.relayToken : (savedRelayCreds.token || ''),
  ).trim();
  let relayOrigin = String(
    options.relayOrigin !== undefined
      ? options.relayOrigin
      : (savedRelayCreds.origin || migrated.settings.relayOrigin || ''),
  ).trim().replace(/\/+$/, '');
  const relaySlug = String(savedRelayCreds.slug || migrated.settings.relaySlug || '').trim();
  let relayClient = null;

  if (
    options.port !== undefined ||
    options.publicUrl !== undefined ||
    options.publicMode !== undefined ||
    options.relayServerUrl !== undefined
  ) {
    writeJsonAtomic(migrated.settingsPath, {
      ...migrated.settings,
      port,
      publicMode,
      publicUrl: externalPublicUrl,
      relayServerUrl,
      relayOrigin,
      relaySlug,
    });
  }

  function getEffectivePublicBaseUrl() {
    if (publicMode === 'relay') {
      return String(relayClient?.getState()?.origin || relayOrigin || '').trim().replace(/\/+$/, '');
    }
    return externalPublicUrl;
  }

  function getEndpoints() {
    const base = getEffectivePublicBaseUrl();
    const secretPath = publicMode === 'relay'
      ? `/mcp/${credentials.SECRET_URL_TOKEN}`
      : `/s/${credentials.SECRET_URL_TOKEN}/mcp`;
    return {
      publicBaseUrl: base,
      oauthMcpUrl: base ? `${base}/mcp` : '',
      secretMcpUrl: base ? `${base}${secretPath}` : '',
    };
  }

  function getRelayStatus() {
    const st = relayClient?.getState() || null;
    const activeOrigin = String(st?.origin || relayOrigin || '').trim().replace(/\/+$/, '');
    return {
      enabled: publicMode === 'relay',
      hasToken: Boolean(relayToken),
      serverUrl: relayServerUrl,
      origin: activeOrigin,
      slug: relaySlug,
      state: publicMode !== 'relay' ? 'disabled' : (relayToken ? (st?.state || 'idle') : 'unauthenticated'),
      lastError: st?.lastError || null,
      connectedAt: st?.connectedAt || null,
    };
  }

  const credentials = options.credentials || migrated.credentials;
  const controlToken = options.controlToken || crypto.randomBytes(24).toString('base64url');
  const defaultApprovalWaitMs = Number(options.approvalWaitMs ?? 0);

  const registry = createWorkspaceRegistry({
    dataDir,
    extraProtectedDirs: [LEGACY_LOCAL_MCP_DIR],
  });
  if (options.initialProjectDir) {
    try {
      registry.addProject({ path: options.initialProjectDir, makeDefault: true });
    } catch {
      // ignore invalid initial project
    }
  } else if (registry.listProjects().projects.length === 0 && migrated.settings.legacyProjectDir) {
    try {
      registry.addProject({ path: migrated.settings.legacyProjectDir, makeDefault: true });
    } catch {
      // ignore invalid legacy project dir
    }
  }

  const permissions = createPermissionEngine({ dataDir, defaultApprovalWaitMs });
  const commandRunner = createCommandRunner();
  const deleteSecret = crypto.randomBytes(24).toString('hex');

  const clientsPath = path.join(dataDir, 'registered-clients.json');
  const tokensPath = path.join(dataDir, 'tokens.json');
  let registeredClients = readJsonSafe(clientsPath, []);
  if (!Array.isArray(registeredClients)) registeredClients = [];
  let tokens = readJsonSafe(tokensPath, []);
  if (!Array.isArray(tokens)) tokens = [];
  const authCodes = new Map();

  function saveClients() {
    writeJsonAtomic(clientsPath, registeredClients);
  }
  function saveTokens() {
    const now = Date.now();
    tokens = tokens.filter((t) => t && t.refreshExpiresAt > now);
    writeJsonAtomic(tokensPath, tokens, { mode: 0o600 });
  }

  function findClient(clientId) {
    if (clientId === credentials.CLIENT_ID) {
      return {
        client_id: credentials.CLIENT_ID,
        client_secret: credentials.CLIENT_SECRET,
        client_name: 'Default Gemini Bridge Client',
        redirect_uris: null,
        isBuiltin: true,
      };
    }
    return registeredClients.find((c) => c.client_id === clientId) || null;
  }

  function verifyBearerToken(req) {
    const auth = req.headers.authorization || '';
    if (!auth.toLowerCase().startsWith('bearer ')) return null;
    const token = auth.slice(7).trim();
    if (!token) return null;
    const now = Date.now();
    return tokens.find((t) => t.accessExpiresAt > now && safeTimingEqual(t.accessToken, token)) || null;
  }

  async function handleMcpRequest(req, res) {
    let parsedBody = undefined;
    if (req.method === 'POST') {
      const raw = await readRawBody(req);
      if (raw.trim()) {
        try {
          parsedBody = JSON.parse(raw);
        } catch {
          sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
          return;
        }
      }
    }

    const mcp = buildMcpInstance({ registry, permissions, commandRunner, dataDir, deleteSecret });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      transport.close().catch(() => {});
      mcp.close().catch(() => {});
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  }

  async function handleInternalRequest(req, res, pathname) {
    if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers['x-forwarded-for']) {
      sendJson(res, 403, { ok: false, error: 'Internal control plane is strictly loopback-only' });
      return;
    }
    const provided = req.headers['x-bridge-control-token'];
    if (typeof provided !== 'string' || !safeTimingEqual(provided, controlToken)) {
      sendJson(res, 401, { ok: false, error: 'Invalid control token' });
      return;
    }

    const readBody = async () => {
      const raw = await readRawBody(req);
      return raw.trim() ? JSON.parse(raw) : {};
    };

    try {
      if (req.method === 'GET' && pathname === '/internal/status') {
        const toolActivity = permissions.getToolActivity();
        const ws = registry.listProjects();
        const endpoints = getEndpoints();
        sendJson(res, 200, {
          ok: true,
          version: PLUGIN_VERSION,
          port: actualPort,
          publicMode,
          externalPublicUrl,
          publicBaseUrl: endpoints.publicBaseUrl,
          oauthMcpUrl: endpoints.oauthMcpUrl,
          secretMcpUrl: endpoints.secretMcpUrl,
          relay: getRelayStatus(),
          localOauthMcpUrl: `http://127.0.0.1:${actualPort}/mcp`,
          localSecretMcpUrl: `http://127.0.0.1:${actualPort}/s/${credentials.SECRET_URL_TOKEN}/mcp`,
          workspaces: ws,
          policies: permissions.listPolicies(),
          approvals: permissions.listApprovals(),
          pendingCount: permissions.listApprovals({ status: 'pending' }).length,
          sessions: permissions.listSessions(),
          activeCalls: commandRunner.listActiveCalls(),
          progressUpdates: permissions.listProgress({ limit: 30 }),
          notes: permissions.listNotes(20),
          pendingNotes: permissions.listPendingNotes({ limit: 50 }),
          lastMcpToolCallAt: toolActivity.lastMcpToolCallAt,
          lastMcpToolName: toolActivity.lastMcpToolName,
          sessionToolActivity: toolActivity.bySession,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/internal/workspaces/add') {
        const body = await readBody();
        const added = registry.addProject(body);
        sendJson(res, 200, { ok: true, project: added });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/workspaces/remove') {
        const body = await readBody();
        const resData = registry.removeProject(body.projectId);
        sendJson(res, 200, { ok: true, ...resData });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/workspaces/default') {
        const body = await readBody();
        const proj = registry.setDefaultProject(body.projectId);
        sendJson(res, 200, { ok: true, project: proj });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/workspaces/drive-roots') {
        const body = await readBody();
        const resData = registry.setAllowDriveRoots(body.allowed);
        sendJson(res, 200, { ok: true, ...resData });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/policies/save') {
        const body = await readBody();
        const saved = permissions.savePolicy(body.projectId, body.policy || {}, body.expectedRevision ?? null);
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }
      if (req.method === 'GET' && pathname === '/internal/approvals') {
        sendJson(res, 200, { ok: true, items: permissions.listApprovals() });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/approvals/decide') {
        const body = await readBody();
        const apr = permissions.decideApproval({ id: body.id, decision: body.decision });
        sendJson(res, 200, { ok: true, approval: apr });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/sessions/ticket') {
        const body = await readBody();
        const session = permissions.issueSessionTicket(body);
        sendJson(res, 200, { ok: true, session });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/sessions/mode') {
        const body = await readBody();
        const session = permissions.setSessionMode(body.sessionId, body.mode);
        sendJson(res, 200, { ok: true, session });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/notes') {
        const body = await readBody();
        const note = permissions.enqueueNote(body);
        sendJson(res, 200, { ok: true, note });
        return;
      }
      if (req.method === 'GET' && pathname === '/internal/progress') {
        sendJson(res, 200, { ok: true, items: permissions.listProgress({ limit: 50 }) });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/calls/stop') {
        const body = await readBody();
        if (body.sessionId) {
          const count = commandRunner.stopAllForSession(body.sessionId);
          sendJson(res, 200, { ok: true, stoppedCount: count });
          return;
        }
        sendJson(res, 200, commandRunner.stopCommand(body.id));
        return;
      }

      sendJson(res, 404, { ok: false, error: `Unknown internal route: ${pathname}` });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: err?.code,
      });
    }
  }

  let actualPort = port;
  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
      const pathname = urlObj.pathname;

      if (pathname.startsWith('/internal/')) {
        await handleInternalRequest(req, res, pathname);
        return;
      }

      if (pathname === '/health') {
        const ws = registry.listProjects();
        const def = ws.projects.find((p) => p.id === ws.defaultProjectId) || null;
        sendJson(res, 200, {
          ok: true,
          service: 'antigravity-gemini-bridge-local',
          version: PLUGIN_VERSION,
          port: actualPort,
          publicMode,
          publicBaseUrl: getEffectivePublicBaseUrl(),
          relay: getRelayStatus(),
          projectRoot: def?.path || null,
          projectsCount: ws.projects.length,
          pendingApprovals: permissions.listApprovals({ status: 'pending' }).length,
        });
        return;
      }

      // Secret-URL MCP endpoint (supports both /s/<token>/mcp and relay-compatible /mcp/<token>)
      const secretPrefixLegacy = `/s/${credentials.SECRET_URL_TOKEN}/mcp`;
      const secretPrefixRelay = `/mcp/${credentials.SECRET_URL_TOKEN}`;
      if (pathname === secretPrefixLegacy || pathname === secretPrefixRelay) {
        await handleMcpRequest(req, res);
        return;
      }

      // OAuth 2.0 Discovery metadata
      if (pathname === '/.well-known/oauth-protected-resource') {
        const currentBase = getEffectivePublicBaseUrl();
        sendJson(res, 200, {
          resource: `${currentBase}/mcp`,
          authorization_servers: [currentBase],
          bearer_methods_supported: ['header'],
        });
        return;
      }
      if (pathname === '/.well-known/oauth-authorization-server') {
        const currentBase = getEffectivePublicBaseUrl();
        sendJson(res, 200, {
          issuer: currentBase,
          authorization_endpoint: `${currentBase}/authorize`,
          token_endpoint: `${currentBase}/token`,
          registration_endpoint: `${currentBase}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        });
        return;
      }

      // Dynamic Client Registration
      if (pathname === '/register' && req.method === 'POST') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const clientId = `dyn_${crypto.randomBytes(12).toString('hex')}`;
        const clientSecret = crypto.randomBytes(24).toString('base64url');
        const client = {
          client_id: clientId,
          client_secret: clientSecret,
          client_name: body.client_name || 'Gemini Web Client',
          redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: body.token_endpoint_auth_method || 'none',
        };
        registeredClients.push(client);
        saveClients();
        sendJson(res, 201, client);
        return;
      }

      // OAuth Authorization endpoint
      if (pathname === '/authorize' && req.method === 'GET') {
        const clientId = urlObj.searchParams.get('client_id') || '';
        const redirectUri = urlObj.searchParams.get('redirect_uri') || '';
        const state = urlObj.searchParams.get('state') || '';
        const codeChallenge = urlObj.searchParams.get('code_challenge') || '';
        const codeChallengeMethod = urlObj.searchParams.get('code_challenge_method') || '';
        sendHtml(
          res,
          200,
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Gemini Bridge 授权</title>
          <style>body{font-family:system-ui,sans-serif;max-width:420px;margin:80px auto;padding:24px;border:1px solid #ddd;border-radius:12px}input,button{width:100%;padding:10px;margin-top:10px;box-sizing:border-box}</style>
          </head><body><h3>授权连接 Antigravity Gemini Bridge</h3>
          <form method="POST" action="/authorize">
            <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
            <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
            <input type="hidden" name="state" value="${escapeHtml(state)}">
            <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
            <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
            <label>登录密码 (credentials.json LOGIN_PASSWORD)</label>
            <input type="password" name="password" required autofocus>
            <button type="submit">确认授权</button>
          </form></body></html>`,
        );
        return;
      }

      if (pathname === '/authorize' && req.method === 'POST') {
        const params = new URLSearchParams(await readRawBody(req));
        const password = params.get('password') || '';
        if (!safeTimingEqual(password, credentials.LOGIN_PASSWORD)) {
          sendHtml(res, 403, '<h3>密码错误，请返回重试。</h3>');
          return;
        }
        const redirectUri = params.get('redirect_uri') || '';
        const state = params.get('state') || '';
        const code = crypto.randomBytes(24).toString('base64url');
        authCodes.set(code, {
          clientId: params.get('client_id') || '',
          redirectUri,
          codeChallenge: params.get('code_challenge') || '',
          codeChallengeMethod: params.get('code_challenge_method') || '',
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
        const redirect = new URL(redirectUri);
        redirect.searchParams.set('code', code);
        if (state) redirect.searchParams.set('state', state);
        res.writeHead(302, { Location: redirect.toString() });
        res.end();
        return;
      }

      // OAuth Token endpoint (authorization_code with PKCE S256 + refresh_token)
      if (pathname === '/token' && req.method === 'POST') {
        const raw = await readRawBody(req);
        const contentType = req.headers['content-type'] || '';
        const params = contentType.includes('application/json')
          ? new URLSearchParams(JSON.parse(raw || '{}'))
          : new URLSearchParams(raw);
        const grantType = params.get('grant_type');

        if (grantType === 'authorization_code') {
          const code = params.get('code') || '';
          const entry = authCodes.get(code);
          authCodes.delete(code);
          if (!entry || entry.expiresAt < Date.now()) {
            sendJson(res, 400, { error: 'invalid_grant' });
            return;
          }
          if (entry.codeChallenge && entry.codeChallengeMethod === 'S256') {
            const verifier = params.get('code_verifier') || '';
            const computed = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
            if (!safeTimingEqual(computed, entry.codeChallenge)) {
              sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE mismatch' });
              return;
            }
          }
          const now = Date.now();
          const accessToken = crypto.randomBytes(28).toString('base64url');
          const refreshToken = crypto.randomBytes(28).toString('base64url');
          tokens.push({
            accessToken,
            refreshToken,
            clientId: entry.clientId,
            accessExpiresAt: now + 365 * 24 * 3600 * 1000,
            refreshExpiresAt: now + 730 * 24 * 3600 * 1000,
          });
          saveTokens();
          sendJson(res, 200, {
            access_token: accessToken,
            refresh_token: refreshToken,
            token_type: 'Bearer',
            expires_in: 365 * 24 * 3600,
          });
          return;
        }

        if (grantType === 'refresh_token') {
          const rt = params.get('refresh_token') || '';
          const existing = tokens.find((t) => safeTimingEqual(t.refreshToken, rt));
          if (!existing) {
            sendJson(res, 400, { error: 'invalid_grant' });
            return;
          }
          const now = Date.now();
          existing.accessToken = crypto.randomBytes(28).toString('base64url');
          existing.accessExpiresAt = now + 365 * 24 * 3600 * 1000;
          saveTokens();
          sendJson(res, 200, {
            access_token: existing.accessToken,
            refresh_token: existing.refreshToken,
            token_type: 'Bearer',
            expires_in: 365 * 24 * 3600,
          });
          return;
        }

        sendJson(res, 400, { error: 'unsupported_grant_type' });
        return;
      }

      // Standard OAuth-protected MCP endpoint
      if (pathname === '/mcp') {
        const tokenRec = verifyBearerToken(req);
        if (!tokenRec) {
          const currentBase = getEffectivePublicBaseUrl();
          sendJson(
            res,
            401,
            { error: 'unauthorized' },
            { 'WWW-Authenticate': `Bearer resource_metadata="${currentBase}/.well-known/oauth-protected-resource"` },
          );
          return;
        }
        await handleMcpRequest(req, res);
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve();
    });
  });

  const runtimePath = path.join(dataDir, 'runtime.json');
  const startedAt = new Date().toISOString();

  function writeRuntimeFile() {
    writeJsonAtomic(
      runtimePath,
      {
        pid: process.pid,
        port: actualPort,
        host,
        publicMode,
        publicBaseUrl: getEffectivePublicBaseUrl(),
        controlToken,
        secretUrlToken: credentials.SECRET_URL_TOKEN,
        startedAt,
      },
      { mode: 0o600 },
    );
  }

  writeRuntimeFile();

  if (publicMode === 'relay' && relayToken) {
    relayClient = createRelayClient({
      relayUrl: relayServerUrl,
      relayToken,
      localPort: actualPort,
      onReady: (nextOrigin) => {
        if (!nextOrigin) return;
        relayOrigin = nextOrigin;
        writeRuntimeFile();
        try {
          const curSettings = readJsonSafe(migrated.settingsPath, {}) || {};
          writeJsonAtomic(migrated.settingsPath, {
            ...curSettings,
            relayOrigin: nextOrigin,
          });
          if (fs.existsSync(relayCredsPath)) {
            const curCreds = readJsonSafe(relayCredsPath, {}) || {};
            writeJsonAtomic(
              relayCredsPath,
              { ...curCreds, origin: nextOrigin, updatedAt: new Date().toISOString() },
              { mode: 0o600 },
            );
          }
        } catch {
          // ignore persistence error
        }
      },
    });
    relayClient.start();
  }

  async function close() {
    if (relayClient) {
      await relayClient.stop().catch(() => {});
      relayClient = null;
    }
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    try {
      if (fs.existsSync(runtimePath)) {
        const cur = readJsonSafe(runtimePath, null);
        if (cur?.pid === process.pid) fs.unlinkSync(runtimePath);
      }
    } catch {
      // ignore cleanup error
    }
  }

  return {
    server,
    port: actualPort,
    publicMode,
    get publicBaseUrl() {
      return getEffectivePublicBaseUrl();
    },
    getRelayStatus,
    relayClient,
    controlToken,
    credentials,
    registry,
    permissions,
    commandRunner,
    secretMcpPath: `/s/${credentials.SECRET_URL_TOKEN}/mcp`,
    relaySecretMcpPath: `/mcp/${credentials.SECRET_URL_TOKEN}`,
    close,
  };
}

// Standalone CLI entry
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (prefix) => {
    const found = args.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length).trim() : undefined;
  };
  const dataDir = getArg('--data-dir=');
  const port = getArg('--port=') ? Number(getArg('--port=')) : undefined;
  const publicUrl = getArg('--public-url=');
  const publicMode = getArg('--public-mode=');
  const relayServerUrl = getArg('--relay-server-url=');
  const initialProjectDir = getArg('--project=');

  createLocalMcpServer({ dataDir, port, publicUrl, publicMode, relayServerUrl, initialProjectDir })
    .then((inst) => {
      console.log(`[local-mcp] listening on http://127.0.0.1:${inst.port} (mode: ${inst.publicMode}, public: ${inst.publicBaseUrl})`);
      const onSig = () => {
        inst.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', onSig);
      process.on('SIGTERM', onSig);
    })
    .catch((err) => {
      console.error('[local-mcp] failed to start:', err);
      process.exit(1);
    });
}
