import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import {
  APPROVAL_TTL_MS,
  BridgeError,
  ERROR_CODES,
  MAX_APPROVAL_WAIT_MS,
  MAX_PROGRESS_ENTRIES,
} from '../common/types.mjs';

const DEFAULT_POLICY = Object.freeze({
  read: 'allow',
  write: 'allow',
  delete: 'allow',
  git_write: 'allow',
  git_push: 'ask',
  command: 'allow',
  commandAllowPrefixes: [],
  tasks: {},
});

const VALID_POLICY_VALUES = new Set(['allow', 'ask', 'deny']);
const VALID_SESSION_MODES = new Set(['inherit', 'read_only', 'ask', 'paused']);
const COMPOUND_SHELL_RE = /(&&|\|\||[;|><`\r\n]|\$\()/;
const HIGH_RISK_CATEGORIES = new Set(['delete', 'git_push']);

export function extractSafeCommandPrefix(command) {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed || COMPOUND_SHELL_RE.test(trimmed)) {
    return null;
  }
  const firstToken = trimmed.split(/\s+/)[0] || '';
  const cleaned = firstToken.replace(/^['"]|['"]$/g, '');
  if (!cleaned || !/^[a-zA-Z0-9._-]+$/.test(cleaned)) {
    return null;
  }
  return cleaned.toLowerCase();
}

function generateSessionTicket() {
  const bytes = crypto.randomBytes(6).toString('hex').toUpperCase();
  return `GB-${bytes.slice(0, 4)}-${bytes.slice(4, 8)}-${bytes.slice(8, 12)}`;
}

export function createPermissionEngine({ dataDir, defaultApprovalWaitMs = 0 }) {
  const policiesPath = path.join(dataDir, 'permissions.json');
  const sessionsPath = path.join(dataDir, 'sessions.json');
  const approvalsPath = path.join(dataDir, 'approvals.json');
  const progressPath = path.join(dataDir, 'progress.json');
  const notesPath = path.join(dataDir, 'notes.json');
  const emitter = new EventEmitter();

  const policies = readJsonSafe(policiesPath, {});
  const sessions = readJsonSafe(sessionsPath, {});
  let approvals = readJsonSafe(approvalsPath, []);
  let progressUpdates = readJsonSafe(progressPath, []);
  let ownerNotes = readJsonSafe(notesPath, []);

  function savePolicies() {
    writeJsonAtomic(policiesPath, policies);
  }
  function saveSessions() {
    writeJsonAtomic(sessionsPath, sessions);
  }
  function saveApprovals() {
    writeJsonAtomic(approvalsPath, approvals.slice(0, 100));
  }
  function saveProgress() {
    writeJsonAtomic(progressPath, progressUpdates.slice(0, MAX_PROGRESS_ENTRIES));
  }
  function saveNotes() {
    writeJsonAtomic(notesPath, ownerNotes.slice(0, 100));
  }

  function getPolicyRecord(projectId) {
    if (!policies[projectId]) {
      policies[projectId] = {
        revision: 1,
        policy: {
          ...DEFAULT_POLICY,
          commandAllowPrefixes: [],
          tasks: {},
        },
      };
    }
    return policies[projectId];
  }

  function listPolicies() {
    return Object.entries(policies).map(([projectId, rec]) => ({
      projectId,
      revision: rec.revision,
      policy: rec.policy,
    }));
  }

  function savePolicy(projectId, nextPolicy, expectedRevision = null) {
    const rec = getPolicyRecord(projectId);
    if (expectedRevision !== null && expectedRevision !== rec.revision) {
      throw new BridgeError(
        ERROR_CODES.EXECUTION_FAILED,
        `策略版本冲突：期望 ${expectedRevision}，当前 ${rec.revision}`,
      );
    }
    const merged = { ...rec.policy };
    for (const key of ['read', 'write', 'delete', 'git_write', 'git_push', 'command']) {
      if (nextPolicy[key] !== undefined) {
        if (!VALID_POLICY_VALUES.has(nextPolicy[key])) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `无效的策略值: ${key}=${nextPolicy[key]}`);
        }
        merged[key] = nextPolicy[key];
      }
    }
    if (Array.isArray(nextPolicy.commandAllowPrefixes)) {
      merged.commandAllowPrefixes = [...new Set(
        nextPolicy.commandAllowPrefixes
          .map((p) => String(p).trim().toLowerCase())
          .filter((p) => /^[a-zA-Z0-9._-]+$/.test(p)),
      )];
    }
    if (nextPolicy.tasks && typeof nextPolicy.tasks === 'object') {
      merged.tasks = { ...merged.tasks };
      for (const [taskName, val] of Object.entries(nextPolicy.tasks)) {
        if (VALID_POLICY_VALUES.has(val)) {
          merged.tasks[taskName] = val;
        }
      }
    }
    rec.policy = merged;
    rec.revision += 1;
    savePolicies();
    markPendingApprovalsStale(projectId, rec.revision - 1);
    return { projectId, revision: rec.revision, policy: rec.policy };
  }

  function markPendingApprovalsStale(projectId, olderRevision) {
    let changed = false;
    for (const apr of approvals) {
      if (
        apr.status === 'pending' &&
        apr.projectId === projectId &&
        apr.policyRevision <= olderRevision
      ) {
        apr.status = 'stale';
        apr.decidedAt = new Date().toISOString();
        changed = true;
        emitter.emit(`decided:${apr.id}`, apr);
      }
    }
    if (changed) saveApprovals();
  }

  function purgeExpiredApprovals() {
    const now = Date.now();
    let changed = false;
    for (const apr of approvals) {
      if (apr.status === 'pending' && new Date(apr.expiresAt).getTime() <= now) {
        apr.status = 'expired';
        apr.decidedAt = new Date().toISOString();
        changed = true;
        emitter.emit(`decided:${apr.id}`, apr);
      }
    }
    if (changed) saveApprovals();
  }

  function issueSessionTicket({ connectionId = 'default', projectId = null, sessionPath = null, mode = 'inherit' } = {}) {
    if (!VALID_SESSION_MODES.has(mode)) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, `无效的会话模式: ${mode}`);
    }
    if (sessionPath) {
      const existing = Object.values(sessions).find(
        (s) => s.connectionId === connectionId && s.sessionPath === sessionPath,
      );
      if (existing) {
        if (projectId) existing.projectId = projectId;
        existing.updatedAt = new Date().toISOString();
        saveSessions();
        return { ...existing };
      }
    }
    const ticket = generateSessionTicket();
    const record = {
      sessionTicket: ticket,
      connectionId,
      projectId,
      sessionPath: sessionPath || `session:${ticket}`,
      mode,
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    sessions[ticket] = record;
    saveSessions();
    return { ...record };
  }

  function getSession(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return null;
    const trimmed = sessionId.trim();
    return sessions[trimmed] || null;
  }

  function setSessionMode(sessionId, mode) {
    const rec = getSession(sessionId);
    if (!rec) throw new BridgeError(ERROR_CODES.SESSION_REQUIRED, `未找到会话凭证: ${sessionId}`);
    if (!VALID_SESSION_MODES.has(mode)) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, `无效的会话模式: ${mode}`);
    }
    rec.mode = mode;
    rec.revision += 1;
    rec.updatedAt = new Date().toISOString();
    saveSessions();
    return { ...rec };
  }

  function setSessionProject(sessionId, projectId) {
    const rec = getSession(sessionId);
    if (!rec) throw new BridgeError(ERROR_CODES.SESSION_REQUIRED, `未找到会话凭证: ${sessionId}`);
    rec.projectId = projectId;
    rec.revision += 1;
    rec.updatedAt = new Date().toISOString();
    saveSessions();
    return { ...rec };
  }

  function listSessions() {
    return Object.values(sessions).map((s) => ({ ...s }));
  }

  function buildAllowOptions(category, command) {
    if (category === 'command') {
      const prefix = extractSafeCommandPrefix(command);
      if (prefix) {
        return [
          { decision: 'allow_similar', label: `允许同类 (${prefix})`, prefix },
          { decision: 'allow_all', label: '允许所有命令' },
        ];
      }
      return [{ decision: 'allow_all', label: '允许所有命令' }];
    }
    return [{ decision: 'allow_all', label: '允许全部' }];
  }

  function resolveEffectiveDecision({ projectId, sessionId, category, taskName, command }) {
    const session = sessionId ? getSession(sessionId) : null;
    if (session && session.mode === 'paused') {
      return { decision: 'deny', reason: '当前会话已暂停 (paused)' };
    }
    const isMutating = category !== 'read';
    if (session && session.mode === 'read_only' && isMutating) {
      return { decision: 'deny', reason: '当前会话处于只读模式 (read_only)' };
    }

    const rec = getPolicyRecord(projectId);
    let decision = rec.policy[category] || 'ask';

    if (category === 'task' && taskName) {
      decision = rec.policy.tasks?.[taskName] || rec.policy.command || 'ask';
    } else if (category === 'command' && decision === 'ask') {
      const prefix = extractSafeCommandPrefix(command);
      if (prefix && rec.policy.commandAllowPrefixes.includes(prefix)) {
        decision = 'allow';
      }
    }

    if (session && session.mode === 'ask' && isMutating && decision === 'allow') {
      decision = 'ask';
    }

    return { decision, policyRevision: rec.revision, session };
  }

  async function evaluateAndRequest({
    projectId,
    connectionId = 'default',
    sessionId = null,
    action,
    category,
    taskName = null,
    targets = [],
    summary = '',
    diff = null,
    command = null,
    cwd = null,
    approvalWaitMs = defaultApprovalWaitMs,
    bypassApprovalId = null,
  }) {
    purgeExpiredApprovals();

    if (bypassApprovalId) {
      const apr = approvals.find((a) => a.id === bypassApprovalId);
      if (
        apr &&
        apr.projectId === projectId &&
        apr.action === action &&
        (apr.status === 'approved' || apr.status === 'allow_once')
      ) {
        apr.status = 'executed';
        apr.executedAt = new Date().toISOString();
        saveApprovals();
        return { allowed: true, approvalId: apr.id };
      }
    }

    const effective = resolveEffectiveDecision({
      projectId,
      sessionId,
      category,
      taskName,
      command,
    });

    if (effective.decision === 'allow') {
      return { allowed: true, approvalId: null };
    }
    if (effective.decision === 'deny') {
      return {
        allowed: false,
        denied: true,
        reason: effective.reason || `项目策略禁止操作: ${category}`,
      };
    }

    const now = Date.now();
    const allowOptions = effective.session?.mode === 'ask'
      ? []
      : buildAllowOptions(category, command);
    const approval = {
      id: `apr_${crypto.randomBytes(6).toString('hex')}`,
      connectionId,
      projectId,
      sessionId: sessionId || null,
      action,
      category,
      taskName: taskName || null,
      risk: HIGH_RISK_CATEGORIES.has(category) ? 'high' : 'normal',
      targets: Array.isArray(targets) ? targets : [],
      summary,
      diff: diff || null,
      command: command || null,
      cwd: cwd || null,
      policyRevision: effective.policyRevision,
      allowOptions,
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(),
    };

    approvals.unshift(approval);
    saveApprovals();

    const waitMs = Math.max(0, Math.min(Number(approvalWaitMs) || 0, MAX_APPROVAL_WAIT_MS));
    if (waitMs > 0) {
      const decided = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          emitter.off(`decided:${approval.id}`, onDecided);
          resolve(null);
        }, waitMs);
        const onDecided = (apr) => {
          clearTimeout(timer);
          resolve(apr);
        };
        emitter.once(`decided:${approval.id}`, onDecided);
      });

      if (decided) {
        if (decided.status === 'approved') {
          decided.status = 'executed';
          decided.executedAt = new Date().toISOString();
          saveApprovals();
          return { allowed: true, approvalId: decided.id };
        }
        return {
          allowed: false,
          denied: true,
          status: decided.status,
          approvalId: decided.id,
          reason: `审批结果: ${decided.status}`,
        };
      }
    }

    return {
      allowed: false,
      pending: true,
      approval,
    };
  }

  function listApprovals({ status = null } = {}) {
    purgeExpiredApprovals();
    return status ? approvals.filter((a) => a.status === status) : [...approvals];
  }

  function getApproval(id) {
    purgeExpiredApprovals();
    return approvals.find((a) => a.id === id) || null;
  }

  function decideApproval({ id, decision }) {
    purgeExpiredApprovals();
    const apr = approvals.find((a) => a.id === id);
    if (!apr) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, `未找到审批请求: ${id}`);
    }
    if (apr.status !== 'pending') {
      throw new BridgeError(ERROR_CODES.EXECUTION_FAILED, `审批请求已处理 (${apr.status})`);
    }
    const now = new Date().toISOString();
    if (decision === 'deny' || decision === 'cancel') {
      apr.status = decision === 'deny' ? 'denied' : 'cancelled';
      apr.decidedAt = now;
      apr.decision = decision;
      saveApprovals();
      emitter.emit(`decided:${apr.id}`, apr);
      return { ...apr };
    }

    if (decision === 'allow_once') {
      apr.status = 'approved';
      apr.decidedAt = now;
      apr.decision = decision;
      saveApprovals();
      emitter.emit(`decided:${apr.id}`, apr);
      return { ...apr };
    }

    if (decision === 'allow_similar') {
      const prefix = extractSafeCommandPrefix(apr.command);
      if (!prefix) {
        throw new BridgeError(
          ERROR_CODES.PERMISSION_DENIED,
          '复合命令或包含重定向/子 shell 的命令禁止使用「允许同类」',
        );
      }
      const rec = getPolicyRecord(apr.projectId);
      if (!rec.policy.commandAllowPrefixes.includes(prefix)) {
        rec.policy.commandAllowPrefixes.push(prefix);
        rec.revision += 1;
        savePolicies();
        markPendingApprovalsStale(apr.projectId, rec.revision - 1);
      }
      apr.status = 'approved';
      apr.decidedAt = now;
      apr.decision = decision;
      saveApprovals();
      emitter.emit(`decided:${apr.id}`, apr);
      return { ...apr, addedPrefix: prefix };
    }

    if (decision === 'allow_all') {
      const rec = getPolicyRecord(apr.projectId);
      if (apr.category === 'task' && apr.taskName) {
        rec.policy.tasks = { ...rec.policy.tasks, [apr.taskName]: 'allow' };
      } else if (['read', 'write', 'delete', 'git_write', 'git_push', 'command'].includes(apr.category)) {
        rec.policy[apr.category] = 'allow';
      }
      rec.revision += 1;
      savePolicies();
      markPendingApprovalsStale(apr.projectId, rec.revision - 1);
      apr.status = 'approved';
      apr.decidedAt = now;
      apr.decision = decision;
      saveApprovals();
      emitter.emit(`decided:${apr.id}`, apr);
      return { ...apr };
    }

    throw new BridgeError(ERROR_CODES.INVALID_PATH, `无效审批决议: ${decision}`);
  }

  function recordProgress({
    connectionId = 'default',
    projectId = null,
    sessionId = null,
    stage = 'explore',
    step = '',
    summary = '',
    plan = [],
    needAttention = false,
  }) {
    const entry = {
      id: `prg_${crypto.randomBytes(5).toString('hex')}`,
      connectionId,
      projectId,
      sessionId,
      stage,
      step,
      summary,
      plan: Array.isArray(plan) ? plan.slice(0, 20) : [],
      needAttention: Boolean(needAttention),
      createdAt: new Date().toISOString(),
    };
    progressUpdates.unshift(entry);
    if (progressUpdates.length > MAX_PROGRESS_ENTRIES) {
      progressUpdates = progressUpdates.slice(0, MAX_PROGRESS_ENTRIES);
    }
    saveProgress();
    return entry;
  }

  function listProgress({ sessionId = null, limit = 20 } = {}) {
    const filtered = sessionId
      ? progressUpdates.filter((p) => p.sessionId === sessionId)
      : progressUpdates;
    return filtered.slice(0, limit);
  }

  function enqueueNote({ text, mode = 'note', sessionId = null, scope = 'session', from = 'owner' }) {
    const entry = {
      id: `note_${crypto.randomBytes(5).toString('hex')}`,
      text: String(text || '').trim(),
      mode: mode === 'steer' ? 'steer' : 'note',
      scope: scope === 'all' ? 'all' : 'session',
      sessionId: scope === 'all' ? null : (sessionId || null),
      from,
      status: 'queued',
      createdAt: new Date().toISOString(),
      deliveredAt: null,
    };
    ownerNotes.unshift(entry);
    saveNotes();
    return entry;
  }

  function drainNotesForSession(sessionId = null) {
    const delivered = [];
    const now = new Date().toISOString();
    for (const note of ownerNotes) {
      if (note.status !== 'queued') continue;
      if (note.scope === 'all' || (sessionId && note.sessionId === sessionId)) {
        note.status = 'delivered';
        note.deliveredAt = now;
        delivered.push({
          id: note.id,
          mode: note.mode,
          text: note.text,
          from: note.from,
          createdAt: note.createdAt,
        });
      }
    }
    if (delivered.length > 0) saveNotes();
    return delivered;
  }

  function listNotes(limit = 20) {
    return ownerNotes.slice(0, limit);
  }

  return {
    listPolicies,
    getPolicyRecord,
    savePolicy,
    issueSessionTicket,
    getSession,
    setSessionMode,
    setSessionProject,
    listSessions,
    evaluateAndRequest,
    listApprovals,
    getApproval,
    decideApproval,
    recordProgress,
    listProgress,
    enqueueNote,
    drainNotesForSession,
    listNotes,
  };
}
