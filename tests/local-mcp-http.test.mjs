import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLocalMcpServer } from '../src/local-mcp/server.mjs';

test('local-mcp HTTP: health, OAuth PKCE, Secret-URL MCP 20 tools, and internal security', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-http-'));
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'hello world\nline 2\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ scripts: { ping: 'node -e "console.log(123)"' } }), 'utf8');

  const srv = await createLocalMcpServer({
    dataDir,
    port: 0,
    publicUrl: 'http://127.0.0.1:1',
    initialProjectDir: wsDir,
  });

  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`${baseUrl}/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.projectsCount, 1);

    // 2. Internal control plane rejects missing token & x-forwarded-for
    const badToken = await fetch(`${baseUrl}/internal/status`);
    assert.equal(badToken.status, 401);
    const badFwd = await fetch(`${baseUrl}/internal/status`, {
      headers: {
        'X-Bridge-Control-Token': srv.controlToken,
        'X-Forwarded-For': '1.2.3.4',
      },
    });
    assert.equal(badFwd.status, 403);

    // 3. OAuth 2.0 PKCE flow
    const verifier = crypto.randomBytes(24).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authRes = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: srv.credentials.CLIENT_ID,
        redirect_uri: 'http://127.0.0.1:9999/cb',
        state: 's1',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        password: srv.credentials.LOGIN_PASSWORD,
      }),
    });
    assert.equal(authRes.status, 302);
    const code = new URL(authRes.headers.get('location')).searchParams.get('code');
    assert.ok(code);
    const tokRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
      }),
    });
    const tok = await tokRes.json();
    assert.ok(tok.access_token);

    // 4. Unauthorized /mcp returns 401
    const unauth = await fetch(`${baseUrl}/mcp`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // 5. Connect real MCP Client via Secret-URL
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}${srv.secretMcpPath}`));
    await client.connect(transport);

    const listRes = await client.listTools();
    assert.equal(listRes.tools.length, 20);

    // Read file & verify SHA-256
    const readRes = await client.callTool({ name: 'read_file', arguments: { path: 'hello.txt' } });
    const readData = JSON.parse(readRes.content[0].text);
    assert.equal(readData.ok, true);
    assert.match(readData.content, /hello world/);

    // Allow write policy via internal control plane and apply patch with SHA-256
    const projId = srv.registry.listProjects().defaultProjectId;
    await fetch(`${baseUrl}/internal/policies/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Control-Token': srv.controlToken,
      },
      body: JSON.stringify({ projectId: projId, policy: { write: 'allow', delete: 'allow', command: 'allow' } }),
    });

    // Wrong sha256 rejected
    const badPatch = await client.callTool({
      name: 'apply_patch',
      arguments: {
        path: 'hello.txt',
        expected_sha256: '0'.repeat(64),
        edits: [{ old_text: 'hello', new_text: 'hi' }],
      },
    });
    assert.equal(badPatch.isError, true);

    // Correct sha256 succeeds
    const goodPatch = await client.callTool({
      name: 'apply_patch',
      arguments: {
        path: 'hello.txt',
        expected_sha256: readData.sha256,
        edits: [{ old_text: 'hello world', new_text: 'HELLO BRIDGE' }],
      },
    });
    const goodData = JSON.parse(goodPatch.content[0].text);
    assert.equal(goodData.ok, true);
    assert.match(fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8'), /HELLO BRIDGE/);

    // 2-step delete to trash
    const delPreview = JSON.parse((await client.callTool({
      name: 'delete_file',
      arguments: { path: 'hello.txt', mode: 'preview' },
    })).content[0].text);
    assert.ok(delPreview.confirmation_token);
    const delDone = JSON.parse((await client.callTool({
      name: 'delete_file',
      arguments: { path: 'hello.txt', mode: 'trash', confirmation_token: delPreview.confirmation_token },
    })).content[0].text);
    assert.equal(delDone.ok, true);
    assert.equal(fs.existsSync(path.join(wsDir, 'hello.txt')), false);
    assert.equal(fs.existsSync(delDone.trashed_to), true);

    // report_progress works
    const prg = JSON.parse((await client.callTool({
      name: 'report_progress',
      arguments: { summary: 'Verified all tools', stage: 'verify' },
    })).content[0].text);
    assert.equal(prg.ok, true);

    // run_command works
    const cmdRes = JSON.parse((await client.callTool({
      name: 'run_command',
      arguments: { command: 'node -e "console.log(42)"', timeout_ms: 5000 },
    })).content[0].text);
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.status, 'completed');
    assert.match(cmdRes.stdout, /42/);

    await client.close();
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
