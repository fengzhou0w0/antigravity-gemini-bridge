import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function atomicWriteFileSync(filePath, content, options = {}) {
  const encoding = options.encoding || 'utf8';
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    if (options.mode !== undefined) {
      fs.writeFileSync(tmpPath, content, { encoding, mode: options.mode });
    } else {
      fs.writeFileSync(tmpPath, content, encoding);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function writeJsonAtomic(filePath, data, options = {}) {
  atomicWriteFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, options);
}
