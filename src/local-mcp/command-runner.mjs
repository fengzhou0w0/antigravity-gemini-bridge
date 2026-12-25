import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { MAX_COMMAND_LOG_BYTES } from '../common/types.mjs';

function appendBounded(current, chunk, maxBytes = MAX_COMMAND_LOG_BYTES) {
  const next = current + chunk;
  const buf = Buffer.from(next, 'utf8');
  if (buf.length <= maxBytes) return next;
  return buf.subarray(buf.length - maxBytes).toString('utf8');
}

function tailUtf8(text, tailBytes) {
  const buf = Buffer.from(text || '', 'utf8');
  if (buf.length <= tailBytes) return text || '';
  return buf.subarray(buf.length - tailBytes).toString('utf8');
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already dead
    }
  }
}

export function createCommandRunner() {
  const jobs = new Map();

  function spawnShell(command, cwd) {
    if (process.platform === 'win32') {
      return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    return spawn('sh', ['-c', command], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  async function startCommand({
    command,
    cwd,
    timeoutMs = 30_000,
    approvalId = null,
    projectId = null,
    sessionId = null,
  }) {
    const id = `job_${crypto.randomBytes(6).toString('hex')}`;
    const startedAt = Date.now();
    const child = spawnShell(command, cwd);

    const job = {
      id,
      command,
      cwd,
      projectId,
      sessionId,
      approvalId,
      pid: child.pid || null,
      status: 'running',
      exitCode: null,
      stdout: '',
      stderr: '',
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
      child,
    };
    jobs.set(id, job);

    const donePromise = new Promise((resolve) => {
      child.stdout?.on('data', (chunk) => {
        job.stdout = appendBounded(job.stdout, chunk.toString('utf8'));
      });
      child.stderr?.on('data', (chunk) => {
        job.stderr = appendBounded(job.stderr, chunk.toString('utf8'));
      });
      child.on('error', (err) => {
        job.stderr = appendBounded(job.stderr, `\n[spawn error] ${err.message}`);
        job.status = 'failed';
        job.exitCode = -1;
        job.finishedAt = new Date().toISOString();
        resolve(job);
      });
      child.on('close', (code) => {
        if (job.status === 'running') {
          job.status = code === 0 ? 'completed' : 'failed';
        }
        job.exitCode = code;
        job.finishedAt = new Date().toISOString();
        resolve(job);
      });
    });

    const waitMs = Math.max(200, Math.min(Number(timeoutMs) || 30_000, 120_000));
    const finishedInTime = await Promise.race([
      donePromise.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), waitMs)),
    ]);

    if (finishedInTime) {
      return {
        job_id: job.id,
        status: job.status,
        exit_code: job.exitCode,
        stdout: tailUtf8(job.stdout, 16_000),
        stderr: tailUtf8(job.stderr, 8_000),
        duration_ms: Date.now() - startedAt,
      };
    }

    return {
      job_id: job.id,
      status: 'running',
      pid: job.pid,
      stdout_tail: tailUtf8(job.stdout, 4_000),
      stderr_tail: tailUtf8(job.stderr, 2_000),
      note: '命令仍在后台运行，可调用 command_status 查看输出或 stop_command 终止进程树。',
    };
  }

  function getCommandStatus(jobId, tailBytes = 8_000) {
    const job = jobs.get(jobId);
    if (!job) {
      return { ok: false, error: `未找到命令作业: ${jobId}` };
    }
    return {
      ok: true,
      job_id: job.id,
      command: job.command,
      cwd: job.cwd,
      status: job.status,
      exit_code: job.exitCode,
      started_at: job.startedAt,
      finished_at: job.finishedAt,
      stdout_tail: tailUtf8(job.stdout, tailBytes),
      stderr_tail: tailUtf8(job.stderr, Math.min(tailBytes, 8_000)),
    };
  }

  function stopCommand(jobId) {
    const job = jobs.get(jobId);
    if (!job) {
      return { ok: false, error: `未找到命令作业: ${jobId}` };
    }
    if (job.status !== 'running') {
      return { ok: true, job_id: job.id, stopped: false, status: job.status };
    }
    job.status = 'interrupted';
    killProcessTree(job.child);
    job.finishedAt = new Date().toISOString();
    return { ok: true, job_id: job.id, stopped: true, status: 'interrupted' };
  }

  function listActiveCalls() {
    const active = [];
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        active.push({
          id: job.id,
          action: 'run_command',
          command: job.command,
          projectId: job.projectId,
          sessionId: job.sessionId,
          approvalId: job.approvalId,
          startedAt: job.startedAt,
          stoppable: true,
        });
      }
    }
    return active;
  }

  function stopAllForSession(sessionId) {
    let count = 0;
    for (const job of jobs.values()) {
      if (job.status === 'running' && job.sessionId === sessionId) {
        stopCommand(job.id);
        count++;
      }
    }
    return count;
  }

  return {
    startCommand,
    getCommandStatus,
    stopCommand,
    listActiveCalls,
    stopAllForSession,
  };
}
