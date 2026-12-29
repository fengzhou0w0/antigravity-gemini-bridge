export const PLUGIN_NAME = 'antigravity-gemini-bridge';
export const PLUGIN_DISPLAY_NAME = 'Antigravity Gemini Bridge';
export const PLUGIN_VERSION = '2.1.0';
export const GITHUB_REPO = 'fengzhou0w0/antigravity-gemini-bridge';
export const DEFAULT_RELAY_SERVER_URL = 'https://relay.gemini-bridge.bar';
export const APP_URI = 'ui://antigravity-gemini-bridge/panel.html';

export const DEFAULT_LOCAL_MCP_PORT = 8787;
export const DEFAULT_PUBLIC_URL = '';

export const MAX_READ_BYTES = 256 * 1024;
export const MAX_BATCH_READ_BYTES = 512 * 1024;
export const MAX_SEARCH_FILE_BYTES = 512 * 1024;
export const MAX_COMMAND_LOG_BYTES = 128 * 1024;
export const APPROVAL_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_WAIT_MS = 45 * 1000;
export const MAX_PROGRESS_ENTRIES = 200;
export const MAX_PROJECTS = 64;

export const ERROR_CODES = Object.freeze({
  INVALID_PATH: 'INVALID_PATH',
  OUTSIDE_WORKSPACE: 'OUTSIDE_WORKSPACE',
  DRIVE_ROOT_DISABLED: 'DRIVE_ROOT_DISABLED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  SESSION_REQUIRED: 'SESSION_REQUIRED',
  DRIVER_UNAVAILABLE: 'DRIVER_UNAVAILABLE',
  TAKEOVER_REQUIRED: 'TAKEOVER_REQUIRED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  RATE_LIMITED: 'RATE_LIMITED',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  UI_SELECTOR_DRIFT: 'UI_SELECTOR_DRIFT',
  DISPATCH_TIMEOUT: 'DISPATCH_TIMEOUT',
  BUSY: 'BUSY',
  WEB_GENERATING: 'WEB_GENERATING',
  ABORTED: 'ABORTED',
  EXECUTION_FAILED: 'EXECUTION_FAILED',
});

export const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'coverage',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.qxqy-mcp-cache',
  'gemini-local-mcp',
]);

export const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tiff', '.avif',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.obj', '.o', '.a', '.lib', '.pdb',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.mp4', '.webm', '.avi', '.mov', '.mkv',
  '.db', '.sqlite', '.sqlite3', '.node', '.pyc', '.pyo', '.class', '.jar', '.war',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.gil', '.gia', '.gir',
]);

export class BridgeError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
