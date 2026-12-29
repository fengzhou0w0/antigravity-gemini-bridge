import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import { GITHUB_REPO, PLUGIN_VERSION } from '../common/types.mjs';

const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const MANAGED_ITEMS = [
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'package-lock.json',
  'README.md',
  'LICENSE',
  'assets',
  'rules',
  'skills',
  'src',
  'ui',
  'node_modules',
];

const CORE_ITEMS = new Set([
  'plugin.json',
  'mcp_config.json',
  'src',
  'ui',
  'assets',
  'rules',
  'skills',
]);

function parseSemver(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const [core, prerelease = ''] = cleaned.split('-', 2);
  const parts = core.split('.').map((n) => {
    const v = Number.parseInt(n, 10);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  });
  while (parts.length < 3) parts.push(0);
  return { major: parts[0], minor: parts[1], patch: parts[2], prerelease };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] > pb[key]) return 1;
    if (pa[key] < pb[key]) return -1;
  }
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease !== pb.prerelease) {
    return pa.prerelease > pb.prerelease ? 1 : -1;
  }
  return 0;
}

function summarizeReleaseNotes(body, maxLen = 800) {
  const text = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen).trimEnd()}…`;
}

function validateDownloadUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || ''));
  if (parsed.protocol !== 'https:') {
    throw new Error(`不允许非 HTTPS 更新包下载地址: ${parsed.protocol}`);
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`不受信任的更新包下载域名: ${parsed.hostname}`);
  }
  return parsed.toString();
}

function parseExpectedSha256(sumsText, filename) {
  const lines = String(sumsText || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const name = path.basename(match[2].trim());
    if (!filename || name === filename) {
      return hash;
    }
  }
  return null;
}

async function sha256File(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

function runExtractArchive(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    ensureDir(destDir);
    if (process.platform === 'win32') {
      const escapePsSingle = (s) => String(s).replace(/'/g, "''");
      const cmd = [
        'Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null',
        `$zip = '${escapePsSingle(zipPath)}'`,
        `$dest = '${escapePsSingle(destDir)}'`,
        'if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }',
        '[System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $dest)',
      ].join('; ');
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { timeout: 120_000, windowsHide: true },
        (err, _stdout, stderr) => {
          if (err) {
            reject(new Error(`解压更新包失败: ${stderr || err.message}`));
            return;
          }
          resolve();
        },
      );
      return;
    }
    execFile('unzip', ['-o', zipPath, '-d', destDir], { timeout: 120_000 }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(`解压更新包失败: ${stderr || err.message}`));
        return;
      }
      resolve();
    });
  });
}

function resolveStagedPackageRoot(stagingDir) {
  if (fs.existsSync(path.join(stagingDir, 'plugin.json'))) {
    return stagingDir;
  }
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (entries.length === 1) {
    const candidate = path.join(stagingDir, entries[0].name);
    if (fs.existsSync(path.join(candidate, 'plugin.json'))) {
      return candidate;
    }
  }
  throw new Error('更新包结构无效：未找到 plugin.json');
}

function validatePackageRoot(pkgRoot) {
  const required = [
    'plugin.json',
    path.join('src', 'plugin-mcp', 'index.mjs'),
    path.join('ui', 'dist', 'panel.html'),
  ];
  for (const rel of required) {
    if (!fs.existsSync(path.join(pkgRoot, rel))) {
      throw new Error(`更新包缺少必要文件: ${rel}`);
    }
  }
  try {
    const raw = fs.readFileSync(path.join(pkgRoot, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.name) {
      throw new Error('plugin.json 缺少 name 字段');
    }
  } catch (err) {
    throw new Error(`更新包 plugin.json 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function rmDirSafe(targetPath) {
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

export function createPluginUpdater({
  pluginRoot,
  dataDir,
  repo = GITHUB_REPO,
  currentVersion = PLUGIN_VERSION,
  fetchImpl = fetch,
  stopBeforeApply = null,
} = {}) {
  const resolvedRoot = path.resolve(pluginRoot);
  const resolvedDataDir = path.resolve(dataDir);
  const cachePath = path.join(resolvedDataDir, 'update-cache.json');
  const updatesDir = path.join(resolvedDataDir, 'updates');
  ensureDir(resolvedDataDir);

  async function checkForUpdates({ force = false } = {}) {
    if (!force) {
      const cached = readJsonSafe(cachePath, null);
      if (
        cached &&
        cached.repo === repo &&
        cached.currentVersion === currentVersion &&
        typeof cached.checkedAtMs === 'number' &&
        Date.now() - cached.checkedAtMs < UPDATE_CACHE_TTL_MS
      ) {
        return { ...cached.result, fromCache: true };
      }
    }

    const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
    let res;
    try {
      res = await fetchImpl(apiUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `antigravity-gemini-bridge/${currentVersion}`,
        },
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion: null,
        error: `检查更新失败: ${err instanceof Error ? err.message : String(err)}`,
        checkedAt: new Date().toISOString(),
        fromCache: false,
      };
    }

    if (res.status === 404) {
      const result = {
        ok: true,
        hasUpdate: false,
        currentVersion,
        latestVersion: null,
        noReleaseYet: true,
        releaseName: '',
        releaseNotes: '',
        publishedAt: null,
        releaseUrl: `https://github.com/${repo}/releases`,
        downloadUrl: null,
        sha256Url: null,
        assetName: null,
        checkedAt: new Date().toISOString(),
        fromCache: false,
      };
      writeJsonAtomic(cachePath, {
        repo,
        currentVersion,
        checkedAtMs: Date.now(),
        result,
      });
      return result;
    }

    if (!res.ok) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion: null,
        error: `GitHub Releases 接口返回 HTTP ${res.status}`,
        checkedAt: new Date().toISOString(),
        fromCache: false,
      };
    }

    let payload;
    try {
      payload = await res.json();
    } catch (err) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion: null,
        error: `解析更新信息失败: ${err instanceof Error ? err.message : String(err)}`,
        checkedAt: new Date().toISOString(),
        fromCache: false,
      };
    }

    const latestVersion = String(payload?.tag_name || '').trim().replace(/^v/i, '') || null;
    const assets = Array.isArray(payload?.assets) ? payload.assets : [];
    const zipAsset = assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.zip')) || null;
    const shaAsset = assets.find((a) => String(a?.name || '').toUpperCase() === 'SHA256SUMS.TXT') || null;
    const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);

    const result = {
      ok: true,
      hasUpdate,
      currentVersion,
      latestVersion,
      releaseName: String(payload?.name || payload?.tag_name || ''),
      releaseNotes: summarizeReleaseNotes(payload?.body || ''),
      publishedAt: payload?.published_at || null,
      releaseUrl: payload?.html_url || `https://github.com/${repo}/releases`,
      downloadUrl: zipAsset?.browser_download_url || null,
      sha256Url: shaAsset?.browser_download_url || null,
      assetName: zipAsset?.name || null,
      checkedAt: new Date().toISOString(),
      fromCache: false,
    };

    writeJsonAtomic(cachePath, {
      repo,
      currentVersion,
      checkedAtMs: Date.now(),
      result,
    });
    return result;
  }

  async function applyUpdate({ forceCheck = true, allowDevOverwrite = false } = {}) {
    if (!allowDevOverwrite && fs.existsSync(path.join(resolvedRoot, '.git'))) {
      return {
        ok: false,
        error: '当前运行在源码开发目录（含 .git），为防覆盖未提交代码已阻止自动覆盖，请使用 git pull 或先构建安装。',
        isDevRepo: true,
      };
    }

    const info = await checkForUpdates({ force: forceCheck });
    if (!info.ok) {
      return { ok: false, error: info.error || '无法获取最新版本信息' };
    }
    if (!info.hasUpdate) {
      return {
        ok: false,
        error: info.noReleaseYet ? '仓库暂未发布 Release 更新包' : `当前已是最新版本 (v${currentVersion})`,
        upToDate: !info.noReleaseYet,
        noReleaseYet: Boolean(info.noReleaseYet),
      };
    }
    if (!info.downloadUrl) {
      return {
        ok: false,
        error: `最新版本 v${info.latestVersion} 缺少可下载的 .zip 安装包，请前往发布页查看`,
        releaseUrl: info.releaseUrl,
      };
    }

    let downloadUrl;
    try {
      downloadUrl = validateDownloadUrl(info.downloadUrl);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    ensureDir(updatesDir);
    const zipPath = path.join(updatesDir, `download-${info.latestVersion}.zip`);
    const stagingDir = path.join(updatesDir, `staging-${info.latestVersion}`);
    rmDirSafe(zipPath);
    rmDirSafe(stagingDir);

    let backupPath = null;
    try {
      const zipRes = await fetchImpl(downloadUrl, {
        headers: { 'User-Agent': `antigravity-gemini-bridge/${currentVersion}` },
        redirect: 'follow',
        signal: AbortSignal.timeout(120_000),
      });
      if (!zipRes.ok) {
        throw new Error(`下载更新包失败 (HTTP ${zipRes.status})`);
      }
      const zipBuf = Buffer.from(await zipRes.arrayBuffer());
      fs.writeFileSync(zipPath, zipBuf);

      if (info.sha256Url) {
        const safeShaUrl = validateDownloadUrl(info.sha256Url);
        const shaRes = await fetchImpl(safeShaUrl, {
          headers: { 'User-Agent': `antigravity-gemini-bridge/${currentVersion}` },
          redirect: 'follow',
          signal: AbortSignal.timeout(30_000),
        });
        if (!shaRes.ok) {
          throw new Error(`下载 SHA256 校验文件失败 (HTTP ${shaRes.status})`);
        }
        const shaText = await shaRes.text();
        const expected = parseExpectedSha256(shaText, info.assetName || path.basename(new URL(downloadUrl).pathname));
        if (!expected) {
          throw new Error('SHA256SUMS.txt 中未找到对应更新包的校验值');
        }
        const actual = await sha256File(zipPath);
        if (actual !== expected) {
          throw new Error(`更新包 SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
        }
      }

      await runExtractArchive(zipPath, stagingDir);
      const pkgRoot = resolveStagedPackageRoot(stagingDir);
      validatePackageRoot(pkgRoot);

      if (typeof stopBeforeApply === 'function') {
        await stopBeforeApply();
      }

      backupPath = path.join(updatesDir, `backup-${currentVersion}-${Date.now()}`);
      ensureDir(backupPath);
      const backedUpItems = [];
      for (const rel of MANAGED_ITEMS) {
        const src = path.join(resolvedRoot, rel);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(backupPath, rel);
        fs.cpSync(src, dst, { recursive: true, force: true });
        backedUpItems.push(rel);
      }

      const copyErrors = [];
      for (const rel of MANAGED_ITEMS) {
        const src = path.join(pkgRoot, rel);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(resolvedRoot, rel);
        try {
          fs.cpSync(src, dst, { recursive: true, force: true });
        } catch (err) {
          if (rel === 'node_modules' && fs.existsSync(dst)) {
            continue;
          }
          if (CORE_ITEMS.has(rel)) {
            copyErrors.push({ rel, err });
            break;
          }
        }
      }

      if (copyErrors.length > 0) {
        for (const rel of backedUpItems) {
          const bSrc = path.join(backupPath, rel);
          const rDst = path.join(resolvedRoot, rel);
          try {
            fs.cpSync(bSrc, rDst, { recursive: true, force: true });
          } catch {
            // best effort rollback
          }
        }
        const first = copyErrors[0];
        throw new Error(`覆盖文件失败 (${first.rel})，已自动回滚到旧版本: ${first.err.message}`);
      }

      rmDirSafe(zipPath);
      rmDirSafe(stagingDir);

      writeJsonAtomic(cachePath, {
        repo,
        currentVersion: info.latestVersion,
        checkedAtMs: Date.now(),
        result: {
          ...info,
          hasUpdate: false,
          currentVersion: info.latestVersion,
        },
      });

      return {
        ok: true,
        updatedFrom: currentVersion,
        updatedTo: info.latestVersion,
        needsRestart: true,
        backupPath,
      };
    } catch (err) {
      rmDirSafe(zipPath);
      rmDirSafe(stagingDir);
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        backupPath,
      };
    }
  }

  return {
    checkForUpdates,
    applyUpdate,
  };
}
