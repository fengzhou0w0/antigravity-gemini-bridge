import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import { ERROR_CODES } from '../common/types.mjs';
import { sleepAbortable } from './interface.mjs';
import { CS_GEMINI_WEB_UIA_SOURCE } from './win-uia-cs.mjs';

const GEMINI_WEB_URL = 'https://gemini.google.com/app';
const CS_HASH = crypto.createHash('sha256').update(CS_GEMINI_WEB_UIA_SOURCE, 'utf8').digest('hex').slice(0, 12);
const CACHED_DLL_PATH = path.join(os.tmpdir(), `agy-gemini-bridge-uia-${CS_HASH}.dll`);

function encodePs(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function escapePsString(s) {
  return String(s || '').replace(/'/g, "''");
}

function findBrowserExecutable() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Gemini', 'Gemini.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function buildAssemblyBootstrapPs() {
  const b64Source = Buffer.from(CS_GEMINI_WEB_UIA_SOURCE, 'utf8').toString('base64');
  const dllEsc = escapePsString(CACHED_DLL_PATH);
  return `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms | Out-Null
$dllPath = '${dllEsc}'
if (Test-Path $dllPath) {
  Add-Type -Path $dllPath -ErrorAction SilentlyContinue
}
if (-not ([System.Management.Automation.PSTypeName]'AgyGeminiWebUia').Type) {
  $src = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Source}'))
  try {
    Add-Type -TypeDefinition $src -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, System.Windows.Forms -OutputAssembly $dllPath -OutputType Library | Out-Null
    Add-Type -Path $dllPath | Out-Null
  } catch {
    Add-Type -TypeDefinition $src -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, System.Windows.Forms | Out-Null
  }
}
$pids = @(Get-Process -Name 'msedge','chrome','brave','Gemini' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
`;
}

function runPowerShell(script, timeoutMs = 25_000, signal = undefined) {
  return new Promise((resolve, reject) => {
    const encoded = encodePs(script);
    let args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
    let tmpFile = null;
    if (encoded.length > 20_000) {
      tmpFile = path.join(os.tmpdir(), `agy-gb-ps-${process.pid}-${crypto.randomBytes(4).toString('hex')}.ps1`);
      fs.writeFileSync(tmpFile, `\ufeff${script}`, 'utf8');
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpFile];
    }
    const cleanup = () => {
      if (!tmpFile) return;
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    };
    execFile(
      'powershell.exe',
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, signal },
      (err, stdout, stderr) => {
        cleanup();
        if (err) {
          resolve({ ok: false, stdout: String(stdout || ''), stderr: String(stderr || err.message), exitCode: err.code || 1 });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || ''), exitCode: 0 });
      },
    );
  });
}

function parseTrailingJson(stdout) {
  const trimmed = String(stdout || '').trim();
  const idx = trimmed.indexOf('{');
  if (idx === -1) return null;
  try {
    return JSON.parse(trimmed.slice(idx));
  } catch {
    return null;
  }
}

export async function verifyWindowsUiaCompilation() {
  if (process.platform !== 'win32') {
    return { skipped: true, reason: 'not win32' };
  }
  const script = `${buildAssemblyBootstrapPs()}
Write-Output (@{ ok = $true; typeLoaded = [bool]([System.Management.Automation.PSTypeName]'AgyGeminiWebUia').Type; dll = $dllPath; dllExists = (Test-Path $dllPath) } | ConvertTo-Json -Compress)
`;
  const res = await runPowerShell(script, 30_000);
  const parsed = parseTrailingJson(res.stdout);
  if (!res.ok || !parsed?.typeLoaded) {
    return { ok: false, error: res.stderr || res.stdout || 'UIA C# compilation failed' };
  }
  return { ok: true, ...parsed };
}

export function createWindowsGeminiWebDriver({ dataDir, bgDesktop = '' } = {}) {
  const threadsPath = dataDir ? path.join(dataDir, 'session-threads.json') : null;
  const threads = threadsPath ? readJsonSafe(threadsPath, {}) : {};
  let dispatchChain = Promise.resolve();

  function saveThreads() {
    if (threadsPath) writeJsonAtomic(threadsPath, threads);
  }

  function withDispatchLock(fn) {
    const next = dispatchChain.then(fn, fn);
    dispatchChain = next.catch(() => {});
    return next;
  }

  async function probe() {
    if (process.platform !== 'win32') {
      return {
        platform: process.platform,
        running: false,
        hasComposer: false,
        error: `${ERROR_CODES.DRIVER_UNAVAILABLE}: Windows UIA driver requires win32`,
      };
    }
    const ps = `${buildAssemblyBootstrapPs()}
[AgyGeminiWebUia]::Probe($pids, '${escapePsString(bgDesktop)}')
`;
    const res = await runPowerShell(ps, 20_000);
    const parsed = parseTrailingJson(res.stdout);
    if (!parsed) {
      return {
        platform: 'win32',
        running: false,
        hasComposer: false,
        error: res.stderr || 'Failed to parse UIA probe output',
      };
    }
    return { platform: 'win32', browserExe: findBrowserExecutable(), ...parsed };
  }

  async function ensureReady({ autoLaunch = true } = {}) {
    const status = await probe();
    if (status.running && status.hasComposer) {
      return { ok: true, ...status };
    }
    if (!autoLaunch) {
      return { ok: false, ...status };
    }
    const exe = findBrowserExecutable();
    if (!exe) {
      return {
        ok: false,
        error: `${ERROR_CODES.DRIVER_UNAVAILABLE}: 未检测到 Edge / Chrome / Brave 或 Gemini.exe`,
      };
    }
    const ps = `${buildAssemblyBootstrapPs()}
$pidOut = [AgyGeminiWebUia]::LaunchWebApp('${escapePsString(exe)}', '${GEMINI_WEB_URL}', '', '${escapePsString(bgDesktop)}')
Write-Output (@{ launchedPid = $pidOut } | ConvertTo-Json -Compress)
`;
    await runPowerShell(ps, 15_000);
    for (let i = 0; i < 8; i++) {
      await sleepAbortable(900);
      const retry = await probe();
      if (retry.running && retry.hasComposer) {
        return { ok: true, launched: true, ...retry };
      }
    }
    return {
      ok: false,
      launched: true,
      error: '已启动浏览器打开 Gemini 网页端，请确认已登录单账号并停留在对话输入框页面。',
    };
  }

  async function dispatch({ prompt, sessionId = null, newChat = false, targetThreadTitle = '' }) {
    return withDispatchLock(async () => {
      const remembered = (!newChat && sessionId && threads[sessionId]?.threadTitle) || targetThreadTitle || '';
      const b64Prompt = Buffer.from(String(prompt || ''), 'utf8').toString('base64');
      const ps = `${buildAssemblyBootstrapPs()}
$prompt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Prompt}'))
[AgyGeminiWebUia]::Dispatch($pids, '${escapePsString(bgDesktop)}', $prompt, '${escapePsString(remembered)}', ${newChat ? '$true' : '$false'})
`;
      const res = await runPowerShell(ps, 25_000);
      const parsed = parseTrailingJson(res.stdout);
      if (!parsed || !parsed.ok) {
        throw new Error(parsed?.error || res.stderr || 'Dispatch failed');
      }
      if (sessionId && parsed.threadTitle) {
        threads[sessionId] = {
          ...(threads[sessionId] || {}),
          threadTitle: parsed.threadTitle,
          updatedAt: new Date().toISOString(),
        };
        saveThreads();
      }
      return parsed;
    });
  }

  async function pollTurn({ baselineRespCount = 0, sessionId = null }) {
    const ps = `${buildAssemblyBootstrapPs()}
[AgyGeminiWebUia]::ReadTurn($pids, '${escapePsString(bgDesktop)}', ${Number(baselineRespCount) || 0})
`;
    const res = await runPowerShell(ps, 20_000);
    const parsed = parseTrailingJson(res.stdout);
    if (!parsed) {
      return { ok: false, phase: 'failed', error: res.stderr || 'ReadTurn parse error' };
    }
    if (sessionId && parsed.threadTitle) {
      threads[sessionId] = {
        ...(threads[sessionId] || {}),
        threadTitle: parsed.threadTitle,
        updatedAt: new Date().toISOString(),
      };
      saveThreads();
    }
    return parsed;
  }

  async function cancel() {
    const ps = `${buildAssemblyBootstrapPs()}
[AgyGeminiWebUia]::CancelTurn($pids, '${escapePsString(bgDesktop)}')
`;
    const res = await runPowerShell(ps, 15_000);
    return parseTrailingJson(res.stdout) || { ok: false, error: res.stderr || 'Cancel failed' };
  }

  return {
    kind: 'windows-uia-web',
    probe,
    ensureReady,
    dispatch,
    pollTurn,
    cancel,
    getThreadForSession(sessionId) {
      return threads[sessionId] || null;
    },
  };
}
