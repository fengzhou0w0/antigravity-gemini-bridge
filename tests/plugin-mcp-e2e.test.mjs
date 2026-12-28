import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createLocalMcpServer } from '../src/local-mcp/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENTRY = path.resolve(__dirname, '..', 'src', 'plugin-mcp', 'index.mjs');

test('plugin-mcp stdio E2E: exposes 9 bridge/subagent tools and panel resource', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-stdio-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY, `--data-dir=${dataDir}`],
  });
  const client = new Client({ name: 'e2e-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    for (const expected of [
      'bridge_local_mcp_control',
      'bridge_manage_approvals',
      'bridge_manage_workspaces',
      'gemini_subagent_cancel',
      'gemini_subagent_run',
      'gemini_subagent_status',
      'gemini_subagent_steer',
      'gemini_web_probe',
      'open_bridge_panel',
    ]) {
      assert.equal(names.includes(expected), true, `Missing tool: ${expected}`);
    }
    const steerTool = tools.tools.find((t) => t.name === 'gemini_subagent_steer');
    assert.ok(steerTool?.inputSchema?.properties?.fallbackToUia, 'gemini_subagent_steer should expose fallbackToUia');
    const statusTool = tools.tools.find((t) => t.name === 'gemini_subagent_status');
    assert.ok(statusTool?.inputSchema?.properties?.waitUntilChangeMs, 'gemini_subagent_status should expose waitUntilChangeMs');
    assert.equal(statusTool.inputSchema.properties.waitUntilChangeMs.minimum, 0);
    assert.equal(statusTool.inputSchema.properties.waitUntilChangeMs.maximum, 120000);
    const resources = await client.listResources();
    assert.equal(
      resources.resources.some((r) => r.uri === 'ui://antigravity-gemini-bridge/panel.html'),
      true,
    );
  } finally {
    await client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('plugin-mcp stdio E2E: gemini_subagent_status exposes diagnostic fields and gemini_subagent_steer returns deliveryChannel + deliveryHint', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-stdio-p1-'));
  const localMcpDir = path.join(dataDir, 'local-mcp');
  fs.mkdirSync(localMcpDir, { recursive: true });
  const localSrv = await createLocalMcpServer({ dataDir: localMcpDir, port: 0 });

  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(dataDir, 'subagent-jobs.json'),
    JSON.stringify([
      {
        jobId: 'subjob_e2e_diag',
        status: 'completed',
        sessionId: 'sess-e2e',
        sessionTicket: 'GB-1111-2222-3333',
        projectId: null,
        threadTitle: 'E2E Diagnostic Thread',
        baselineRespCount: 1,
        respCount: 2,
        webIsGenerating: false,
        lastMcpToolCallAt: nowIso,
        lastMcpToolName: 'read_file',
        lastProgressAt: nowIso,
        idleSinceLastToolMs: 12,
        pendingNotesCount: 0,
        response: 'All done',
        takeoverReason: '',
        progressUpdates: [{ createdAt: nowIso, summary: 'Done' }],
        pendingApprovals: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        elapsedMs: 100,
      },
    ], null, 2),
    'utf8',
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY, `--data-dir=${dataDir}`],
  });
  const client = new Client({ name: 'e2e-p1-test', version: '1.0.0' });
  try {
    await client.connect(transport);

    const statusCall = await client.callTool({
      name: 'gemini_subagent_status',
      arguments: { jobId: 'subjob_e2e_diag', waitUntilChangeMs: 500 },
    });
    const statusData = statusCall.structuredContent || JSON.parse(statusCall.content[0].text);
    assert.equal(statusData.ok, true);
    assert.equal(statusData.webIsGenerating, false);
    assert.equal(statusData.lastMcpToolCallAt, nowIso);
    assert.equal(statusData.lastMcpToolName, 'read_file');
    assert.equal(statusData.respCount, 2);
    assert.equal(statusData.baselineRespCount, 1);
    assert.equal(statusData.lastProgressAt, nowIso);
    assert.equal(typeof statusData.idleSinceLastToolMs, 'number');
    assert.equal(statusData.pendingNotesCount, 0);

    const steerCall = await client.callTool({
      name: 'gemini_subagent_steer',
      arguments: {
        jobId: 'subjob_e2e_diag',
        text: '请补充边界情况说明',
        mode: 'steer',
        fallbackToUia: false,
      },
    });
    const steerData = steerCall.structuredContent || JSON.parse(steerCall.content[0].text);
    assert.equal(steerData.ok, true);
    assert.equal(steerData.deliveryChannel, 'owner_notes');
    assert.match(steerData.deliveryHint, /owner_notes/);
    assert.match(steerData.deliveryHint, /下一次.*MCP.*工具/);
  } finally {
    await client.close();
    await localSrv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
