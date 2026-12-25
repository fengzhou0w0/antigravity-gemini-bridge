import { ERROR_CODES } from '../common/types.mjs';

const VALID_CODES = new Set(Object.values(ERROR_CODES));

export function inferDriverErrorCode(raw) {
  const lower = String(raw || '').toLowerCase();
  if (/take\s*over|approval required|confirm in gemini|需要接管|请确认/.test(lower)) {
    return ERROR_CODES.TAKEOVER_REQUIRED;
  }
  if (/quota|usage limit|reached your limit|额度|上限/.test(lower)) {
    return ERROR_CODES.QUOTA_EXHAUSTED;
  }
  if (/rate\s*limit|too many requests|429|限流/.test(lower)) {
    return ERROR_CODES.RATE_LIMITED;
  }
  if (/sign\s*in|logged\s*out|session expired|not signed in|重新登录|登录已过期/.test(lower)) {
    return ERROR_CODES.AUTH_REQUIRED;
  }
  if (/selector|element not found|composer not found|ui changed/.test(lower)) {
    return ERROR_CODES.UI_SELECTOR_DRIFT;
  }
  if (/not installed|driver unavailable|not found|window not found/.test(lower)) {
    return ERROR_CODES.DRIVER_UNAVAILABLE;
  }
  if (/abort|cancel/.test(lower)) {
    return ERROR_CODES.ABORTED;
  }
  if (/timeout|timed out/.test(lower)) {
    return ERROR_CODES.DISPATCH_TIMEOUT;
  }
  return ERROR_CODES.EXECUTION_FAILED;
}

export function classifyDriverFault(codeOrMessage, detail = undefined) {
  const code = VALID_CODES.has(codeOrMessage)
    ? codeOrMessage
    : inferDriverErrorCode(detail || codeOrMessage);
  const message = String(detail || codeOrMessage || code).trim() || code;

  switch (code) {
    case ERROR_CODES.TAKEOVER_REQUIRED:
      return { code, scope: 'takeover', message, retryable: false };
    case ERROR_CODES.AUTH_REQUIRED:
    case ERROR_CODES.RATE_LIMITED:
    case ERROR_CODES.QUOTA_EXHAUSTED:
      return { code, scope: 'account', message, retryable: false };
    case ERROR_CODES.DRIVER_UNAVAILABLE:
    case ERROR_CODES.UI_SELECTOR_DRIFT:
      return { code, scope: 'environment', message, retryable: false };
    case ERROR_CODES.ABORTED:
      return { code, scope: 'transient', message, retryable: false };
    default:
      return { code, scope: 'transient', message, retryable: true };
  }
}

export function sleepAbortable(ms, signal = undefined) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
