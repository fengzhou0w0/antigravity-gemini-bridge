import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const TARGET = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-gemini-bridge');

const ITEMS = [
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'README.md',
  'assets',
  'rules',
  'skills',
  'src',
  path.join('ui', 'dist'),
  'node_modules',
];

fs.mkdirSync(TARGET, { recursive: true });

for (const rel of ITEMS) {
  const src = path.join(ROOT, rel);
  const dst = path.join(TARGET, rel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing build artifact: ${src}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.cpSync(src, dst, { recursive: true, force: true });
  } catch (err) {
    if (rel === 'node_modules' && fs.existsSync(dst)) {
      console.log(`[install-plugin] skipped locked node_modules (already present)`);
      continue;
    }
    throw err;
  }
}

console.log(`[install-plugin] installed to ${TARGET}`);
