import crypto from 'node:crypto';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import { ERROR_CODES } from '../common/types.mjs';
import { classifyDriverFault, sleepAbortable } from '../driver/interface.mjs';

const ACTIVE_JOB_STATUSES = new Set(['running', 'awaiting_takeover', 'awaiting_approval']);
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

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

  let activeJobId = null;
  const leaseWaiters = [];
  const completionStability = new Map();
  const activeControllers = new Map();

  function saveJobs() {
    if (jobsPath) {
      writeJsonAtomic(jobsPath, jobs.slice(0, 50));
    }
  }

  function findJob(jobId) {
    return jobs.find((j) => j.jobId === jobId) || null;
  }

  function computeDiagnostics(job, { turn = null, mcpStatus = null } = {}) {
    const baselineRespCount = Number(job?.baselineRespCount ?? 0);
    const respCount = typeof turn?.respCount === 'number'
      ? turn.respCount
      : Number(job?.respCount ?? baselineRespCount);
    const webIsGenerating = typeof turn?.isGenerating === 'boolean'
      ? turn.isGenerating
      : Boolean(job?.webIsGenerating ?? false);

    let lastMcpToolCallAt = job?.lastMcpToolCallAt ?? null;
    let lastMcpToolName = job?.lastMcpToolName ?? null;
    if (mcpStatus?.ok) {
      const sessionAct = job?.sessionTicket
        ? (mcpStatus.sessionToolActivity?.[job.sessionTicket] || null)
        : null;
      if (sessionAct?.lastMcpToolCallAt) {
        lastMcpToolCallAt = sessionAct.lastMcpToolCallAt;
        lastMcpToolName = sessionAct.lastMcpToolName || lastMcpToolName;
      } else if (mcpStatus.lastMcpToolCallAt) {
        const globalTs = Date.parse(mcpStatus.lastMcpToolCallAt);
        const jobCreatedTs = Date.parse(job?.createdAt || '');
        if (
          !job?.sessionTicket ||
          (Number.isFinite(globalTs) && (!Number.isFinite(jobCreatedTs) || globalTs >= jobCreatedTs))
        ) {
          lastMcpToolCallAt = mcpStatus.lastMcpToolCallAt;
          lastMcpToolName = mcpStatus.lastMcpToolName || lastMcpToolName;
        }
      }
    }

    const progressUpdates = Array.isArray(job?.progressUpdates) ? job.progressUpdates : [];
    const lastProgressAt = progressUpdates[0]?.createdAt || job?.lastProgressAt || null;

    let idleSinceLastToolMs = null;
    if (lastMcpToolCallAt) {
      const ts = Date.parse(lastMcpToolCallAt);
      if (Number.isFinite(ts)) {
        idleSinceLastToolMs = Math.max(0, Date.now() - ts);
      }
    }

    let pendingNotesCount = Number(job?.pendingNotesCount ?? 0);
    if (mcpStatus?.ok) {
      const pendingSource = Array.isArray(mcpStatus.pendingNotes)
        ? mcpStatus.pendingNotes
        : (mcpStatus.notes || []).filter((n) => n?.status === 'queued');
      pendingNotesCount = pendingSource.filter(
        (n) => !job?.sessionTicket || n.scope === 'all' || n.sessionId === job.sessionTicket,
      ).length;
    }

    return {
      webIsGenerating,
      lastMcpToolCallAt,
      lastMcpToolName,
      respCount,
      baselineRespCount,
      lastProgressAt,
      idleSinceLastToolMs,
      pendingNotesCount,
    };
  }

  function applyDiagnostics(job, { turn = null, mcpStatus = null } = {}) {
    const diag = computeDiagnostics(job, { turn, mcpStatus });
    Object.assign(job, diag);
    return diag;
  }

  function getActiveJobId() {
    if (!activeJobId) return null;
    const job = findJob(activeJobId);
    if (job && TERMINAL_JOB_STATUSES.has(job.status)) {
      releaseLease(activeJobId);
      return activeJobId;
    }
    return activeJobId;
  }

  function releaseLease(jobId) {
    if (jobId) {
      completionStability.delete(jobId);
    }
    if (activeJobId !== jobId) return;
    activeJobId = null;
    while (leaseWaiters.length > 0) {
      const next = leaseWaiters.shift();
      next.cleanup();
      if (next.signal?.aborted) {
        next.resolve(false);
        continue;
      }
      activeJobId = next.jobId;
      next.resolve(true);
      return;
    }
  }

  function waitForLease(jobId, signal) {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const entry = {
        jobId,
        signal,
        resolve,
        cleanup() {
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
        },
      };
      const onAbort = () => {
        const idx = leaseWaiters.indexOf(entry);
        if (idx >= 0) leaseWaiters.splice(idx, 1);
        entry.cleanup();
        resolve(false);
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      leaseWaiters.push(entry);
    });
  }

  function recordStableCompletion(jobId, turn) {
    const text = typeof turn?.text === 'string' ? turn.text : '';
    if (!turn?.isGenerating && turn?.phase === 'completed' && text.trim().length > 0) {
      const prev = completionStability.get(jobId) || { lastText: '', stableCount: 0 };
      if (text === prev.lastText) {
        const nextCount = prev.stableCount + 1;
        completionStability.set(jobId, { lastText: text, stableCount: nextCount });
        return nextCount >= 2;
      }
      completionStability.set(jobId, { lastText: text, stableCount: 1 });
      return false;
    }
    completionStability.set(jobId, { lastText: '', stableCount: 0 });
    return false;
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
    busyPolicy = 'reject',
    signal = undefined,
  }) {
    const jobId = `subjob_${crypto.randomBytes(5).toString('hex')}`;
    if (signal?.aborted) {
      return {
        ok: false,
        jobId,
        status: 'cancelled',
        errorCode: ERROR_CODES.ABORTED,
        error: '任务启动前已被取消。',
        ...computeDiagnostics({ baselineRespCount: 0 }),
      };
    }

    const currentActive = getActiveJobId();
    if (currentActive) {
      if (busyPolicy !== 'queue') {
        return {
          ok: false,
          status: 'busy',
          errorCode: ERROR_CODES.BUSY,
          activeJobId: currentActive,
          error: `当前已有进行中的子代理任务（${currentActive}），为避免抢占单账号浏览器窗口已拒绝本次请求；请等待其结束、调用 cancelJob 取消，或传入 busyPolicy: "queue" 排队执行。`,
          ...computeDiagnostics({ baselineRespCount: 0 }),
        };
      }
      const acquired = await waitForLease(jobId, signal);
      if (!acquired || signal?.aborted) {
        if (acquired) releaseLease(jobId);
        return {
          ok: false,
          jobId,
          status: 'cancelled',
          errorCode: ERROR_CODES.ABORTED,
          error: '排队等待单账号租约期间任务已取消。',
          ...computeDiagnostics({ baselineRespCount: 0 }),
        };
      }
    } else {
      activeJobId = jobId;
    }

    const startedAt = Date.now();
    const internalController = new AbortController();
    activeControllers.set(jobId, internalController);
    const onExternalAbort = () => internalController.abort();
    if (signal) {
      if (signal.aborted) {
        internalController.abort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const effectiveSignal = internalController.signal;
    let job = null;

    const handleCancelledReturn = async () => {
      if (job && job.status === 'cancelled') {
        return { ...job, ...computeDiagnostics(job) };
      }
      if (job) {
        job.status = 'cancelled';
        job.webIsGenerating = false;
        job.updatedAt = new Date().toISOString();
        job.elapsedMs = Date.now() - startedAt;
        applyDiagnostics(job);
        saveJobs();
        await driver.cancel().catch(() => {});
        releaseLease(job.jobId);
        return { ...job };
      }
      releaseLease(jobId);
      return {
        ok: false,
        jobId,
        status: 'cancelled',
        errorCode: ERROR_CODES.ABORTED,
        error: '任务已取消。',
        ...computeDiagnostics({ baselineRespCount: 0 }),
      };
    };

    try {
      await localMcp.ensureRunning();
      if (effectiveSignal.aborted) return await handleCancelledReturn();

      let projectId = null;
      if (projectDir && projectDir.trim()) {
        const added = await localMcp.internalRequest('POST', '/internal/workspaces/add', {
          path: projectDir.trim(),
          makeDefault: false,
        });
        projectId = added.project?.id || null;
      }
      if (effectiveSignal.aborted) return await handleCancelledReturn();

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
      if (effectiveSignal.aborted) return await handleCancelledReturn();

      const ready = await driver.ensureReady({ autoLaunch });
      if (effectiveSignal.aborted) return await handleCancelledReturn();
      if (!ready.ok) {
        const rawReadyErr = ready.error || 'DRIVER_UNAVAILABLE';
        const fault = String(rawReadyErr).includes(ERROR_CODES.WEB_GENERATING)
          ? classifyDriverFault(ERROR_CODES.WEB_GENERATING, rawReadyErr)
          : classifyDriverFault(rawReadyErr);
        const failedJob = {
          jobId,
          status: 'failed',
          sessionId: effectiveSessionId,
          sessionTicket,
          projectId,
          error: fault.message,
          errorCode: fault.code,
          createdAt: new Date(startedAt).toISOString(),
          updatedAt: new Date().toISOString(),
          ...computeDiagnostics({
            baselineRespCount: 0,
            webIsGenerating: fault.code === ERROR_CODES.WEB_GENERATING,
          }),
        };
        jobs.unshift(failedJob);
        saveJobs();
        releaseLease(jobId);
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
        const rawErr = err instanceof Error ? err.message : String(err);
        const fault = rawErr.includes(ERROR_CODES.WEB_GENERATING)
          ? classifyDriverFault(ERROR_CODES.WEB_GENERATING, rawErr)
          : classifyDriverFault(rawErr);
        const failedJob = {
          jobId,
          status: 'failed',
          sessionId: effectiveSessionId,
          sessionTicket,
          projectId,
          error: fault.message,
          errorCode: fault.code,
          createdAt: new Date(startedAt).toISOString(),
          updatedAt: new Date().toISOString(),
          ...computeDiagnostics({
            baselineRespCount: 0,
            webIsGenerating: fault.code === ERROR_CODES.WEB_GENERATING,
          }),
        };
        jobs.unshift(failedJob);
        saveJobs();
        releaseLease(jobId);
        return failedJob;
      }

      const baselineRespCount = Number(receipt.baselineRespCount || 0);
      job = {
        jobId,
        status: 'running',
        sessionId: effectiveSessionId,
        sessionTicket,
        projectId,
        threadTitle: receipt.threadTitle || '',
        baselineRespCount,
        respCount: baselineRespCount,
        webIsGenerating: false,
        lastMcpToolCallAt: null,
        lastMcpToolName: null,
        lastProgressAt: null,
        idleSinceLastToolMs: null,
        pendingNotesCount: 0,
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

      if (effectiveSignal.aborted || job.status === 'cancelled') {
        return await handleCancelledReturn();
      }

      const deadline = startedAt + Math.max(0, Number(waitMs) || 0);

      while (Date.now() <= deadline) {
        if (job.status === 'cancelled' || effectiveSignal.aborted) {
          return await handleCancelledReturn();
        }

        const [turn, mcpStatus] = await Promise.all([
          driver.pollTurn({
            baselineRespCount: job.baselineRespCount,
            sessionId: effectiveSessionId,
          }),
          localMcp.internalRequest('GET', '/internal/status').catch(() => null),
        ]);

        if (job.status === 'cancelled') {
          return { ...job, ...computeDiagnostics(job) };
        }
        if (effectiveSignal.aborted) {
          return await handleCancelledReturn();
        }

        if (mcpStatus?.ok) {
          job.progressUpdates = (mcpStatus.progressUpdates || [])
            .filter((p) => !sessionTicket || p.sessionId === sessionTicket || !p.sessionId)
            .slice(0, 15);
          job.pendingApprovals = (mcpStatus.approvals || [])
            .filter((a) => a.status === 'pending' && (!sessionTicket || a.sessionId === sessionTicket || !a.sessionId));
        }

        applyDiagnostics(job, { turn, mcpStatus });

        if (turn.threadTitle) job.threadTitle = turn.threadTitle;
        if (turn.text) job.response = turn.text;

        if (turn.phase === 'awaiting_takeover') {
          completionStability.delete(job.jobId);
          job.status = 'awaiting_takeover';
          job.takeoverReason = turn.takeoverReason || '请在网页端 Gemini 确认操作';
          job.elapsedMs = Date.now() - startedAt;
          job.updatedAt = new Date().toISOString();
          saveJobs();
          return { ...job };
        }

        if (job.pendingApprovals.length > 0 && !turn.isGenerating) {
          completionStability.delete(job.jobId);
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
          releaseLease(job.jobId);
          return { ...job };
        }

        if (recordStableCompletion(job.jobId, turn)) {
          job.status = 'completed';
          job.elapsedMs = Date.now() - startedAt;
          job.updatedAt = new Date().toISOString();
          saveJobs();
          releaseLease(job.jobId);
          return { ...job };
        }

        if (Date.now() + pollIntervalMs > deadline) break;
        await sleepAbortable(pollIntervalMs, effectiveSignal);
        if (job.status === 'cancelled' || effectiveSignal.aborted) {
          return await handleCancelledReturn();
        }
      }

      if (job.status === 'cancelled') {
        return { ...job, ...computeDiagnostics(job) };
      }

      job.elapsedMs = Date.now() - startedAt;
      job.updatedAt = new Date().toISOString();
      applyDiagnostics(job);
      saveJobs();
      return { ...job };
    } catch (err) {
      if (job && !TERMINAL_JOB_STATUSES.has(job.status)) {
        job.status = 'failed';
        job.webIsGenerating = false;
        job.error = err instanceof Error ? err.message : String(err);
        job.elapsedMs = Date.now() - startedAt;
        job.updatedAt = new Date().toISOString();
        applyDiagnostics(job);
        saveJobs();
      }
      releaseLease(jobId);
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      activeControllers.delete(jobId);
    }
  }

  function buildStatusSignature(job) {
    const progress = Array.isArray(job?.progressUpdates) ? job.progressUpdates : [];
    const latestProgressId = progress[0]?.id ?? '';
    const approvals = Array.isArray(job?.pendingApprovals) ? job.pendingApprovals : [];
    const responseLen = typeof job?.response === 'string' ? job.response.length : 0;
    return [
      job?.status ?? '',
      progress.length,
      latestProgressId,
      approvals.length,
      responseLen,
      Boolean(job?.webIsGenerating),
      job?.lastMcpToolCallAt ?? '',
    ].join('|');
  }

  async function refreshJobStatus(job) {
    if (ACTIVE_JOB_STATUSES.has(job.status)) {
      const [turn, mcpStatus] = await Promise.all([
        driver.pollTurn({
          baselineRespCount: job.baselineRespCount,
          sessionId: job.sessionId,
        }).catch(() => null),
        localMcp.internalRequest('GET', '/internal/status').catch(() => null),
      ]);
      if (job.status === 'cancelled') {
        computeDiagnostics(job);
        return;
      }
      if (mcpStatus?.ok) {
        job.progressUpdates = (mcpStatus.progressUpdates || [])
          .filter((p) => !job.sessionTicket || p.sessionId === job.sessionTicket || !p.sessionId)
          .slice(0, 15);
        job.pendingApprovals = (mcpStatus.approvals || [])
          .filter((a) => a.status === 'pending' && (!job.sessionTicket || a.sessionId === job.sessionTicket || !a.sessionId));
      }
      applyDiagnostics(job, { turn, mcpStatus });
      if (turn?.text) job.response = turn.text;
      if (turn?.threadTitle) job.threadTitle = turn.threadTitle;
      if (turn?.phase === 'failed') {
        job.status = 'failed';
        job.error = turn.error || 'Driver poll failed';
        releaseLease(job.jobId);
      } else if (turn?.phase === 'awaiting_takeover') {
        completionStability.delete(job.jobId);
        job.status = 'awaiting_takeover';
        job.takeoverReason = turn.takeoverReason || '';
      } else if (job.pendingApprovals.length > 0 && !turn?.isGenerating) {
        completionStability.delete(job.jobId);
        job.status = 'awaiting_approval';
      } else if (turn && recordStableCompletion(job.jobId, turn)) {
        job.status = 'completed';
        releaseLease(job.jobId);
      } else if (turn && job.status !== 'running') {
        job.status = 'running';
      }
      job.updatedAt = new Date().toISOString();
      saveJobs();
    } else {
      applyDiagnostics(job);
    }
  }

  async function getJobStatus(jobId, options = {}) {
    const job = findJob(jobId);
    if (!job) {
      return { ok: false, error: `未找到子代理任务: ${jobId}` };
    }
    const rawWait = Number(options?.waitUntilChangeMs) || 0;
    const waitUntilChangeMs = Math.max(0, Math.min(rawWait, 120_000));
    const pollIntervalMs = Math.max(10, Number(options?.pollIntervalMs) || 500);
    const initialSignature = buildStatusSignature(job);

    await refreshJobStatus(job);
    if (
      waitUntilChangeMs <= 0 ||
      TERMINAL_JOB_STATUSES.has(job.status) ||
      buildStatusSignature(job) !== initialSignature
    ) {
      return { ok: true, ...job };
    }

    const deadline = Date.now() + waitUntilChangeMs;
    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await sleepAbortable(Math.min(pollIntervalMs, remainingMs));
      await refreshJobStatus(job);
      if (
        TERMINAL_JOB_STATUSES.has(job.status) ||
        buildStatusSignature(job) !== initialSignature
      ) {
        break;
      }
    }
    return { ok: true, ...job };
  }

  async function steerJob(jobId, text, modeOrOptions = 'steer', maybeOptions = {}) {
    const job = findJob(jobId);
    if (!job) {
      return { ok: false, error: `未找到子代理任务: ${jobId}` };
    }
    const opts = typeof modeOrOptions === 'object' && modeOrOptions !== null
      ? modeOrOptions
      : (maybeOptions || {});
    const mode = typeof modeOrOptions === 'string' ? modeOrOptions : (opts.mode || 'steer');
    const fallbackToUia = Boolean(opts.fallbackToUia);

    await localMcp.ensureRunning();
    const res = await localMcp.internalRequest('POST', '/internal/notes', {
      text,
      mode,
      scope: job.sessionTicket ? 'session' : 'all',
      sessionId: job.sessionTicket || null,
      from: 'antigravity',
    });

    const baseResult = {
      ok: true,
      jobId: job.jobId,
      note: res.note,
      deliveryChannel: 'owner_notes',
      deliveryHint: '引导指令已写入本地 MCP owner_notes 队列，依赖网页端 Gemini 下一次调用本地 MCP 工具时随结果带回；若网页端当前已停止生成且不再调用工具，可传入 fallbackToUia: true 在同一对话线程直接追加跟进消息。',
    };

    if (!fallbackToUia) {
      return baseResult;
    }

    const currentActiveJobId = getActiveJobId();
    if (currentActiveJobId && currentActiveJobId !== job.jobId) {
      return {
        ...baseResult,
        webIsGenerating: Boolean(job.webIsGenerating),
        deliveryHint: `当前存在其他活跃子代理任务（${currentActiveJobId}），为避免误抢占窗口已跳过 UIA 同线程跟进；引导指令已写入 owner_notes 队列，依赖网页端下一次 MCP 工具调用带回。`,
        uiaFallback: {
          attempted: true,
          dispatched: false,
          skippedReason: 'other_job_active',
          activeJobId: currentActiveJobId,
        },
      };
    }

    let webIsGenerating = null;
    let probeFailed = false;
    if (typeof driver.probe === 'function') {
      try {
        const probeRes = await driver.probe();
        if (probeRes && typeof probeRes.isGenerating === 'boolean') {
          webIsGenerating = probeRes.isGenerating;
        }
      } catch {
        probeFailed = true;
      }
    } else if (typeof driver.pollTurn === 'function') {
      try {
        const turnRes = await driver.pollTurn({
          baselineRespCount: job.baselineRespCount,
          sessionId: job.sessionId,
        });
        if (turnRes && typeof turnRes.isGenerating === 'boolean') {
          webIsGenerating = turnRes.isGenerating;
        }
      } catch {
        probeFailed = true;
      }
    }

    if (probeFailed) {
      return {
        ...baseResult,
        webIsGenerating: Boolean(job.webIsGenerating),
        deliveryHint: '探测网页端状态失败，已保守跳过 UIA 同线程跟进；引导指令已写入 owner_notes 队列，依赖网页端下一次 MCP 工具调用带回。',
        uiaFallback: {
          attempted: true,
          dispatched: false,
          skippedReason: 'probe_failed',
        },
      };
    }

    if (webIsGenerating === true) {
      return {
        ...baseResult,
        webIsGenerating: true,
        deliveryHint: '网页端当前仍在生成中（webIsGenerating=true），已跳过 UIA 同线程跟进；引导指令已写入 owner_notes 队列，依赖网页端下一次 MCP 工具调用带回。',
        uiaFallback: {
          attempted: true,
          dispatched: false,
          skippedReason: 'web_is_generating',
        },
      };
    }

    if (webIsGenerating !== false) {
      return {
        ...baseResult,
        webIsGenerating: Boolean(job.webIsGenerating),
        deliveryHint: '无法明确确认网页端已停止生成（isGenerating !== false），已保守跳过 UIA 同线程跟进；引导指令已写入 owner_notes 队列，依赖网页端下一次 MCP 工具调用带回。',
        uiaFallback: {
          attempted: true,
          dispatched: false,
          skippedReason: 'web_state_unknown',
        },
      };
    }

    const trimmedText = String(text || '').trim();
    const followUpPrompt = job.sessionTicket
      ? `[主代理跟进｜会话号 ${job.sessionTicket}] ${trimmedText}`
      : `[主代理跟进] ${trimmedText}`;

    try {
      const uiaDispatch = await driver.dispatch({
        prompt: followUpPrompt,
        sessionId: job.sessionId,
        newChat: false,
        targetThreadTitle: job.threadTitle || '',
      });
      if (typeof uiaDispatch?.baselineRespCount === 'number') {
        job.baselineRespCount = uiaDispatch.baselineRespCount;
      }
      if (uiaDispatch?.threadTitle) {
        job.threadTitle = uiaDispatch.threadTitle;
      }
      job.updatedAt = new Date().toISOString();
      saveJobs();
      return {
        ...baseResult,
        deliveryChannel: 'owner_notes',
        webIsGenerating: false,
        deliveryHint: '引导指令已写入 owner_notes 队列（依赖下一次 MCP 工具调用带回），且因当前网页端未在生成（webIsGenerating=false），已通过 UIA 在同一对话线程追加简短跟进消息。',
        uiaDispatch,
        uiaFallback: {
          attempted: true,
          dispatched: true,
          prompt: followUpPrompt,
          receipt: uiaDispatch,
        },
      };
    } catch (err) {
      return {
        ...baseResult,
        webIsGenerating: false,
        deliveryHint: '引导指令已写入 owner_notes 队列（依赖网页端下一次 MCP 工具调用带回），但 UIA 同线程跟进发送失败。',
        uiaFallback: {
          attempted: true,
          dispatched: false,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async function cancelJob(jobId) {
    const job = findJob(jobId);
    if (!job) {
      return { ok: false, error: `未找到子代理任务: ${jobId}` };
    }
    job.status = 'cancelled';
    job.webIsGenerating = false;
    job.updatedAt = new Date().toISOString();
    saveJobs();

    const controller = activeControllers.get(job.jobId);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }

    const [webCancel, cmdStop] = await Promise.all([
      driver.cancel().catch((err) => ({ ok: false, error: err.message })),
      job.sessionTicket
        ? localMcp.internalRequest('POST', '/internal/calls/stop', { sessionId: job.sessionTicket }).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: true }),
    ]);
    releaseLease(job.jobId);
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
