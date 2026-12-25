export function createMockGeminiWebDriver({ script = [] } = {}) {
  let dispatchCount = 0;
  let activeTurn = null;
  const threads = new Map();
  const dispatchHistory = [];
  let cancelled = false;

  return {
    kind: 'mock-gemini-web',
    dispatchHistory,
    async probe() {
      return {
        platform: 'mock',
        running: true,
        hasComposer: true,
        isGenerating: Boolean(activeTurn && activeTurn.pollsLeft > 0),
        threadTitle: activeTurn?.threadTitle || '',
      };
    },
    async ensureReady() {
      return { ok: true, running: true, hasComposer: true };
    },
    async dispatch({ prompt, sessionId = null, newChat = false, targetThreadTitle = '' }) {
      const idx = dispatchCount++;
      const step = script[idx] || {};
      const threadTitle = (!newChat && sessionId && threads.get(sessionId))
        || targetThreadTitle
        || step.threadTitle
        || `Mock Thread ${idx + 1}`;
      if (sessionId) threads.set(sessionId, threadTitle);
      dispatchHistory.push({ prompt, sessionId, newChat, threadTitle, idx });
      cancelled = false;
      activeTurn = {
        idx,
        threadTitle,
        baselineRespCount: idx,
        pollsSeen: 0,
        chunks: step.chunks || [step.response || `Mock reply #${idx + 1}`],
        takeoverReason: step.takeoverReason || '',
        onPoll: step.onPoll || null,
      };
      return {
        ok: true,
        baselineUserCount: idx,
        baselineRespCount: idx,
        threadTitle,
      };
    },
    async pollTurn() {
      if (cancelled) {
        return { ok: true, phase: 'completed', isGenerating: false, text: '[cancelled]', threadTitle: activeTurn?.threadTitle || '' };
      }
      if (!activeTurn) {
        return { ok: true, phase: 'completed', isGenerating: false, text: '', threadTitle: '' };
      }
      activeTurn.pollsSeen += 1;
      if (typeof activeTurn.onPoll === 'function') {
        await activeTurn.onPoll(activeTurn.pollsSeen);
      }
      if (activeTurn.takeoverReason && activeTurn.pollsSeen === 1) {
        return {
          ok: true,
          phase: 'awaiting_takeover',
          isGenerating: false,
          takeoverReason: activeTurn.takeoverReason,
          threadTitle: activeTurn.threadTitle,
          text: '',
        };
      }
      const chunkIdx = Math.min(activeTurn.pollsSeen - 1, activeTurn.chunks.length - 1);
      const isLast = activeTurn.pollsSeen >= activeTurn.chunks.length;
      return {
        ok: true,
        phase: isLast ? 'completed' : 'running',
        isGenerating: !isLast,
        respCount: activeTurn.baselineRespCount + 1,
        threadTitle: activeTurn.threadTitle,
        text: activeTurn.chunks[chunkIdx],
      };
    },
    async cancel() {
      cancelled = true;
      return { ok: true };
    },
    getThreadForSession(sessionId) {
      const t = threads.get(sessionId);
      return t ? { threadTitle: t } : null;
    },
  };
}
