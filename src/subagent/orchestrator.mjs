import crypto from 'node:crypto';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import { classifyDriverFault, sleepAbortable } from '../driver/interface.mjs';

export function buildSubagentPrompt({ task, sessionTicket, projectId, connectorName = 'Gemini Bridge' }) {
  const lead = [];
  if (projectId) lead.push(`看下 ${projectId} 这个项目`);
  if (sessionTicket) lead.push(`会话号 ${sessionTicket}`);

  const head = [
    connectorName ? `@${connectorName}` : '',
    lead.length > 0 ? `${lead.join('，')}。` : '',
  ].filter(Boolean).join(' ');

  const body = String(task || '').trim();
  if (!head) return body;
  return body ? `${head}${body}` : head;
}

export function createSubagentOrchestrator({ driver, localMcp, dataDir }) {
  const jobsPath = dataDir ? path.join(dataDir, 'subagent-jobs.json') : null;
  let jobs = jobsPath ? readJsonSafe(jobsPath, []) : [];
  if (!Array.isArray(jobs)) jobs = [];

  function saveJobs() {
    if (jobsPath) {
      writeJsonAtomic(jobsPath, jobs.slice(0, 50));
    }
  }

  function findJob(jobId) {
    return jobs.find((j) => j.jobId === jobId) || null;
  }

  async function runTask({
    task,
    projectDir = null,
    sessionId = null,
    newChat = false,
    mode = 'inherit',
    connectorName = 'Gemini Bridge',
    waitMs = 90_000,
    pollIntervalMs = 1_200,
    autoLaunch = true,
    signal = undefined,
  }) {
    const startedAt = Date.now();
    await localMcp.ensureRunning();

    let projectId = null;
    if (projectDir && projectDir.trim()) {
      const added = await localMcp.internalRequest('POST', '/internal/workspaces/add', {
        path: projectDir.trim(),
        makeDefault: false,
      });
      projectId = added.project?.id || null;
    }

    const effectiveSessionId = sessionId || `sub_${crypto.randomBytes(4).toString('hex')}`;
    const ticketRes = await localMcp.internalRequest('POST', '/internal/sessions/ticket', {
      connectionId: 'antigravity-subagent',
      projectId,
      sessionPath: `subagent:${effectiveSessionId}`,
      mode,
    });
    const sessionTicket = ticketRes.session?.sessionTicket || null;

    if (mode && sessionTicket) {
      await localMcp.internalRequest('POST', '/internal/sessions/mode', {
        sessionId: sessionTicket,
        mode,
      }).catch(() => {});
    }

    const ready = await driver.ensureReady({ autoLaunch });
    if (!ready.ok) {
      const fault = classifyDriverFault(ready.error || 'DRIVER_UNAVAILABLE');
      const failedJob = {
        jobId: `subjob_${crypto.randomBytes(5).toString('hex')}`,
        status: 'failed',
        sessionId: effectiveSessionId,
        sessionTicket,
        projectId,
        error: fault.message,
        errorCode: fault.code,
        createdAt: new Date(startedAt).toISOString(),
        updatedAt: new Date().toISOString(),
      };
      jobs.unshift(failedJob);
      saveJobs();
      return failedJob;
    }

    const prompt = buildSubagentPrompt({ task, sessionTicket, projectId, connectorName });
    let receipt;
    try {
      receipt = await driver.dispatch({
        prompt,
        sessionId: effectiveSessionId,
        newChat,
      });
    } catch (err) {
      const fault = classifyDriverFault(err instanceof Error ? err.message : String(err));
      const failedJob = {
        jobId: `subjob_${crypto.randomBytes(5).toString('hex')}`,
        status: 'failed',
        sessionId: effectiveSessionId,
        sessionTicket,
        projectId,
        error: fault.message,
        errorCode: fault.code,
        createdAt: new Date(startedAt).toISOString(),
        updatedAt: new Date().toISOString(),
      };
      jobs.unshift(failedJob);
      saveJobs();
      return failedJob;
    }

    const job = {
      jobId: `subjob_${crypto.randomBytes(5).toString('hex')}`,
      status: 'running',
      sessionId: effectiveSessionId,
      sessionTicket,
      projectId,
      threadTitle: receipt.threadTitle || '',
      baselineRespCount: Number(receipt.baselineRespCount || 0),
      response: '',
      takeoverReason: '',
      progressUpdates: [],
      pendingApprovals: [],
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString(),
      elapsedMs: 0,
    };
    jobs.unshift(job);
    saveJobs();

    const deadline = startedAt + Math.max(0, Number(waitMs) || 0);
    let lastText = '';
    let stableCount = 0;

    while (Date.now() <= deadline) {
      if (signal?.aborted) {
        job.status = 'cancelled';
        job.updatedAt = new Date().toISOString();
        job.elapsedMs = Date.now() - startedAt;
        saveJobs();
        await driver.cancel().catch(() => {});
        return { ...job };
      }

      const [turn, mcpStatus] = await Promise.all([
        driver.pollTurn({
          baselineRespCount: job.baselineRespCount,
          sessionId: effectiveSessionId,
        }),
        localMcp.internalRequest('GET', '/internal/status').catch(() => null),
      ]);

      if (mcpStatus?.ok) {
        job.progressUpdates = (mcpStatus.progressUpdates || [])
          .filter((p) => !sessionTicket || p.sessionId === sessionTicket || !p.sessionId)
          .slice(0, 15);
        job.pendingApprovals = (mcpStatus.approvals || [])
          .filter((a) => a.status === 'pending' && (!sessionTicket || a.sessionId === sessionTicket || !a.sessionId));
      }

      if (turn.threadTitle) job.threadTitle = turn.threadTitle;
      if (turn.text) job.response = turn.text;

      if (turn.phase === 'awaiting_takeover') {
        job.status = 'awaiting_takeover';
        job.takeoverReason = turn.takeoverReason || '请在网页端 Gemini 确认操作';
        job.elapsedMs = Date.now() - startedAt;
        job.updatedAt = new Date().toISOString();
        saveJobs();
        return { ...job };
      }

      if (job.pendingApprovals.length > 0 && !turn.isGenerating) {
        job.status = 'awaiting_approval';
        job.elapsedMs = Date.now() - startedAt;
        job.updatedAt = new Date().toISOString();
        saveJobs();
        return { ...job };
      }

      if (turn.phase === 'failed') {
        job.status = 'failed';
        job.error = turn.error || 'Driver poll failed';
        job.elapsedMs = Date.now() - startedAt;
        job.updatedAt = new Date().toISOString();
        saveJobs();
        return { ...job };
      }

      if (!turn.isGenerating && turn.phase === 'completed' && turn.text) {
        if (turn.text === lastText) {
          stableCount += 1;
        } else {
          lastText = turn.text;
          stableCount = 1;
        }
        if (stableCount >= 1) {
          job.status = 'completed';
          job.elapsedMs = Date.now() - startedAt;
          job.updatedAt = new Date().toISOString();
          saveJobs();
          return { ...job };
        }
      }

      if (Date.now() + pollIntervalMs > deadline) break;
      await sleepAbortable(pollIntervalMs, signal);
    }

    job.elapsedMs = Date.now() - startedAt;
    job.updatedAt = new Date().toISOString();
    saveJobs();
    return { ...job };
  }

  async function getJobStatus(jobId) {
    const job = findJob(jobId);
    if (!job) {
      return { ok: false, error: `未找到子代理任务: ${jobId}` };
    }
    if (job.status === 'running' || job.status === 'awaiting_takeover' || job.status === 'awaiting_approval') {
      const [turn, mcpStatus] = await Promise.all([
        driver.pollTurn({
          baselineRespCount: job.baselineRespCount,
          sessionId: job.sessionId,
        }).catch(() => null),
        localMcp.internalRequest('GET', '/internal/status').catch(() => null),
      ]);
      if (mcpStatus?.ok) {
        job.progressUpdates = (mcpStatus.progressUpdates || [])
          .filter((p) => !job.sessionTicket || p.sessionId === job.sessionTicket || !p.sessionId)
          .slice(0, 15);
        job.pendingApprovals = (mcpStatus.approvals || [])
          .filter((a) => a.status === 'pending' && (!job.sessionTicket || a.sessionId === job.sessionTicket || !a.sessionId));
      }
      if (turn?.text) job.response = turn.text;
      if (turn?.threadTitle) job.threadTitle = turn.threadTitle;
      if (turn?.phase === 'completed' && !turn.isGenerating && turn.text) {
        job.status = 'completed';
      } else if (turn?.phase === 'awaiting_takeover') {
        job.status = 'awaiting_takeover';
        job.takeoverReason = turn.takeoverReason || '';
      } else if (job.pendingApprovals.length > 0 && !turn?.isGenerating) {
        job.status = 'awaiting_approval';
      }
      job.updatedAt = new Date().toISOString();
      saveJobs();
    }
    return { ok: true, ...job };
  }

  async function steerJob(jobId, text, mode = 'steer') {
    const job = findJob(jobId);
    if (!job) {
      return { ok: false, error: `未找到子代理任务: ${jobId}` };
    }
    await localMcp.ensureRunning();
    const res = await localMcp.internalRequest('POST', '/internal/notes', {
      text,
      mode,
      scope: job.sessionTicket ? 'session' : 'all',
      sessionId: job.sessionTicket || null,
      from: 'antigravity',
    });
    return { ok: true, jobId: job.jobId, note: res.note };
  }

  async function cancelJob(jobId) {
    const job = findJob(jobId);
    if (!job) {
      return { ok: false, error: `未找到子代理任务: ${jobId}` };
    }
    const [webCancel, cmdStop] = await Promise.all([
      driver.cancel().catch((err) => ({ ok: false, error: err.message })),
      job.sessionTicket
        ? localMcp.internalRequest('POST', '/internal/calls/stop', { sessionId: job.sessionTicket }).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: true }),
    ]);
    job.status = 'cancelled';
    job.updatedAt = new Date().toISOString();
    saveJobs();
    return { ok: true, jobId: job.jobId, status: 'cancelled', webCancel, cmdStop };
  }

  function listJobs(limit = 20) {
    return jobs.slice(0, limit);
  }

  return {
    runTask,
    getJobStatus,
    steerJob,
    cancelJob,
    listJobs,
  };
}
