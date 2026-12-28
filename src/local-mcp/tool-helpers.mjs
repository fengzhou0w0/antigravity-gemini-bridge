import { BridgeError, ERROR_CODES } from '../common/types.mjs';

export function wrapToolResult(payload, { permissions, sessionId = null, toolName = null } = {}) {
  const out = { ...payload };
  if (permissions) {
    if (typeof permissions.recordToolCall === 'function') {
      permissions.recordToolCall({ sessionId, toolName });
    }
    const notes = permissions.drainNotesForSession(sessionId);
    if (notes.length > 0) {
      out.owner_notes = notes;
    }
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
  };
}

export function wrapToolError(err) {
  const code = err instanceof BridgeError ? err.code : ERROR_CODES.EXECUTION_FAILED;
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: false, error: { code, message } }, null, 2),
      },
    ],
  };
}

export function resolveSessionContext(permissions, sessionId) {
  if (!sessionId) return { sessionId: null, sessionProjectId: null, session: null };
  const session = permissions.getSession(sessionId);
  return {
    sessionId,
    sessionProjectId: session?.projectId || null,
    session,
  };
}
