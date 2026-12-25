import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMockGeminiWebDriver } from '../src/driver/mock-driver.mjs';
import { verifyWindowsUiaCompilation } from '../src/driver/win-uia-driver.mjs';
import { createLocalMcpServer } from '../src/local-mcp/server.mjs';
import { createSubagentOrchestrator } from '../src/subagent/orchestrator.mjs';

test('subagent orchestrator: multi-turn thread reuse, steering, takeover, and cancel', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-sub-'));
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const srv = await createLocalMcpServer({ dataDir, port: 0, initialProjectDir: wsDir });

  const localMcpAdapter = {
    async ensureRunning() { return { ok: true }; },
    async internalRequest(method, route, body) {
      const res = await fetch(`http://127.0.0.1:${srv.port}${route}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Bridge-Control-Token': srv.controlToken,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return await res.json();
    },
  };

  try {
    const driver = createMockGeminiWebDriver({
      script: [
        { threadTitle: 'Review Thread', chunks: ['Working...', 'Done reviewing!'] },
        { takeoverReason: 'Allow connector', response: 'Resumed after takeover' },
      ],
    });
    const orch = createSubagentOrchestrator({ driver, localMcp: localMcpAdapter, dataDir });

    const job1 = await orch.runTask({
      task: 'Review auth module',
      projectDir: wsDir,
      sessionId: 'sess-alpha',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(job1.status, 'completed');
    assert.equal(job1.threadTitle, 'Review Thread');
    assert.equal(job1.response, 'Done reviewing!');

    // Second turn reuses same thread and pauses on takeover
    const job2 = await orch.runTask({
      task: 'Follow up check',
      projectDir: wsDir,
      sessionId: 'sess-alpha',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(job2.status, 'awaiting_takeover');
    assert.equal(job2.threadTitle, 'Review Thread');
    assert.equal(driver.dispatchHistory[1].threadTitle, 'Review Thread');

    // Steer and cancel
    const steer = await orch.steerJob(job2.jobId, 'Skip formatting');
    assert.equal(steer.ok, true);
    const cancelled = await orch.cancelJob(job2.jobId);
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('windows UIA C# 5 compiles cleanly via PowerShell 5.1 Add-Type', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only test');
    return;
  }
  const res = await verifyWindowsUiaCompilation();
  assert.equal(res.ok, true, res.error || 'Compilation failed');
  assert.equal(res.typeLoaded, true);
});
