import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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
