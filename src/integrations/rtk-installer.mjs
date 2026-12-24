/**
 * Cross-platform installer/updater for `rtk-ai/rtk` releases.
 *
 * - Defaults to the latest stable `v1.x` Apache-2.0 (`rtk-oss`) binary, with fallback to `rtk-*`
 *   and opt-in `--dev` (`dev-*` prereleases) or `--full` (BUSL engine edition).
 * - Zero external dependencies (Node >= 24 built-in `fetch`, `node:crypto`, `tar` / PowerShell `Expand-Archive`).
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

export const RTK_LATEST_RELEASE_API = 'https://api.github.com/repos/rtk-ai/rtk/releases/latest';
export const RTK_RELEASES_API = 'https://api.github.com/repos/rtk-ai/rtk/releases?per_page=40';
export const RTK_COMPATIBLE_MAJOR = 1;

function expandEditionNames(targets, edition = 'oss') {
  const out = [];
  for (const t of targets) {
    const ossName = `rtk-oss-${t}`;
    const fullName = `rtk-${t}`;
    if (edition === 'full') out.push(fullName, ossName);
    else out.push(ossName, fullName);
  }
  return out;
}

export function resolveRtkAssetNames(platform = process.platform, arch = process.arch, { edition = 'oss' } = {}) {
  if (platform === 'linux' || platform === 'android') {
    if (arch === 'arm64') {
      return expandEditionNames(['aarch64-unknown-linux-musl.tar.gz', 'aarch64-unknown-linux-gnu.tar.gz'], edition);
    }
    if (arch === 'x64') {
      return expandEditionNames(['x86_64-unknown-linux-musl.tar.gz', 'x86_64-unknown-linux-gnu.tar.gz'], edition);
    }
  }
  if (platform === 'darwin') {
    if (arch === 'arm64') return expandEditionNames(['aarch64-apple-darwin.tar.gz'], edition);
    if (arch === 'x64') return expandEditionNames(['x86_64-apple-darwin.tar.gz'], edition);
  }
  if (platform === 'win32') {
    if (arch === 'arm64') return expandEditionNames(['aarch64-pc-windows-msvc.zip', 'x86_64-pc-windows-msvc.zip'], edition);
    if (arch === 'x64') return expandEditionNames(['x86_64-pc-windows-msvc.zip'], edition);
  }
  return [];
}

function matchReleaseAsset(rel, assetNames) {
  if (!rel || rel.draft || !Array.isArray(rel.assets)) return null;
  for (const wanted of assetNames) {
    const asset = rel.assets.find((a) => a && a.name === wanted && a.browser_download_url);
    if (asset) {
      const checksumAsset = rel.assets.find((a) => a && a.name === 'checksums.txt' && a.browser_download_url) || null;
      return {
        tag: String(rel.tag_name || ''),
        publishedAt: String(rel.published_at || ''),
        prerelease: Boolean(rel.prerelease),
        edition: /^rtk-oss-/i.test(asset.name) ? 'oss' : 'full',
        assetName: asset.name,
        downloadUrl: asset.browser_download_url,
        checksumsUrl: checksumAsset ? checksumAsset.browser_download_url : ''
      };
    }
  }
  return null;
}

export function isCompatibleStableTag(tag, major = RTK_COMPATIBLE_MAJOR) {
  const m = String(tag || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/i);
  return Boolean(m && Number(m[1]) === major);
}

export function selectRtkRelease(releases, assetNames, { channel = 'stable', major = RTK_COMPATIBLE_MAJOR } = {}) {
  if (!Array.isArray(releases) || !assetNames.length) return null;
  const nonDraft = releases.filter((r) => r && !r.draft && Array.isArray(r.assets));
  let ordered;
  if (channel === 'dev') {
    ordered = [
      ...nonDraft.filter((r) => r.prerelease && /^dev-/i.test(String(r.tag_name || ''))),
      ...nonDraft.filter((r) => !r.prerelease && isCompatibleStableTag(r.tag_name, major)),
      ...nonDraft.filter((r) => !(r.prerelease && /^dev-/i.test(String(r.tag_name || ''))) && !isCompatibleStableTag(r.tag_name, major))
    ];
  } else {
    // Prefer latest stable within the tested major (v1.x); never auto-jump to untested v2+.
    const stableMajor = nonDraft.filter((r) => !r.prerelease && isCompatibleStableTag(r.tag_name, major));
    const stableOlder = nonDraft.filter((r) => {
      if (r.prerelease) return false;
      const m = String(r.tag_name || '').trim().match(/^v?(\d+)\./i);
      return Boolean(m && Number(m[1]) < major);
    });
    ordered = [...stableMajor, ...stableOlder];
  }
  for (const rel of ordered) {
    const hit = matchReleaseAsset(rel, assetNames);
    if (hit) return hit;
  }
  return null;
}

export function selectLatestDevRelease(releases, assetNames) {
  return selectRtkRelease(releases, assetNames, { channel: 'dev' });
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

export async function fetchLatestRtkRelease({
  channel = 'stable',
  edition = 'oss',
  major = RTK_COMPATIBLE_MAJOR,
  platform = process.platform,
  arch = process.arch,
  apiUrl = '',
  latestApiUrl = RTK_LATEST_RELEASE_API,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000
} = {}) {
  const assetNames = resolveRtkAssetNames(platform, arch, { edition });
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

  // For stable channel, `/releases/latest` avoids pagination starvation when many `dev-*` prereleases exist.
  if (channel === 'stable' && !apiUrl && latestApiUrl) {
    try {
      const latestRes = await fetchWithTimeout(latestApiUrl, fetchImpl, headers, timeoutMs);
      const latestRel = await latestRes.json();
      if (latestRel && !latestRel.prerelease && isCompatibleStableTag(latestRel.tag_name, major)) {
        const hit = matchReleaseAsset(latestRel, assetNames);
        if (hit) return { ...hit, channel: 'stable' };
      }
    } catch {}
  }

  const listUrl = apiUrl || RTK_RELEASES_API;
  const res = await fetchWithTimeout(listUrl, fetchImpl, headers, timeoutMs);
  const releases = await res.json();
  const selected = selectRtkRelease(releases, assetNames, { channel, major });
  if (!selected) {
    throw new Error(`No matching RTK ${channel} release asset (${assetNames.join(' / ')}) found`);
  }
  return { ...selected, channel };
}

export async function fetchLatestRtkDevRelease(opts = {}) {
  return fetchLatestRtkRelease({ ...opts, channel: 'dev' });
}

export async function installRtk({
  channel = 'stable',
  edition = 'oss',
  major = RTK_COMPATIBLE_MAJOR,
  existingBin = null,
  targetPath = null,
  platform = process.platform,
  arch = process.arch,
  apiUrl = '',
  latestApiUrl = RTK_LATEST_RELEASE_API,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30000,
  onProgress = null
} = {}) {
  const log = typeof onProgress === 'function' ? onProgress : () => {};
  log('fetching');
  const rel = await fetchLatestRtkRelease({
    channel,
    edition,
    major,
    platform,
    arch,
    apiUrl,
    latestApiUrl,
    fetchImpl,
    timeoutMs: Math.min(timeoutMs, 15000)
  });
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
      channel: rel.channel,
      edition: rel.edition,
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

export async function installLatestRtkDev(opts = {}) {
  return installRtk({ ...opts, channel: 'dev' });
}
