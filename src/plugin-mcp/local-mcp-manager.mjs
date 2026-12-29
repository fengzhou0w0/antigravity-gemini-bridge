import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, readJsonSafe } from '../common/store.mjs';
import { DEFAULT_LOCAL_MCP_PORT } from '../common/types.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCAL_MCP_ENTRY = path.resolve(__dirname, '..', 'local-mcp', 'server.mjs');

export function createLocalMcpManager({ dataDir, serverEntry = LOCAL_MCP_ENTRY }) {
  const localDataDir = path.join(dataDir, 'local-mcp');
  const runtimePath = path.join(localDataDir, 'runtime.json');
  ensureDir(localDataDir);

  function readRuntime() {
    return readJsonSafe(runtimePath, null);
  }

  async function probeHealth(portOverride = null) {
    const rt = readRuntime();
    const port = portOverride || rt?.port || DEFAULT_LOCAL_MCP_PORT;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(800),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async function start({
    port = undefined,
    publicUrl = undefined,
    publicMode = undefined,
    relayServerUrl = undefined,
  } = {}) {
    const running = await probeHealth(port);
    if (running?.ok) return running;

    const args = [serverEntry, `--data-dir=${localDataDir}`];
    if (port) args.push(`--port=${port}`);
    if (publicUrl) args.push(`--public-url=${publicUrl}`);
    if (publicMode) args.push(`--public-mode=${publicMode}`);
    if (relayServerUrl) args.push(`--relay-server-url=${relayServerUrl}`);

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const health = await probeHealth(port);
      if (health?.ok) return health;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('本地 MCP 服务启动超时，未在 6 秒内响应 /health');
  }

  async function stop() {
    const rt = readRuntime();
    if (rt?.pid) {
      try {
        process.kill(rt.pid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const h = await probeHealth(rt?.port);
      if (!h) return { stopped: true };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { stopped: true };
  }

  async function restart(opts = {}) {
    await stop();
    await new Promise((r) => setTimeout(r, 250));
    return await start(opts);
  }

  async function ensureRunning() {
    const health = await probeHealth();
    if (health?.ok) return health;
    return await start();
  }

  async function internalRequest(method, route, body = undefined) {
    const rt = readRuntime();
    if (!rt?.port || !rt?.controlToken) {
      throw new Error('本地 MCP 服务尚未启动或缺少 runtime.json');
    }
    const res = await fetch(`http://127.0.0.1:${rt.port}${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Control-Token': rt.controlToken,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json();
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || `Internal request ${route} failed (${res.status})`);
    }
    return data;
  }

  function getRuntimeInfo() {
    return {
      localDataDir,
      runtimeExists: fs.existsSync(runtimePath),
      runtime: readRuntime(),
    };
  }

  return {
    localDataDir,
    probeHealth,
    start,
    stop,
    restart,
    ensureRunning,
    internalRequest,
    getRuntimeInfo,
  };
}
