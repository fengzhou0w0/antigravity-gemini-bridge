import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  normalizeRelayHttpUrl,
  normalizeRelayWsUrl,
  startRelayBrowserLogin,
} from '../src/local-mcp/relay-client.mjs';
import { createLocalMcpServer } from '../src/local-mcp/server.mjs';

test('relay URL normalizers handle http/https/ws/wss and bare hosts', () => {
  assert.equal(normalizeRelayHttpUrl('relay.gemini-bridge.bar/'), 'https://relay.gemini-bridge.bar');
  assert.equal(normalizeRelayHttpUrl('wss://relay.example.com/ws/tunnel'), 'https://relay.example.com');
  assert.equal(normalizeRelayWsUrl('https://relay.gemini-bridge.bar/'), 'wss://relay.gemini-bridge.bar/ws/tunnel');
  assert.equal(normalizeRelayWsUrl('http://127.0.0.1:8080'), 'ws://127.0.0.1:8080/ws/tunnel');
  assert.equal(normalizeRelayWsUrl('ws://127.0.0.1:8080/ws/tunnel'), 'ws://127.0.0.1:8080/ws/tunnel');
});

test('relay client handshakes, forwards /mcp/<token>, updates OAuth metadata, and blocks /internal/*', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-relay-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'hi relay', 'utf8');

  const assignedOrigin = 'https://demo-user.relay.test';
  let activeSocket = null;
  let capturedAuthHeader = '';
  const pending = new Map();

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws/tunnel' });
  await new Promise((resolve) => wss.once('listening', resolve));
  const wsPort = wss.address().port;

  let socketReadyResolve;
  const socketReady = new Promise((resolve) => {
    socketReadyResolve = resolve;
  });

  wss.on('connection', (ws, req) => {
    activeSocket = ws;
    capturedAuthHeader = req.headers.authorization || '';
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      const entry = pending.get(msg.id);
      if (!entry) return;
      if (msg.type === 'res_start') {
        entry.status = msg.status;
        entry.headers = msg.headers || [];
      } else if (msg.type === 'res_chunk') {
        entry.chunks.push(Buffer.from(msg.data || '', 'base64'));
      } else if (msg.type === 'res_end') {
        pending.delete(msg.id);
        entry.resolve({
          status: entry.status,
          headers: entry.headers,
          body: Buffer.concat(entry.chunks).toString('utf8'),
        });
      } else if (msg.type === 'res_error') {
        pending.delete(msg.id);
        entry.reject(new Error(msg.error || 'relay res_error'));
      }
    });
    ws.send(JSON.stringify({ type: 'ready', origin: assignedOrigin }));
    socketReadyResolve();
  });

  function sendRelayReq({ id, method = 'GET', reqPath = '/', headers = [], body = '' }) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`relay request ${id} timed out`));
      }, 5000);
      pending.set(id, {
        status: 0,
        headers: [],
        chunks: [],
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      activeSocket.send(
        JSON.stringify({
          type: 'req',
          id,
          method,
          path: reqPath,
          query: '',
          headers,
          body: body ? Buffer.from(body, 'utf8').toString('base64') : '',
        }),
      );
    });
  }

  let mcpServer = null;
  try {
    mcpServer = await createLocalMcpServer({
      dataDir,
      port: 0,
      publicMode: 'relay',
      relayServerUrl: `http://127.0.0.1:${wsPort}`,
      relayToken: 'gbr_test_token_12345',
      initialProjectDir: workspaceDir,
    });

    await socketReady;
    await mcpServer.relayClient.waitReady(5000);
    assert.equal(capturedAuthHeader, 'Bearer gbr_test_token_12345');
    assert.equal(mcpServer.publicBaseUrl, assignedOrigin);

    // OAuth metadata dynamically uses the relay-assigned origin
    const metaRes = await sendRelayReq({
      id: 'req-meta',
      method: 'GET',
      reqPath: '/.well-known/oauth-protected-resource',
    });
    assert.equal(metaRes.status, 200);
    const meta = JSON.parse(metaRes.body);
    assert.equal(meta.resource, `${assignedOrigin}/mcp`);

    // Relay-compatible /mcp/<secretToken> endpoint works
    const mcpRes = await sendRelayReq({
      id: 'req-mcp',
      method: 'POST',
      reqPath: mcpServer.relaySecretMcpPath,
      headers: [
        ['content-type', 'application/json'],
        ['accept', 'application/json, text/event-stream'],
      ],
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'file_access_scope', arguments: {} },
      }),
    });
    assert.equal(mcpRes.status, 200);
    assert.ok(mcpRes.body.includes('ws') || mcpRes.body.includes('projects'));

    // Defense-in-depth: /internal/* is blocked with 403 over relay
    const internalRes = await sendRelayReq({
      id: 'req-internal',
      method: 'GET',
      reqPath: '/internal/status',
      headers: [['x-bridge-control-token', mcpServer.controlToken]],
    });
    assert.equal(internalRes.status, 403);
    assert.ok(internalRes.body.includes('Internal control plane'));
  } finally {
    if (mcpServer) await mcpServer.close();
    wss.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('startRelayBrowserLogin validates nonce and gbr_ token before accepting callback', async () => {
  let saved = null;
  const login = await startRelayBrowserLogin({
    relayServerUrl: 'https://relay.gemini-bridge.bar',
    openBrowser: false,
    onCredentials: async (creds) => {
      saved = creds;
    },
  });

  try {
    const loginUrl = new URL(login.loginUrl);
    const port = loginUrl.searchParams.get('local_port');
    const state = loginUrl.searchParams.get('local_state');
    assert.equal(Number(port), login.callbackPort);
    assert.ok(state);

    // Invalid state -> 400
    const badStateRes = await fetch(
      `http://127.0.0.1:${port}/relay-callback?state=wrong&token=gbr_abc123&origin=https://u.relay.test`,
    );
    assert.equal(badStateRes.status, 400);
    assert.equal(saved, null);

    // Invalid token prefix -> 400
    const badTokRes = await fetch(
      `http://127.0.0.1:${port}/relay-callback?state=${encodeURIComponent(state)}&token=bad_tok&origin=https://u.relay.test`,
    );
    assert.equal(badTokRes.status, 400);
    assert.equal(saved, null);

    // Valid callback -> 200 and invokes onCredentials
    const okRes = await fetch(
      `http://127.0.0.1:${port}/relay-callback?state=${encodeURIComponent(state)}&token=gbr_valid_999&origin=https://u.relay.test/&slug=u`,
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(saved, {
      serverUrl: 'https://relay.gemini-bridge.bar',
      token: 'gbr_valid_999',
      origin: 'https://u.relay.test',
      slug: 'u',
    });
  } finally {
    login.close();
  }
});
