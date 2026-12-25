import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeError, ERROR_CODES } from './types.mjs';

export function normalizePath(p) {
  if (typeof p !== 'string') return '';
  return path.resolve(p).replace(/[\\/]+$/, (m, offset, str) => {
    // Keep root slash on "/" or "C:\"
    if (offset === 0) return m[0];
    if (/^[a-zA-Z]:$/.test(str.slice(0, offset))) return m[0];
    return '';
  });
}

export function toPosixRel(baseDir, targetAbsPath) {
  return path.relative(baseDir, targetAbsPath).replace(/\\/g, '/');
}

export function isSameOrSubPath(candidate, parent) {
  const c = normalizePath(candidate);
  const p = normalizePath(parent);
  if (!c || !p) return false;
  const cmpC = process.platform === 'win32' ? c.toLowerCase() : c;
  const cmpP = process.platform === 'win32' ? p.toLowerCase() : p;
  if (cmpC === cmpP) return true;
  const sep = cmpP.endsWith('\\') || cmpP.endsWith('/') ? '' : path.sep;
  return cmpC.startsWith(cmpP + sep);
}

export function isDriveRoot(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const resolved = path.resolve(rawPath.trim());
  const root = path.parse(resolved).root;
  const norm = (s) => s.replace(/[\\/]+$/, '').toLowerCase();
  return norm(resolved) === norm(root);
}

export function getDefaultProtectedDirs(extraProtectedDirs = []) {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.ssh'),
    path.join(home, '.gnupg'),
    path.join(home, '.aws'),
    ...extraProtectedDirs.filter(Boolean),
  ];
  const envKeys = [
    'SystemRoot',
    'windir',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
  ];
  for (const key of envKeys) {
    if (process.env[key]) dirs.push(process.env[key]);
  }
  return dirs.map((d) => normalizePath(d)).filter(Boolean);
}

export function isProtectedPath(absPath, extraProtectedDirs = []) {
  const resolved = normalizePath(absPath);
  if (!resolved) return true;

  const home = os.homedir();
  const geminiConfigJson = normalizePath(path.join(home, '.gemini', 'config', 'config.json'));
  if (
    process.platform === 'win32'
      ? resolved.toLowerCase() === geminiConfigJson.toLowerCase()
      : resolved === geminiConfigJson
  ) {
    return true;
  }

  for (const dir of getDefaultProtectedDirs(extraProtectedDirs)) {
    if (isSameOrSubPath(resolved, dir)) {
      return true;
    }
  }
  return false;
}

function realpathWithNearestParent(absPath) {
  const missingSegments = [];
  let current = absPath;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return absPath;
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export function validateRawPathInput(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
    throw new BridgeError(ERROR_CODES.INVALID_PATH, '路径不能为空');
  }
  if (rawTarget.includes('\0')) {
    throw new BridgeError(ERROR_CODES.INVALID_PATH, '路径包含非法空字节');
  }
  if (/^(?:file|https?|ftp|data|javascript):/i.test(rawTarget.trim())) {
    throw new BridgeError(ERROR_CODES.INVALID_PATH, `不允许协议 URL 作为文件路径: ${rawTarget}`);
  }
  return rawTarget.trim();
}

export function resolveSafeWorkspacePath(workspaceRoot, rawTarget, opts = {}) {
  const cleaned = validateRawPathInput(rawTarget);
  const rootResolved = realpathWithNearestParent(path.resolve(workspaceRoot));
  const candidate = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(rootResolved, cleaned);
  const realCandidate = realpathWithNearestParent(candidate);

  if (!isSameOrSubPath(realCandidate, rootResolved)) {
    throw new BridgeError(
      ERROR_CODES.OUTSIDE_WORKSPACE,
      `路径越界，不在工作区范围内: ${rawTarget}`,
      { workspaceRoot: rootResolved, target: rawTarget },
    );
  }

  if (isProtectedPath(realCandidate, opts.extraProtectedDirs || [])) {
    throw new BridgeError(
      ERROR_CODES.INVALID_PATH,
      `拒绝访问受保护的系统或凭据路径: ${rawTarget}`,
    );
  }

  return {
    absPath: realCandidate,
    relPosix: toPosixRel(rootResolved, realCandidate) || '.',
    workspaceRoot: rootResolved,
  };
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function buildUnifiedDiff(relPath, oldText, newText, maxLines = 160) {
  const oldLines = oldText === '' ? [] : oldText.replace(/\r\n/g, '\n').split('\n');
  const newLines = newText === '' ? [] : newText.replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  const ctxStart = Math.max(0, prefix - 3);
  const oldCtxEnd = Math.min(oldLines.length, oldEnd + 3);
  const newCtxEnd = Math.min(newLines.length, newEnd + 3);

  const removedCount = oldEnd - prefix;
  const addedCount = newEnd - prefix;

  const lines = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${ctxStart + 1},${oldCtxEnd - ctxStart} +${ctxStart + 1},${newCtxEnd - ctxStart} @@`,
  ];

  for (let i = ctxStart; i < prefix; i++) lines.push(` ${oldLines[i]}`);
  for (let i = prefix; i < oldEnd; i++) lines.push(`-${oldLines[i]}`);
  for (let i = prefix; i < newEnd; i++) lines.push(`+${newLines[i]}`);
  for (let i = oldEnd; i < oldCtxEnd; i++) lines.push(` ${oldLines[i]}`);

  const truncated = lines.length > maxLines;
  const rendered = truncated ? [...lines.slice(0, maxLines), '... (diff truncated)'] : lines;

  return {
    diff: rendered.join('\n'),
    addedLines: addedCount,
    removedLines: removedCount,
    summary: `+${addedCount} / -${removedCount} lines`,
    truncated,
  };
}
