import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import WebSocket from 'ws';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000];
const NON_RETRYABLE_CLOSE_CODES = new Set([4401, 4403]);

export function normalizeRelayHttpUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('Relay server URL is required.');
  if (s.startsWith('https://') || s.startsWith('http://')) {
    return s;
  }
  if (s.startsWith('wss://')) {
    return 'https://' + s.slice('wss://'.length).replace(/\/ws\/tunnel$/i, '');
  }
  if (s.startsWith('ws://')) {
    return 'http://' + s.slice('ws://'.length).replace(/\/ws\/tunnel$/i, '');
  }
  return `https://${s}`;
}

export function normalizeRelayWsUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('Relay server URL is required.');
  if (s.startsWith('https://')) {
    return 'wss://' + s.slice('https://'.length) + '/ws/tunnel';
  }
  if (s.startsWith('http://')) {
    return 'ws://' + s.slice('http://'.length) + '/ws/tunnel';
  }
  if (s.startsWith('wss://') || s.startsWith('ws://')) {
    return /\/ws\/tunnel$/i.test(s) ? s : `${s}/ws/tunnel`;
  }
  return `wss://${s}/ws/tunnel`;
}

function buildHeaderPairs(rawHeaders) {
  const pairs = [];
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const k = String(rawHeaders[i]);
      const v = String(rawHeaders[i + 1]);
      if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
        pairs.push([k, v]);
      }
    }
  }
  return pairs;
}

function toOutgoingHeaders(msgHeaders) {
  const out = {};
  if (!Array.isArray(msgHeaders)) return out;
  for (const item of msgHeaders) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const k = String(item[0]);
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    const v = String(item[1]);
    if (out[lower] !== undefined) {
      out[lower] = `${out[lower]}, ${v}`;
    } else {
      out[lower] = v;
    }
  }
  return out;
}

export function createRelayClient({
  relayUrl,
  relayToken,
  localPort,
  onReady = null,
  onStateChange = null,
} = {}) {
  const serverUrl = normalizeRelayHttpUrl(relayUrl);
  const wsUrl = normalizeRelayWsUrl(relayUrl);
  const token = String(relayToken || '').trim();
  const port = Number(localPort);

  if (!token) {
    throw new Error('Relay token is required.');
  }
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error('Valid localPort is required.');
  }

  let ws = null;
  let stopped = false;
  let state = 'idle';
  let origin = '';
  let lastError = null;
  let connectedAt = null;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let pingTimer = null;
  let pongTimer = null;
  const readyWaiters = new Set();

  function getState() {
    return {
      state,
      serverUrl,
      origin,
      lastError,
      connectedAt,
      reconnectAttempts,
    };
  }

  function setState(nextState, errMsg = null) {
    state = nextState;
    if (errMsg !== undefined) lastError = errMsg;
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(getState());
      } catch {
        // ignore listener errors
      }
    }
  }

  function resolveReadyWaiters(err, value) {
    for (const waiter of readyWaiters) {
      clearTimeout(waiter.timer);
      if (err) waiter.reject(err);
      else waiter.resolve(value);
    }
    readyWaiters.clear();
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  }

  function sendJson(socket, payload) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // socket closing
    }
  }

  function handleReq(socket, msg) {
    const reqId = msg?.id;
    const method = String(msg?.method || 'GET').toUpperCase();
    const reqPath = String(msg?.path || '/');
    const query = String(msg?.query || '');

    // Defense-in-depth: never expose local control plane via relay
    if (reqPath.toLowerCase().startsWith('/internal/') || reqPath.toLowerCase() === '/internal') {
      const bodyBuf = Buffer.from(
        JSON.stringify({ ok: false, error: 'Internal control plane is not accessible via relay' }),
        'utf8',
      );
      sendJson(socket, {
        type: 'res_start',
        id: reqId,
        status: 403,
        headers: [['content-type', 'application/json; charset=utf-8']],
      });
      sendJson(socket, {
        type: 'res_chunk',
        id: reqId,
        data: bodyBuf.toString('base64'),
      });
      sendJson(socket, { type: 'res_end', id: reqId });
      return;
    }

    const target = query ? `${reqPath}?${query}` : reqPath;
    const headers = toOutgoingHeaders(msg?.headers);
    const bodyBuf = msg?.body ? Buffer.from(String(msg.body), 'base64') : null;
    if (bodyBuf && bodyBuf.length > 0) {
      headers['content-length'] = String(bodyBuf.length);
    }

    let ended = false;
    const failOnce = (err) => {
      if (ended) return;
      ended = true;
      sendJson(socket, {
        type: 'res_error',
        id: reqId,
        error: err instanceof Error ? err.message : String(err),
      });
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: target,
        method,
        headers,
        timeout: 120_000,
      },
      (res) => {
        sendJson(socket, {
          type: 'res_start',
          id: reqId,
          status: res.statusCode || 502,
          headers: buildHeaderPairs(res.rawHeaders),
        });
        res.on('data', (chunk) => {
          if (stopped || !chunk || chunk.length === 0) return;
          sendJson(socket, {
            type: 'res_chunk',
            id: reqId,
            data: chunk.toString('base64'),
          });
        });
        res.on('end', () => {
          if (ended) return;
          ended = true;
          sendJson(socket, { type: 'res_end', id: reqId });
        });
        res.on('error', failOnce);
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('Local MCP request timed out'));
    });
    req.on('error', failOnce);

    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempts, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempts += 1;
    setState('reconnecting', lastError);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (stopped) return;
    clearTimers();
    setState(reconnectAttempts > 0 ? 'reconnecting' : 'connecting', null);

    let socket;
    try {
      socket = new WebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        maxPayload: 4 * 1024 * 1024,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      setState('error', lastError);
      scheduleReconnect();
      return;
    }

    ws = socket;

    socket.on('open', () => {
      if (stopped || ws !== socket) return;
      pingTimer = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
          socket.ping();
        } catch {
          return;
        }
        if (pongTimer) clearTimeout(pongTimer);
        pongTimer = setTimeout(() => {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
        }, 20_000);
      }, 25_000);
    });

    socket.on('pong', () => {
      if (pongTimer) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
    });

    socket.on('message', (data, isBinary) => {
      if (isBinary || stopped || ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (msg?.type === 'ready') {
        origin = String(msg.origin || '').trim().replace(/\/+$/, '');
        connectedAt = new Date().toISOString();
        reconnectAttempts = 0;
        lastError = null;
        setState('connected', null);
        if (typeof onReady === 'function') {
          try {
            onReady(origin);
          } catch {
            // ignore
          }
        }
        resolveReadyWaiters(null, origin);
      } else if (msg?.type === 'req') {
        handleReq(socket, msg);
      }
    });

    socket.on('error', (err) => {
      if (ws !== socket) return;
      lastError = err instanceof Error ? err.message : String(err);
    });

    socket.on('close', (code, reasonBuf) => {
      if (ws !== socket) return;
      clearTimers();
      ws = null;
      if (stopped) {
        setState('stopped', null);
        resolveReadyWaiters(new Error('Relay client stopped.'));
        return;
      }
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      if (NON_RETRYABLE_CLOSE_CODES.has(code)) {
        lastError = reason || `Relay connection rejected (code ${code})`;
        setState('error', lastError);
        resolveReadyWaiters(new Error(lastError));
        return;
      }
      if (!lastError && reason) lastError = reason;
      if (!lastError && code && code !== 1000) lastError = `Relay closed (code ${code})`;
      scheduleReconnect();
    });
  }

  function start() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    stopped = false;
    connect();
  }

  function waitReady(timeoutMs = 15_000) {
    if (state === 'connected' && origin) {
      return Promise.resolve(origin);
    }
    if (stopped) {
      return Promise.reject(new Error('Relay client is stopped.'));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          readyWaiters.delete(waiter);
          reject(new Error(lastError || 'Timed out waiting for relay connection.'));
        }, timeoutMs),
      };
      readyWaiters.add(waiter);
    });
  }

  async function stop() {
    stopped = true;
    clearTimers();
    resolveReadyWaiters(new Error('Relay client stopped.'));
    const current = ws;
    ws = null;
    if (current) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            current.terminate();
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
        current.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          current.close(1000, 'Client stopping');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    setState('stopped', null);
  }

  return {
    start,
    waitReady,
    stop,
    getState,
  };
}

let activeLoginServer = null;

function openUrlInBrowser(url) {
  try {
    if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
    } else if (process.platform === 'darwin') {
      execFile('open', [url], () => {});
    } else {
      execFile('xdg-open', [url], () => {});
    }
  } catch {
    // ignore browser launch failure; loginUrl is still returned to caller
  }
}

export async function startRelayBrowserLogin({
  relayServerUrl,
  onCredentials,
  openBrowser = true,
} = {}) {
  const httpBase = normalizeRelayHttpUrl(relayServerUrl);
  const nonce = crypto.randomBytes(16).toString('base64url');

  if (activeLoginServer) {
    try {
      activeLoginServer.close();
    } catch {
      // ignore
    }
    activeLoginServer = null;
  }

  let closed = false;
  let autoCloseTimer = null;

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const urlObj = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      if (urlObj.pathname !== '/relay-callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const state = urlObj.searchParams.get('state') || '';
      const token = urlObj.searchParams.get('token') || '';
      const originRaw = (urlObj.searchParams.get('origin') || '').trim().replace(/\/+$/, '');
      const slug = (urlObj.searchParams.get('slug') || '').trim();

      const originValid = originRaw.startsWith('https://') || originRaw.startsWith('http://');
      if (state !== nonce || !token.startsWith('gbr_') || !originValid) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Invalid relay login callback.');
        return;
      }

      if (typeof onCredentials === 'function') {
        await onCredentials({
          serverUrl: httpBase,
          token,
          origin: originRaw,
          slug,
        });
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        "<!doctype html><html lang='zh-CN'><meta charset='utf-8'><body style='font-family:sans-serif;" +
          "background:#0d1017;color:#eef1f7;display:flex;align-items:center;justify-content:center;" +
          "height:100vh;margin:0'><div style='text-align:center'><h2>已连接固定中转</h2>" +
          "<p>固定地址已自动保存回 Antigravity Gemini Bridge，你可以关闭此标签页。</p></div></body></html>",
      );
      close();
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Failed saving relay credentials.');
    }
  });

  function close() {
    if (closed) return;
    closed = true;
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    if (activeLoginServer === server) {
      activeLoginServer = null;
    }
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    server.close(() => {});
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  activeLoginServer = server;
  autoCloseTimer = setTimeout(close, 5 * 60 * 1000);
  if (autoCloseTimer.unref) autoCloseTimer.unref();

  const addr = server.address();
  const callbackPort = typeof addr === 'object' && addr ? addr.port : 0;
  const qs = new URLSearchParams({
    local_port: String(callbackPort),
    local_state: nonce,
  });
  const loginUrl = `${httpBase}/?${qs.toString()}`;

  if (openBrowser) {
    openUrlInBrowser(loginUrl);
  }

  return {
    ok: true,
    loginUrl,
    callbackPort,
    close,
  };
}
