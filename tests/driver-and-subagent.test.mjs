import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../src/common/types.mjs';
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

test('subagent orchestrator: single-account lease rejects concurrent runTask with BUSY, supports queue, and releases on terminal states', async () => {
  assert.equal(ERROR_CODES.BUSY, 'BUSY');
  assert.equal(ERROR_CODES.WEB_GENERATING, 'WEB_GENERATING');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-sub-busy-'));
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
    let releaseFirstPoll;
    const firstPollReached = new Promise((resolve) => {
      releaseFirstPoll = resolve;
    });
    let allowFirstToFinish;
    const waitFirstToFinish = new Promise((resolve) => {
      allowFirstToFinish = resolve;
    });

    const driver = createMockGeminiWebDriver({
      script: [
        {
          threadTitle: 'Busy Thread 1',
          chunks: ['Working...', 'First done'],
          async onPoll(n) {
            if (n === 1) {
              releaseFirstPoll();
              await waitFirstToFinish;
            }
          },
        },
        { threadTitle: 'Queued Thread 2', response: 'Second done' },
        { takeoverReason: 'Allow connector', response: 'After takeover' },
        { threadTitle: 'Post Cancel Thread', response: 'Third done' },
      ],
    });
    const orch = createSubagentOrchestrator({ driver, localMcp: localMcpAdapter, dataDir });

    const job1Promise = orch.runTask({
      task: 'Long running task 1',
      projectDir: wsDir,
      sessionId: 'sess-1',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    await firstPollReached;

    // Default busyPolicy ('reject') must return BUSY + activeJobId without hijacking browser
    const rejected = await orch.runTask({
      task: 'Concurrent task should be rejected',
      projectDir: wsDir,
      sessionId: 'sess-2',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, 'busy');
    assert.equal(rejected.errorCode, ERROR_CODES.BUSY);
    assert.ok(rejected.activeJobId && rejected.activeJobId.startsWith('subjob_'));
    assert.match(rejected.error, /单账号|进行中/);
    assert.equal(driver.dispatchHistory.length, 1);

    // Optional busyPolicy: 'queue' waits for job1 to finish
    const queuedPromise = orch.runTask({
      task: 'Queued task 2',
      projectDir: wsDir,
      sessionId: 'sess-2',
      busyPolicy: 'queue',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(driver.dispatchHistory.length, 1);

    allowFirstToFinish();
    const [job1, job2] = await Promise.all([job1Promise, queuedPromise]);
    assert.equal(job1.status, 'completed');
    assert.equal(rejected.activeJobId, job1.jobId);
    assert.equal(job2.status, 'completed');
    assert.equal(job2.response, 'Second done');
    assert.equal(driver.dispatchHistory.length, 2);

    // Lease stays held during awaiting_takeover and releases on cancelJob
    const job3 = await orch.runTask({
      task: 'Takeover task',
      projectDir: wsDir,
      sessionId: 'sess-3',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(job3.status, 'awaiting_takeover');

    const busyDuringTakeover = await orch.runTask({
      task: 'Should be rejected during takeover',
      projectDir: wsDir,
      sessionId: 'sess-4',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(busyDuringTakeover.ok, false);
    assert.equal(busyDuringTakeover.status, 'busy');
    assert.equal(busyDuringTakeover.errorCode, ERROR_CODES.BUSY);
    assert.equal(busyDuringTakeover.activeJobId, job3.jobId);
    assert.equal(driver.dispatchHistory.length, 3);

    await orch.cancelJob(job3.jobId);

    const job4 = await orch.runTask({
      task: 'Runs after cancel releases lease',
      projectDir: wsDir,
      sessionId: 'sess-4',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(job4.status, 'completed');
    assert.equal(job4.response, 'Third done');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent orchestrator: two-sample completion debounce in runTask and getJobStatus, plus WEB_GENERATING lease release', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-sub-debounce-'));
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
    let dispatchCount = 0;
    let pollIdx = 0;
    const scriptedPolls = [
      // Job 1: single false completed -> back to generating -> 1st stable -> 2nd stable (completes on poll 4)
      { ok: true, phase: 'completed', isGenerating: false, respCount: 1, userCount: 1, threadTitle: 'Debounce Thread', text: 'Premature chunk' },
      { ok: true, phase: 'running', isGenerating: true, respCount: 1, userCount: 1, threadTitle: 'Debounce Thread', text: 'Premature chunk + more' },
      { ok: true, phase: 'completed', isGenerating: false, respCount: 1, userCount: 1, threadTitle: 'Debounce Thread', text: 'Final stable text' },
      { ok: true, phase: 'completed', isGenerating: false, respCount: 1, userCount: 1, threadTitle: 'Debounce Thread', text: 'Final stable text' },
      // Job 2: returns running after short waitMs, then getJobStatus requires 2 consecutive identical completed samples
      { ok: true, phase: 'running', isGenerating: true, respCount: 2, userCount: 2, threadTitle: 'Status Thread', text: 'Streaming...' },
      { ok: true, phase: 'completed', isGenerating: false, respCount: 2, userCount: 2, threadTitle: 'Status Thread', text: 'Status final text' },
      { ok: true, phase: 'completed', isGenerating: false, respCount: 2, userCount: 2, threadTitle: 'Status Thread', text: 'Status final text' },
    ];

    const customDriver = {
      kind: 'custom-debounce-mock',
      async ensureReady() { return { ok: true, running: true, hasComposer: true }; },
      async dispatch() {
        dispatchCount += 1;
        if (dispatchCount === 3) {
          throw new Error('WEB_GENERATING: Gemini Web is still generating a response');
        }
        return {
          ok: true,
          baselineUserCount: dispatchCount - 1,
          baselineRespCount: dispatchCount - 1,
          threadTitle: dispatchCount === 1 ? 'Debounce Thread' : 'Status Thread',
        };
      },
      async pollTurn() {
        const res = scriptedPolls[Math.min(pollIdx, scriptedPolls.length - 1)];
        pollIdx += 1;
        return res;
      },
      async cancel() { return { ok: true }; },
    };

    const orch = createSubagentOrchestrator({ driver: customDriver, localMcp: localMcpAdapter, dataDir });

    const job1 = await orch.runTask({
      task: 'Check two-sample debounce',
      projectDir: wsDir,
      sessionId: 'sess-debounce',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(job1.status, 'completed');
    assert.equal(job1.response, 'Final stable text');
    assert.equal(pollIdx, 4);

    // Job 2 times out in running state so we can test getJobStatus two-sample debounce + anti-crosstalk
    const job2 = await orch.runTask({
      task: 'Check getJobStatus debounce',
      projectDir: wsDir,
      sessionId: 'sess-status',
      pollIntervalMs: 50,
      waitMs: 10,
    });
    assert.equal(job2.status, 'running');

    // Still busy while job2 is running
    const blocked = await orch.runTask({
      task: 'Should not crosstalk with job2',
      projectDir: wsDir,
      sessionId: 'sess-other',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'busy');
    assert.equal(blocked.errorCode, ERROR_CODES.BUSY);
    assert.equal(blocked.activeJobId, job2.jobId);

    // 1st getJobStatus sees completed once -> must stay running (not completed yet)
    const st1 = await orch.getJobStatus(job2.jobId);
    assert.equal(st1.ok, true);
    assert.equal(st1.status, 'running');
    assert.equal(st1.response, 'Status final text');

    // 2nd getJobStatus sees same completed text consecutively -> transitions to completed and releases lease
    const st2 = await orch.getJobStatus(job2.jobId);
    assert.equal(st2.ok, true);
    assert.equal(st2.status, 'completed');
    assert.equal(st2.response, 'Status final text');

    // Job 3 triggers WEB_GENERATING from driver.dispatch -> returns failed + WEB_GENERATING and releases lease
    const job3 = await orch.runTask({
      task: 'Dispatch while web is generating',
      projectDir: wsDir,
      sessionId: 'sess-web-gen',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(job3.status, 'failed');
    assert.equal(job3.errorCode, ERROR_CODES.WEB_GENERATING);

    // Lease was released after failed dispatch, so next call is not BUSY
    const job4 = await orch.runTask({
      task: 'After WEB_GENERATING failure',
      projectDir: wsDir,
      sessionId: 'sess-after-fail',
      pollIntervalMs: 10,
      waitMs: 2000,
    });
    assert.equal(job4.status, 'completed');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent orchestrator: cancelJob aborts running runTask immediately, guards post-cancel state, and outer catch marks enqueued job failed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-sub-cancel-'));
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
    // 1) Pre-aborted signal at runTask entry
    let dispatchCount = 0;
    let cancelCalls = 0;
    let pollCalls = 0;
    let releaseFirstPoll;
    const firstPollStarted = new Promise((r) => { releaseFirstPoll = r; });
    let finishInflightPoll;
    const waitInflightPoll = new Promise((r) => { finishInflightPoll = r; });

    const customDriver = {
      kind: 'cancel-test-mock',
      async ensureReady() { return { ok: true, running: true, hasComposer: true }; },
      async dispatch({ sessionId }) {
        dispatchCount += 1;
        return { ok: true, baselineUserCount: dispatchCount - 1, baselineRespCount: dispatchCount - 1, threadTitle: `Thread ${sessionId}` };
      },
      async pollTurn() {
        pollCalls += 1;
        if (dispatchCount === 1) {
          return { ok: true, phase: 'running', isGenerating: true, respCount: 1, threadTitle: 'Sleeping Thread', text: 'Working...' };
        }
        if (dispatchCount === 2) {
          releaseFirstPoll();
          await waitInflightPoll;
          return { ok: true, phase: 'completed', isGenerating: false, respCount: 2, threadTitle: 'Inflight Thread', text: 'Should not overwrite cancelled' };
        }
        if (dispatchCount === 3) {
          throw new Error('Synthetic pollTurn crash');
        }
        return { ok: true, phase: 'completed', isGenerating: false, respCount: 4, threadTitle: 'Recovered Thread', text: 'Recovered ok' };
      },
      async cancel() {
        cancelCalls += 1;
        return { ok: true };
      },
    };

    const orch = createSubagentOrchestrator({ driver: customDriver, localMcp: localMcpAdapter, dataDir });

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedEarly = await orch.runTask({
      task: 'Should not dispatch',
      projectDir: wsDir,
      sessionId: 'sess-pre-abort',
      signal: preAborted.signal,
    });
    assert.equal(abortedEarly.ok, false);
    assert.equal(abortedEarly.status, 'cancelled');
    assert.equal(abortedEarly.errorCode, ERROR_CODES.ABORTED);
    assert.equal(dispatchCount, 0);

    // 2) cancelJob interrupts runTask while sleeping in poll loop (long pollIntervalMs)
    const t0 = Date.now();
    const runningPromise = orch.runTask({
      task: 'Long sleeping poll',
      projectDir: wsDir,
      sessionId: 'sess-sleep-cancel',
      pollIntervalMs: 5_000,
      waitMs: 10_000,
    });
    while (orch.listJobs().length === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const job1Id = orch.listJobs()[0].jobId;
    await new Promise((r) => setTimeout(r, 30));
    const cancelRes = await orch.cancelJob(job1Id);
    const job1Res = await runningPromise;
    const elapsed = Date.now() - t0;

    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(job1Res.status, 'cancelled');
    assert.equal(cancelCalls, 1, 'runTask must not call driver.cancel() a second time after cancelJob');
    assert.equal(pollCalls, 1, 'runTask must exit immediately without extra pollTurn');
    assert.ok(elapsed < 2_500, `Expected quick abort, took ${elapsed}ms`);

    // 3) cancelJob during in-flight pollTurn: returning poll must not overwrite cancelled status
    const inflightPromise = orch.runTask({
      task: 'In-flight poll cancel',
      projectDir: wsDir,
      sessionId: 'sess-inflight-cancel',
      pollIntervalMs: 10,
      waitMs: 5_000,
    });
    await firstPollStarted;
    const job2Id = orch.listJobs()[0].jobId;
    const cancel2 = await orch.cancelJob(job2Id);
    assert.equal(cancel2.status, 'cancelled');
    finishInflightPoll();
    const job2Res = await inflightPromise;
    assert.equal(job2Res.status, 'cancelled');
    assert.equal(orch.listJobs().find((j) => j.jobId === job2Id)?.status, 'cancelled');

    // 4) Outer catch marks enqueued job as failed and releases lease
    await assert.rejects(
      () => orch.runTask({
        task: 'Crash during poll',
        projectDir: wsDir,
        sessionId: 'sess-crash',
        pollIntervalMs: 10,
        waitMs: 2_000,
      }),
      /Synthetic pollTurn crash/,
    );
    const crashedJob = orch.listJobs().find((j) => j.sessionId === 'sess-crash');
    assert.ok(crashedJob);
    assert.equal(crashedJob.status, 'failed');
    assert.match(crashedJob.error, /Synthetic pollTurn crash/);

    // Lease was released despite crash
    const recovered = await orch.runTask({
      task: 'Recover after crash',
      projectDir: wsDir,
      sessionId: 'sess-recover',
      pollIntervalMs: 10,
      waitMs: 2_000,
    });
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.response, 'Recovered ok');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent orchestrator & local-mcp: diagnostics fields, /internal/status activity, and steer deliveryHint + fallbackToUia', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-sub-diag-'));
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

  async function callLocalMcpTool(name, args) {
    const res = await fetch(`http://127.0.0.1:${srv.port}${srv.secretMcpPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    return await res.json();
  }

  try {
    let probeGenerating = true;
    const dispatches = [];
    const customDriver = {
      kind: 'diag-steer-mock',
      async probe() {
        return { running: true, hasComposer: true, isGenerating: probeGenerating, threadTitle: 'Diag Thread' };
      },
      async ensureReady() { return { ok: true, running: true, hasComposer: true }; },
      async dispatch(payload) {
        dispatches.push(payload);
        return {
          ok: true,
          baselineUserCount: 2,
          baselineRespCount: 2,
          threadTitle: payload.targetThreadTitle || 'Diag Thread',
        };
      },
      async pollTurn() {
        return {
          ok: true,
          phase: 'running',
          isGenerating: probeGenerating,
          respCount: 3,
          threadTitle: 'Diag Thread',
          text: 'Still streaming...',
        };
      },
      async cancel() { return { ok: true }; },
    };

    const orch = createSubagentOrchestrator({ driver: customDriver, localMcp: localMcpAdapter, dataDir });

    const job = await orch.runTask({
      task: 'Inspect diagnostics',
      projectDir: wsDir,
      sessionId: 'sess-diag',
      pollIntervalMs: 50,
      waitMs: 10,
    });
    assert.equal(job.status, 'running');
    assert.equal(job.webIsGenerating, true);
    assert.equal(job.baselineRespCount, 2);
    assert.equal(job.respCount, 3);
    assert.equal(job.lastMcpToolCallAt, null);
    assert.equal(job.lastMcpToolName, null);
    assert.equal(job.lastProgressAt, null);
    assert.equal(job.idleSinceLastToolMs, null);
    assert.equal(job.pendingNotesCount, 0);

    // Invoke real MCP tool via secret endpoint with session_id
    await callLocalMcpTool('report_progress', {
      session_id: job.sessionTicket,
      stage: 'explore',
      step: 'reading files',
      summary: 'Explored core modules',
    });

    // Steer default (owner_notes only, fallbackToUia=false)
    const steerDefault = await orch.steerJob(job.jobId, 'Focus on orchestrator');
    assert.equal(steerDefault.ok, true);
    assert.equal(steerDefault.deliveryChannel, 'owner_notes');
    assert.match(steerDefault.deliveryHint, /owner_notes/);
    assert.match(steerDefault.deliveryHint, /下一次.*MCP.*工具/);
    assert.equal(dispatches.length, 1);

    // Check /internal/status exposes global & per-session activity + pendingNotes
    const internalStatus = await localMcpAdapter.internalRequest('GET', '/internal/status');
    assert.equal(internalStatus.ok, true);
    assert.ok(internalStatus.lastMcpToolCallAt);
    assert.equal(internalStatus.lastMcpToolName, 'report_progress');
    assert.equal(internalStatus.sessionToolActivity?.[job.sessionTicket]?.lastMcpToolName, 'report_progress');
    assert.ok(internalStatus.sessionToolActivity?.[job.sessionTicket]?.lastMcpToolCallAt);
    assert.equal(internalStatus.pendingNotes.length, 1);

    // getJobStatus surfaces all 8 diagnostic fields
    const statusRes = await orch.getJobStatus(job.jobId);
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.webIsGenerating, true);
    assert.ok(statusRes.lastMcpToolCallAt);
    assert.equal(statusRes.lastMcpToolName, 'report_progress');
    assert.equal(statusRes.respCount, 3);
    assert.equal(statusRes.baselineRespCount, 2);
    assert.ok(statusRes.lastProgressAt);
    assert.equal(typeof statusRes.idleSinceLastToolMs, 'number');
    assert.ok(statusRes.idleSinceLastToolMs >= 0);
    assert.equal(statusRes.pendingNotesCount, 1);

    // Steer with fallbackToUia=true while webIsGenerating=true -> skips UIA dispatch
    const steerWhileGenerating = await orch.steerJob(job.jobId, 'Wait for idle', 'steer', { fallbackToUia: true });
    assert.equal(steerWhileGenerating.ok, true);
    assert.equal(steerWhileGenerating.deliveryChannel, 'owner_notes');
    assert.equal(steerWhileGenerating.webIsGenerating, true);
    assert.equal(steerWhileGenerating.uiaFallback?.attempted, true);
    assert.equal(steerWhileGenerating.uiaFallback?.dispatched, false);
    assert.equal(steerWhileGenerating.uiaFallback?.skippedReason, 'web_is_generating');
    assert.equal(dispatches.length, 1);

    // Steer with fallbackToUia=true when webIsGenerating=false -> dispatches follow-up on same thread
    probeGenerating = false;
    const steerFallback = await orch.steerJob(job.jobId, 'Please wrap up summary', 'steer', { fallbackToUia: true });
    assert.equal(steerFallback.ok, true);
    assert.equal(steerFallback.deliveryChannel, 'owner_notes');
    assert.equal(steerFallback.webIsGenerating, false);
    assert.equal(steerFallback.uiaFallback?.attempted, true);
    assert.equal(steerFallback.uiaFallback?.dispatched, true);
    assert.equal(steerFallback.uiaDispatch?.ok, true);
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1].newChat, false);
    assert.equal(dispatches[1].sessionId, 'sess-diag');
    assert.equal(dispatches[1].targetThreadTitle, 'Diag Thread');
    assert.match(dispatches[1].prompt, /Please wrap up summary/);

    await orch.cancelJob(job.jobId);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent orchestrator: fallbackToUia skips on other active job, probe failure, and unknown state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-sub-uia-guard-'));
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  fs.mkdirSync(dataDir, { recursive: true });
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
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(dataDir, 'subagent-jobs.json'),
      JSON.stringify([
        {
          jobId: 'subjob_other_idle',
          status: 'running',
          sessionId: 'sess-other-idle',
          sessionTicket: 'GB-AAAA-BBBB-CCCC',
          projectId: null,
          threadTitle: 'Old Thread',
          baselineRespCount: 1,
          respCount: 1,
          webIsGenerating: false,
          response: 'Old text',
          progressUpdates: [],
          pendingApprovals: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ], null, 2),
      'utf8',
    );

    let probeMode = 'idle';
    let dispatches = 0;
    const customDriver = {
      kind: 'uia-guard-mock',
      async probe() {
        if (probeMode === 'throw') throw new Error('UIA probe crashed');
        if (probeMode === 'unknown') return { running: true, hasComposer: true };
        return { running: true, hasComposer: true, isGenerating: false, threadTitle: 'Guard Thread' };
      },
      async ensureReady() { return { ok: true, running: true, hasComposer: true }; },
      async dispatch() {
        dispatches += 1;
        return { ok: true, baselineUserCount: 0, baselineRespCount: 0, threadTitle: 'Guard Thread' };
      },
      async pollTurn() {
        return { ok: true, phase: 'running', isGenerating: true, respCount: 1, threadTitle: 'Guard Thread', text: 'Working' };
      },
      async cancel() { return { ok: true }; },
    };

    const orch = createSubagentOrchestrator({ driver: customDriver, localMcp: localMcpAdapter, dataDir });
    const activeJob = await orch.runTask({
      task: 'Hold active lease',
      projectDir: wsDir,
      sessionId: 'sess-active-holder',
      pollIntervalMs: 50,
      waitMs: 10,
    });
    assert.equal(activeJob.status, 'running');
    assert.equal(dispatches, 1);

    // 1) Another job is active -> skip UIA dispatch
    const skipOtherActive = await orch.steerJob('subjob_other_idle', 'Do not hijack', 'steer', { fallbackToUia: true });
    assert.equal(skipOtherActive.ok, true);
    assert.equal(skipOtherActive.uiaFallback?.attempted, true);
    assert.equal(skipOtherActive.uiaFallback?.dispatched, false);
    assert.equal(skipOtherActive.uiaFallback?.skippedReason, 'other_job_active');
    assert.equal(skipOtherActive.uiaFallback?.activeJobId, activeJob.jobId);
    assert.equal(dispatches, 1);

    // Release active lease before checking probe guards
    await orch.cancelJob(activeJob.jobId);

    // 2) driver.probe throws -> skip UIA dispatch
    probeMode = 'throw';
    const skipProbeThrow = await orch.steerJob('subjob_other_idle', 'Retry when healthy', 'steer', { fallbackToUia: true });
    assert.equal(skipProbeThrow.ok, true);
    assert.equal(skipProbeThrow.uiaFallback?.dispatched, false);
    assert.equal(skipProbeThrow.uiaFallback?.skippedReason, 'probe_failed');
    assert.equal(dispatches, 1);

    // 3) driver.probe cannot confirm isGenerating === false -> skip UIA dispatch
    probeMode = 'unknown';
    const skipUnknown = await orch.steerJob('subjob_other_idle', 'Wait for clear idle', 'steer', { fallbackToUia: true });
    assert.equal(skipUnknown.ok, true);
    assert.equal(skipUnknown.uiaFallback?.dispatched, false);
    assert.equal(skipUnknown.uiaFallback?.skippedReason, 'web_state_unknown');
    assert.equal(dispatches, 1);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent orchestrator: getJobStatus waitUntilChangeMs wakes early on change and times out when unchanged', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-sub-wait-'));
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
    let responseText = 'Initial';
    let isGenerating = true;
    const customDriver = {
      kind: 'wait-change-mock',
      async ensureReady() { return { ok: true, running: true, hasComposer: true }; },
      async dispatch() {
        return { ok: true, baselineUserCount: 0, baselineRespCount: 0, threadTitle: 'Wait Thread' };
      },
      async pollTurn() {
        return {
          ok: true,
          phase: 'running',
          isGenerating,
          respCount: 1,
          threadTitle: 'Wait Thread',
          text: responseText,
        };
      },
      async cancel() { return { ok: true }; },
    };

    const orch = createSubagentOrchestrator({ driver: customDriver, localMcp: localMcpAdapter, dataDir });
    const job = await orch.runTask({
      task: 'Wait for change',
      projectDir: wsDir,
      sessionId: 'sess-wait',
      pollIntervalMs: 50,
      waitMs: 10,
    });
    assert.equal(job.status, 'running');

    // Wake early when response text length changes
    const t0 = Date.now();
    setTimeout(() => {
      responseText = 'Initial + updated chunk';
    }, 60);
    const woken = await orch.getJobStatus(job.jobId, { waitUntilChangeMs: 1_500, pollIntervalMs: 25 });
    const elapsedWake = Date.now() - t0;
    assert.equal(woken.ok, true);
    assert.equal(woken.response, 'Initial + updated chunk');
    assert.ok(elapsedWake < 1_000, `Expected early wake, took ${elapsedWake}ms`);

    // Times out cleanly when nothing changes
    const t1 = Date.now();
    const timedOut = await orch.getJobStatus(job.jobId, { waitUntilChangeMs: 180, pollIntervalMs: 25 });
    const elapsedTimeout = Date.now() - t1;
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.status, 'running');
    assert.ok(elapsedTimeout >= 150, `Expected wait near timeout, took ${elapsedTimeout}ms`);

    await orch.cancelJob(job.jobId);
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
