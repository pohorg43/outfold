/**
 * Cross-platform installer/updater for the latest `rtk-ai/rtk` dev prerelease (`dev-*`).
 *
 * - Zero external dependencies (Node >= 18 built-in `fetch`, `node:crypto`, `tar` / PowerShell `Expand-Archive`).
 * - Verifies SHA-256 against release `checksums.txt` before installing.
 * - Smoke-tests the extracted binary (`rtk --version`) before replacing the target.
 * - Installs into user-writable `~/.local/bin` (or updates an existing user-writable `rtk` in-place) —
 *   no sudo / UAC required, auto-discovered by both `outfold` and OpenCode's `rtk.ts`.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOME, IS_WIN } from '../config/paths.mjs';

export const RTK_RELEASES_API = 'https://api.github.com/repos/rtk-ai/rtk/releases?per_page=20';

export function resolveRtkAssetNames(platform = process.platform, arch = process.arch) {
  if (platform === 'linux' || platform === 'android') {
    if (arch === 'arm64') {
      return ['rtk-aarch64-unknown-linux-musl.tar.gz', 'rtk-aarch64-unknown-linux-gnu.tar.gz'];
    }
    if (arch === 'x64') {
      return ['rtk-x86_64-unknown-linux-musl.tar.gz', 'rtk-x86_64-unknown-linux-gnu.tar.gz'];
    }
  }
  if (platform === 'darwin') {
    if (arch === 'arm64') return ['rtk-aarch64-apple-darwin.tar.gz'];
    if (arch === 'x64') return ['rtk-x86_64-apple-darwin.tar.gz'];
  }
  if (platform === 'win32') {
    if (arch === 'arm64') return ['rtk-aarch64-pc-windows-msvc.zip', 'rtk-x86_64-pc-windows-msvc.zip'];
    if (arch === 'x64') return ['rtk-x86_64-pc-windows-msvc.zip'];
  }
  return [];
}

export function selectLatestDevRelease(releases, assetNames) {
  if (!Array.isArray(releases) || !assetNames.length) return null;
  const nonDraft = releases.filter((r) => r && !r.draft && Array.isArray(r.assets));
  const ordered = [
    ...nonDraft.filter((r) => r.prerelease && /^dev-/i.test(String(r.tag_name || ''))),
    ...nonDraft.filter((r) => !(r.prerelease && /^dev-/i.test(String(r.tag_name || ''))))
  ];
  for (const rel of ordered) {
    for (const wanted of assetNames) {
      const asset = rel.assets.find((a) => a && a.name === wanted && a.browser_download_url);
      if (asset) {
        const checksumAsset = rel.assets.find((a) => a && a.name === 'checksums.txt' && a.browser_download_url) || null;
        return {
          tag: String(rel.tag_name || ''),
          publishedAt: String(rel.published_at || ''),
          prerelease: Boolean(rel.prerelease),
          assetName: asset.name,
          downloadUrl: asset.browser_download_url,
          checksumsUrl: checksumAsset ? checksumAsset.browser_download_url : ''
        };
      }
    }
  }
  return null;
}

export function parseChecksumForAsset(checksumsText, assetName) {
  for (const line of String(checksumsText || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m && path.basename(m[2].trim()) === assetName) {
      return m[1].toLowerCase();
    }
  }
  return null;
}

export function getRtkVersionBanner(rtkBin) {
  if (!rtkBin || !fs.existsSync(rtkBin)) return '';
  try {
    return execFileSync(rtkBin, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

export function resolveRtkInstallTarget(existingBin = null) {
  const exe = IS_WIN ? 'rtk.exe' : 'rtk';
  if (existingBin && fs.existsSync(existingBin)) {
    const dir = path.dirname(existingBin);
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      fs.accessSync(existingBin, fs.constants.W_OK);
      return existingBin;
    } catch {}
  }
  return path.join(HOME, '.local', 'bin', exe);
}

function isDirOnPath(dir) {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '');
  const want = IS_WIN ? norm(dir).toLowerCase() : norm(dir);
  return (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .some((p) => {
      try {
        const cur = IS_WIN ? norm(p).toLowerCase() : norm(p);
        return cur === want;
      } catch {
        return false;
      }
    });
}

function findExtractedBinary(rootDir, exeName) {
  const direct = path.join(rootDir, exeName);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory()) {
      const nested = findExtractedBinary(path.join(rootDir, e.name), exeName);
      if (nested) return nested;
    }
  }
  return null;
}

function extractArchive(archivePath, assetName, destDir) {
  if (assetName.endsWith('.tar.gz') || assetName.endsWith('.tgz')) {
    execFileSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'pipe', timeout: 30000 });
    return;
  }
  if (assetName.endsWith('.zip')) {
    try {
      execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'pipe', timeout: 30000 });
      return;
    } catch (tarErr) {
      if (IS_WIN) {
        const esc = (s) => s.replace(/'/g, "''");
        execFileSync(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${esc(archivePath)}' -DestinationPath '${esc(destDir)}' -Force`
          ],
          { stdio: 'pipe', timeout: 30000 }
        );
        return;
      }
      execFileSync('unzip', ['-qo', archivePath, '-d', destDir], { stdio: 'pipe', timeout: 30000 });
      return;
    }
  }
  throw new Error(`Unsupported RTK archive format: ${assetName}`);
}

async function fetchWithTimeout(url, fetchImpl, headers, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers, redirect: 'follow', signal: ctrl.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLatestRtkDevRelease({
  platform = process.platform,
  arch = process.arch,
  apiUrl = RTK_RELEASES_API,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000
} = {}) {
  const assetNames = resolveRtkAssetNames(platform, arch);
  if (!assetNames.length) {
    throw new Error(`No prebuilt RTK binary available for ${platform}/${arch}`);
  }
  const headers = {
    'User-Agent': 'outfold-installer',
    Accept: 'application/vnd.github+json'
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const res = await fetchWithTimeout(apiUrl, fetchImpl, headers, timeoutMs);
  const releases = await res.json();
  const selected = selectLatestDevRelease(releases, assetNames);
  if (!selected) {
    throw new Error(`No matching RTK dev release asset (${assetNames.join(' / ')}) found`);
  }
  return selected;
}

export async function installLatestRtkDev({
  existingBin = null,
  targetPath = null,
  platform = process.platform,
  arch = process.arch,
  apiUrl = RTK_RELEASES_API,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30000,
  onProgress = null
} = {}) {
  const log = typeof onProgress === 'function' ? onProgress : () => {};
  log('fetching');
  const rel = await fetchLatestRtkDevRelease({ platform, arch, apiUrl, fetchImpl, timeoutMs: Math.min(timeoutMs, 15000) });
  log(`release:${rel.tag}:${rel.assetName}`);

  log('downloading');
  const dlHeaders = { 'User-Agent': 'outfold-installer' };
  const archiveRes = await fetchWithTimeout(rel.downloadUrl, fetchImpl, dlHeaders, timeoutMs);
  const archiveBuf = Buffer.from(await archiveRes.arrayBuffer());

  let sha256Verified = false;
  if (rel.checksumsUrl) {
    log('verifying');
    const csRes = await fetchWithTimeout(rel.checksumsUrl, fetchImpl, dlHeaders, Math.min(timeoutMs, 15000));
    const csText = await csRes.text();
    const expected = parseChecksumForAsset(csText, rel.assetName);
    if (expected) {
      const actual = crypto.createHash('sha256').update(archiveBuf).digest('hex');
      if (actual !== expected) {
        throw new Error(`SHA-256 mismatch for ${rel.assetName}: expected ${expected}, got ${actual}`);
      }
      sha256Verified = true;
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-rtk-install-'));
  try {
    const archivePath = path.join(tmpDir, rel.assetName);
    const extractDir = path.join(tmpDir, 'out');
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(archivePath, archiveBuf);

    log('extracting');
    extractArchive(archivePath, rel.assetName, extractDir);

    const exeName = platform === 'win32' ? 'rtk.exe' : 'rtk';
    const extractedBin = findExtractedBinary(extractDir, exeName);
    if (!extractedBin) {
      throw new Error(`Archive ${rel.assetName} did not contain ${exeName}`);
    }
    if (platform !== 'win32') {
      fs.chmodSync(extractedBin, 0o755);
    }

    // Smoke-test before touching the user's destination
    let versionBanner = '';
    if (platform === process.platform && arch === process.arch) {
      log('testing');
      versionBanner = getRtkVersionBanner(extractedBin);
      if (!versionBanner) {
        throw new Error(`Downloaded RTK binary failed execution check (--version)`);
      }
    }

    log('installing');
    const dest = targetPath || resolveRtkInstallTarget(existingBin);
    const destDir = path.dirname(dest);
    fs.mkdirSync(destDir, { recursive: true });

    const staged = path.join(destDir, `.${exeName}.tmp.${process.pid}`);
    fs.copyFileSync(extractedBin, staged);
    if (platform !== 'win32') {
      fs.chmodSync(staged, 0o755);
    }
    try {
      fs.renameSync(staged, dest);
    } catch {
      fs.copyFileSync(staged, dest);
      try {
        fs.unlinkSync(staged);
      } catch {}
    }

    return {
      tag: rel.tag,
      assetName: rel.assetName,
      dest,
      versionBanner,
      sha256Verified,
      onPath: isDirOnPath(destDir)
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}
