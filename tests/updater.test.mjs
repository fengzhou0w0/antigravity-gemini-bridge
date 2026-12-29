import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compareSemver, createPluginUpdater } from '../src/plugin-mcp/updater.mjs';

function createZipFromDir(srcDir, zipPath) {
  if (process.platform === 'win32') {
    const esc = (s) => s.replace(/'/g, "''");
    const cmd = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null',
      `if (Test-Path -LiteralPath '${esc(zipPath)}') { Remove-Item -LiteralPath '${esc(zipPath)}' -Force }`,
      `[System.IO.Compression.ZipFile]::CreateFromDirectory('${esc(srcDir)}', '${esc(zipPath)}')`,
    ].join('; ');
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { windowsHide: true },
    );
    return;
  }
  execFileSync('zip', ['-rq', zipPath, '.'], { cwd: srcDir });
}

function makeResponse({ status = 200, json = null, buffer = null, text = null }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
    text: async () => (text !== null ? text : buffer ? buffer.toString('utf8') : ''),
    arrayBuffer: async () => {
      const b = buffer || Buffer.from(text || '', 'utf8');
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  };
}

test('compareSemver compares versions accurately', () => {
  assert.equal(compareSemver('2.1.0', '2.0.0'), 1);
  assert.equal(compareSemver('v2.1.0', '2.1.0'), 0);
  assert.equal(compareSemver('2.0.9', '2.1.0'), -1);
  assert.equal(compareSemver('2.1.0-beta.1', '2.1.0'), -1);
  assert.equal(compareSemver('2.1.0', '2.1.0-beta.1'), 1);
});

test('checkForUpdates handles new release, cache hit, up-to-date, and 404 no release', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-upd-check-'));
  try {
    let calls = 0;
    const updater = createPluginUpdater({
      pluginRoot: path.join(tmpDir, 'plugin'),
      dataDir: path.join(tmpDir, 'data'),
      repo: 'owner/repo',
      currentVersion: '2.0.0',
      fetchImpl: async () => {
        calls += 1;
        return makeResponse({
          json: {
            tag_name: 'v2.2.0',
            name: 'Release 2.2.0',
            body: '新增一键更新',
            published_at: '2026-12-29T00:00:00Z',
            html_url: 'https://github.com/owner/repo/releases/tag/v2.2.0',
            assets: [
              {
                name: 'antigravity-gemini-bridge-v2.2.0.zip',
                browser_download_url: 'https://github.com/owner/repo/releases/download/v2.2.0/antigravity-gemini-bridge-v2.2.0.zip',
              },
            ],
          },
        });
      },
    });

    const first = await updater.checkForUpdates();
    assert.equal(first.ok, true);
    assert.equal(first.hasUpdate, true);
    assert.equal(first.latestVersion, '2.2.0');
    assert.equal(first.fromCache, false);
    assert.equal(calls, 1);

    const cached = await updater.checkForUpdates();
    assert.equal(cached.fromCache, true);
    assert.equal(calls, 1);

    const forced = await updater.checkForUpdates({ force: true });
    assert.equal(forced.fromCache, false);
    assert.equal(calls, 2);

    const updater404 = createPluginUpdater({
      pluginRoot: path.join(tmpDir, 'plugin'),
      dataDir: path.join(tmpDir, 'data-404'),
      repo: 'owner/empty',
      currentVersion: '2.0.0',
      fetchImpl: async () => makeResponse({ status: 404 }),
    });
    const noRel = await updater404.checkForUpdates({ force: true });
    assert.equal(noRel.ok, true);
    assert.equal(noRel.hasUpdate, false);
    assert.equal(noRel.noReleaseYet, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('applyUpdate blocks .git dev repo, rejects bad SHA-256, and updates cleanly preserving dataDir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-upd-apply-'));
  try {
    // 1. Dev repo guard
    const devRoot = path.join(tmpDir, 'dev-plugin');
    fs.mkdirSync(path.join(devRoot, '.git'), { recursive: true });
    const devUpdater = createPluginUpdater({
      pluginRoot: devRoot,
      dataDir: path.join(tmpDir, 'dev-data'),
      currentVersion: '2.0.0',
      fetchImpl: async () => {
        throw new Error('should not fetch for dev repo');
      },
    });
    const devRes = await devUpdater.applyUpdate();
    assert.equal(devRes.ok, false);
    assert.equal(devRes.isDevRepo, true);

    // 2. Build a valid update archive
    const pluginRoot = path.join(tmpDir, 'installed');
    const dataDir = path.join(tmpDir, 'installed-data');
    fs.mkdirSync(path.join(pluginRoot, 'src', 'plugin-mcp'), { recursive: true });
    fs.mkdirSync(path.join(pluginRoot, 'ui', 'dist'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-gemini-bridge', version: '2.0.0' }));
    fs.writeFileSync(path.join(pluginRoot, 'src', 'plugin-mcp', 'index.mjs'), '// v2.0.0');
    fs.writeFileSync(path.join(pluginRoot, 'ui', 'dist', 'panel.html'), '<h1>v2.0.0</h1>');
    fs.writeFileSync(path.join(dataDir, 'keep-me.json'), '{"secret":true}');

    const pkgSrc = path.join(tmpDir, 'pkg-src');
    fs.mkdirSync(path.join(pkgSrc, 'src', 'plugin-mcp'), { recursive: true });
    fs.mkdirSync(path.join(pkgSrc, 'ui', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkgSrc, 'plugin.json'), JSON.stringify({ name: 'antigravity-gemini-bridge', version: '2.2.0' }));
    fs.writeFileSync(path.join(pkgSrc, 'src', 'plugin-mcp', 'index.mjs'), '// v2.2.0');
    fs.writeFileSync(path.join(pkgSrc, 'ui', 'dist', 'panel.html'), '<h1>v2.2.0</h1>');
    const zipPath = path.join(tmpDir, 'release-2.2.0.zip');
    createZipFromDir(pkgSrc, zipPath);
    const zipBuf = fs.readFileSync(zipPath);
    const realSha = crypto.createHash('sha256').update(zipBuf).digest('hex');

    const releasePayload = {
      tag_name: 'v2.2.0',
      name: 'v2.2.0',
      body: 'test release',
      assets: [
        {
          name: 'antigravity-gemini-bridge-v2.2.0.zip',
          browser_download_url: 'https://github.com/owner/repo/releases/download/v2.2.0/antigravity-gemini-bridge-v2.2.0.zip',
        },
        {
          name: 'SHA256SUMS.txt',
          browser_download_url: 'https://github.com/owner/repo/releases/download/v2.2.0/SHA256SUMS.txt',
        },
      ],
    };

    // 2a. Bad SHA-256 rejected
    const badShaUpdater = createPluginUpdater({
      pluginRoot,
      dataDir,
      repo: 'owner/repo',
      currentVersion: '2.0.0',
      fetchImpl: async (url) => {
        if (url.includes('api.github.com')) return makeResponse({ json: releasePayload });
        if (url.endsWith('.zip')) return makeResponse({ buffer: zipBuf });
        if (url.endsWith('SHA256SUMS.txt')) {
          return makeResponse({ text: `${'0'.repeat(64)}  antigravity-gemini-bridge-v2.2.0.zip\n` });
        }
        return makeResponse({ status: 404 });
      },
    });
    const badShaRes = await badShaUpdater.applyUpdate({ forceCheck: true });
    assert.equal(badShaRes.ok, false);
    assert.ok(badShaRes.error.includes('SHA-256'));
    assert.equal(fs.readFileSync(path.join(pluginRoot, 'src', 'plugin-mcp', 'index.mjs'), 'utf8'), '// v2.0.0');

    // 2b. Valid SHA-256 updates cleanly and preserves dataDir
    let stopped = false;
    const goodUpdater = createPluginUpdater({
      pluginRoot,
      dataDir,
      repo: 'owner/repo',
      currentVersion: '2.0.0',
      stopBeforeApply: async () => {
        stopped = true;
      },
      fetchImpl: async (url) => {
        if (url.includes('api.github.com')) return makeResponse({ json: releasePayload });
        if (url.endsWith('.zip')) return makeResponse({ buffer: zipBuf });
        if (url.endsWith('SHA256SUMS.txt')) {
          return makeResponse({ text: `${realSha}  antigravity-gemini-bridge-v2.2.0.zip\n` });
        }
        return makeResponse({ status: 404 });
      },
    });
    const okRes = await goodUpdater.applyUpdate({ forceCheck: true });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.updatedFrom, '2.0.0');
    assert.equal(okRes.updatedTo, '2.2.0');
    assert.equal(stopped, true);
    assert.equal(fs.readFileSync(path.join(pluginRoot, 'src', 'plugin-mcp', 'index.mjs'), 'utf8'), '// v2.2.0');
    assert.equal(fs.readFileSync(path.join(pluginRoot, 'ui', 'dist', 'panel.html'), 'utf8'), '<h1>v2.2.0</h1>');
    assert.equal(fs.readFileSync(path.join(dataDir, 'keep-me.json'), 'utf8'), '{"secret":true}');
    assert.ok(okRes.backupPath && fs.existsSync(path.join(okRes.backupPath, 'plugin.json')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
