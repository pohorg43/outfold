/**
 * Offline, privacy-preserving diagnostics exporter (`outfold diag` / `outfold doctor --export`).
 * Zero network calls. Never includes raw command outputs, secrets, usernames, or full CLI arguments.
 * Produces either a standard zero-dep `.zip` archive or a single `.json` report, and on Android/Termux
 * can open the native share sheet via `termux-share` for quick manual sending.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { findExecutable } from '../adapters/runtime.mjs';
import { resolveHome } from '../config/paths.mjs';
import { getDebugLogStats, readDebugEvents } from '../storage/debug-log.mjs';
import { describeCommandBucket, readRecentRows, sanitizeBucketLabel } from '../storage/stats-store.mjs';

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimestamp(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime = ((date.getUTCHours() & 0x1f) << 11) | ((date.getUTCMinutes() & 0x3f) << 5) | ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getUTCMonth() + 1) & 0x0f) << 5) | (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

/** Zero-dependency ZIP archive creator (Deflate/Store + UTF-8 filenames). */
export function createZipBuffer(entries, now = new Date()) {
  const { dosTime, dosDate } = dosTimestamp(now);
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name || 'file.txt'), 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
    const useDeflate = deflated.length < rawBuf.length;
    const payload = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

export function isAndroidTermux(env = process.env) {
  if (process.platform === 'android') return true;
  if (env.TERMUX_VERSION || env.TERMUX_APP__PACKAGE_NAME) return true;
  return Boolean(env.ANDROID_ROOT && String(env.PREFIX || '').includes('com.termux'));
}

export function isTermuxExternalAppsAllowed(env = process.env) {
  try {
    const propsFile = path.join(resolveHome(env), '.termux', 'termux.properties');
    if (!fs.existsSync(propsFile)) return false;
    const text = fs.readFileSync(propsFile, 'utf8');
    return /^\s*allow-external-apps\s*=\s*true\s*(?:#.*)?$/im.test(text);
  } catch {
    return false;
  }
}

export function enableTermuxExternalApps({ env = process.env, timeoutMs = 4000 } = {}) {
  const propsFile = path.join(resolveHome(env), '.termux', 'termux.properties');
  try {
    fs.mkdirSync(path.dirname(propsFile), { recursive: true, mode: 0o700 });
    let content = fs.existsSync(propsFile) ? fs.readFileSync(propsFile, 'utf8') : '';
    const lineRe = /^[ \t]*#?[ \t]*allow-external-apps[ \t]*=[ \t]*(?:true|false)[ \t]*(?:#.*)?$/im;
    if (!/^\s*allow-external-apps\s*=\s*true\s*(?:#.*)?$/im.test(content)) {
      if (lineRe.test(content)) {
        content = content.replace(lineRe, 'allow-external-apps = true');
      } else {
        const sep = content && !content.endsWith('\n') ? '\n' : '';
        content = `${content}${sep}allow-external-apps = true\n`;
      }
      fs.writeFileSync(propsFile, content, 'utf8');
    }
    const reloadBin = findExecutable(['termux-reload-settings'], [], env);
    let reloaded = false;
    if (reloadBin) {
      const res = spawnSync(reloadBin, [], { stdio: 'ignore', timeout: timeoutMs, windowsHide: true, env });
      reloaded = !res.error && res.status === 0;
    }
    return {
      ok: true,
      reloaded,
      propsFile,
      message: reloaded
        ? 'Enabled allow-external-apps = true & reloaded Termux.'
        : 'Enabled allow-external-apps = true (run `termux-reload-settings` if needed).'
    };
  } catch (err) {
    return {
      ok: false,
      reloaded: false,
      propsFile,
      message: err?.message || 'Failed to update ~/.termux/termux.properties.'
    };
  }
}

export function resolveAndroidDefaultExportDir(env = process.env) {
  if (!isAndroidTermux(env)) return '';
  const candidate = path.join(resolveHome(env), 'storage', 'external-0');
  try {
    const real = fs.realpathSync(candidate);
    if (fs.statSync(real).isDirectory()) {
      fs.accessSync(real, fs.constants.W_OK);
      return real;
    }
  } catch {}
  return '';
}

export function redactPath(value, homeDir = '') {
  let out = String(value || '');
  if (!out) return out;
  if (homeDir) {
    const cleanHome = homeDir.replace(/[\\/]+$/, '');
    if (cleanHome) {
      const altHome = cleanHome.includes('\\') ? cleanHome.replaceAll('\\', '/') : cleanHome.replaceAll('/', '\\');
      for (const variant of [cleanHome, altHome]) {
        if (variant && variant.length >= 4) out = out.replaceAll(variant, '~');
      }
    }
  }
  out = out
    .replace(/([A-Za-z]:\\Users\\)[^\\\s"']+/g, '$1<USER>')
    .replace(/(\/(?:Users|home)\/)[^/\s"']+/g, '$1<USER>');
  return out;
}

export function anonymizeStatRow(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    ts: Number(row.ts || 0),
    host: String(row.host || 'cli'),
    mode: String(row.mode || 'smart'),
    tool: String(row.tool || 'shell'),
    bucket: describeCommandBucket(row.cmd, row.tool),
    rawChars: Number(row.rawChars || 0),
    outChars: Number(row.outChars || 0),
    savedChars: Math.max(0, Number(row.savedChars || 0)),
    tokenStatus: row.tokenStatus || null,
    tokenizer: row.tokenizer || null,
    rawTokens: row.rawTokens ?? null,
    outTokens: row.outTokens ?? null,
    savedTokens: row.savedTokens ?? null,
    rules: Array.isArray(row.rules) ? row.rules : [],
    ...(row.usedRtk ? { usedRtk: true } : {})
  };
}

function sanitizeConfig(cfg) {
  const hosts = {};
  for (const [id, h] of Object.entries(cfg.hosts || {})) {
    hosts[id] = {
      ...(h.mode ? { mode: h.mode } : {}),
      ...(h.budgets ? { budgets: h.budgets } : {}),
      ...(h.windowsShell ? { windowsShell: h.windowsShell } : {})
    };
  }
  return {
    schemaVersion: cfg.schemaVersion,
    mode: cfg.mode,
    mcpPolicy: cfg.mcpPolicy,
    categories: { disabled: cfg.categories?.disabled || [] },
    rules: {
      disabled: cfg.rules?.disabled || [],
      enabled: cfg.rules?.enabled || []
    },
    budgets: cfg.budgets,
    anomalies: cfg.anomalies,
    rawCache: {
      enabled: Boolean(cfg.rawCache?.enabled),
      skipSecrets: cfg.rawCache?.skipSecrets !== false,
      maxFiles: cfg.rawCache?.maxFiles,
      maxMb: cfg.rawCache?.maxMb,
      singleMaxMb: cfg.rawCache?.singleMaxMb,
      ttlHours: cfg.rawCache?.ttlHours,
      customDir: Boolean(cfg.rawCache?.dir)
    },
    debugLog: {
      enabled: Boolean(cfg.debugLog?.enabled),
      maxKb: cfg.debugLog?.maxKb
    },
    integrations: cfg.integrations,
    patternCounts: {
      error: (cfg.patterns?.error || []).length,
      warn: (cfg.patterns?.warn || []).length,
      surface: (cfg.patterns?.surface || []).length,
      ignore: (cfg.patterns?.ignore || []).length
    },
    toolsPolicyCounts: {
      allow: (cfg.tools?.allow || []).length,
      deny: (cfg.tools?.deny || []).length
    },
    hosts
  };
}

function sanitizeDoctor(doc, homeDir) {
  return {
    ok: Boolean(doc.ok),
    checks: (doc.checks || []).map((c) => ({
      name: c.name,
      ok: Boolean(c.ok),
      detail: redactPath(c.detail, homeDir)
    })),
    hosts: (doc.hosts || []).map((h) => ({
      id: h.id,
      label: h.label,
      detected: Boolean(h.detected),
      installed: Boolean(h.installed),
      version: h.version || '',
      ok: Boolean(h.ok),
      issues: (h.issues || []).map((i) => redactPath(i, homeDir))
    })),
    effectiveLimits: doc.effectiveLimits
  };
}

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function summarizeDiagnostics(rows = [], debugEvents = []) {
  const tokenStatus = {};
  let tokenExpandedRows = 0;
  for (const r of rows) {
    const st = r?.tokenStatus || 'null';
    tokenStatus[st] = (tokenStatus[st] || 0) + 1;
    if (typeof r?.savedTokens === 'number' && r.savedTokens < 0) tokenExpandedRows++;
  }

  const shellPreTool = { total: 0, wrapped: 0, rtkWrapped: 0, passthrough: 0, wrapPct: 0, byReason: {} };
  const postAndExec = { total: 0, compressed: 0, unchanged: 0, byReason: {} };
  const durations = [];

  for (const d of debugEvents) {
    if (!d || typeof d !== 'object') continue;
    const reasonKey = d.detail ? `${d.reason || 'unknown'}:${d.detail}` : (d.reason || 'unknown');
    if (d.phase === 'pre-tool') {
      shellPreTool.total++;
      if (d.action === 'wrapped' || d.action === 'rtk+outfold') {
        shellPreTool.wrapped++;
        if (d.action === 'rtk+outfold' || d.usedRtk) shellPreTool.rtkWrapped++;
      } else {
        shellPreTool.passthrough++;
      }
      shellPreTool.byReason[reasonKey] = (shellPreTool.byReason[reasonKey] || 0) + 1;
    } else {
      postAndExec.total++;
      if (d.action === 'compressed') postAndExec.compressed++;
      else postAndExec.unchanged++;
      postAndExec.byReason[reasonKey] = (postAndExec.byReason[reasonKey] || 0) + 1;
    }
    if (typeof d.durationMs === 'number' && Number.isFinite(d.durationMs)) {
      durations.push(d.durationMs);
    }
  }
  if (shellPreTool.total > 0) {
    shellPreTool.wrapPct = Number(((shellPreTool.wrapped / shellPreTool.total) * 100).toFixed(1));
  }
  durations.sort((a, b) => a - b);
  const pct = (p) => (durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * p))] : 0);

  return {
    tokenStatus,
    tokenExpandedRows,
    shellPreTool,
    postAndExec,
    durationMs: {
      count: durations.length,
      p50: pct(0.5),
      p95: pct(0.95),
      max: durations.length ? durations[durations.length - 1] : 0
    }
  };
}

export function buildDiagnosticsPayload({ statsReport, doctorReport, maxRows = 500, env = process.env, now = new Date() }) {
  const homeDir = resolveHome(env);
  const recentRaw = readRecentRows(maxRows, env);
  const rows = recentRaw.map(anonymizeStatRow).filter(Boolean);
  const debugEvents = readDebugEvents(maxRows, env).map((e) => (
    e && typeof e === 'object' && typeof e.bucket === 'string'
      ? { ...e, bucket: sanitizeBucketLabel(e.bucket) }
      : e
  ));
  const debugStats = getDebugLogStats(env);
  const shellRaw = env.SHELL || env.ComSpec || env.COMSPEC || '';
  const lowSavings = (statsReport.lowSavings || []).map((b) => (
    b && typeof b === 'object' && typeof b.bucket === 'string'
      ? { ...b, bucket: sanitizeBucketLabel(b.bucket) }
      : b
  ));

  const report = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    outfoldVersion: statsReport.version,
    privacy: 'anonymized-offline-export (no raw command outputs, no secrets, no usernames/project paths)',
    system: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      nodeVersion: process.version,
      isAndroidTermux: isAndroidTermux(env),
      shell: shellRaw ? path.basename(shellRaw) : 'unknown'
    },
    doctor: sanitizeDoctor(doctorReport, homeDir),
    config: sanitizeConfig(statsReport.config),
    totals: statsReport.totals,
    lowSavings,
    debugSummary: summarizeDiagnostics(rows, debugEvents),
    recentSummary: rows.slice(-20).reverse(),
    cache: {
      enabled: Boolean(statsReport.config?.rawCache?.enabled),
      files: statsReport.cache?.files || 0,
      maxFiles: statsReport.config?.rawCache?.maxFiles || 0,
      bytes: statsReport.cache?.bytes || 0
    },
    debugLog: {
      enabled: Boolean(statsReport.config?.debugLog?.enabled),
      maxKb: statsReport.config?.debugLog?.maxKb || 512,
      entries: debugStats.entries,
      bytes: debugStats.bytes
    },
    rtk: {
      installed: Boolean(statsReport.rtk?.bin),
      version: statsReport.rtk?.version || '',
      summary: statsReport.rtk?.summary || null
    }
  };

  return { report, rows, debugEvents };
}

function resolveAndroidShareCommand(filePath, env = process.env) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.zip' ? 'application/zip' : ext === '.json' ? 'application/json' : 'application/octet-stream';
  const openBin = findExecutable(['termux-open'], [], env);
  if (openBin) {
    if (!isTermuxExternalAppsAllowed(env)) {
      return {
        blocked: true,
        reason: 'external-apps-disabled',
        method: 'termux-open',
        message: 'Requires allow-external-apps = true in ~/.termux/termux.properties.'
      };
    }
    return {
      bin: openBin,
      method: 'termux-open',
      args: ['--send', '--chooser', '--content-type', mime, filePath]
    };
  }
  const shareBin = findExecutable(['termux-share'], [], env);
  if (shareBin) {
    return {
      bin: shareBin,
      method: 'termux-share',
      args: ['-a', 'send', '-c', mime, '-t', path.basename(filePath), filePath]
    };
  }
  return null;
}

function formatShareError(method, errCode, status) {
  if (errCode === 'ETIMEDOUT') {
    return method === 'termux-share'
      ? 'termux-share timed out (ensure Termux:API app is installed, or share the file manually).'
      : `${method} timed out (share the file manually).`;
  }
  if (errCode) return `${method} failed (${errCode}).`;
  return `${method} exited with code ${status ?? 'unknown'}.`;
}

export function shareFileOnAndroid(filePath, { env = process.env, timeoutMs = 4000 } = {}) {
  if (!isAndroidTermux(env)) {
    return { attempted: false, shared: false, method: 'none', message: 'Native share menu is only available on Android/Termux.' };
  }
  const spec = resolveAndroidShareCommand(filePath, env);
  if (!spec) {
    return { attempted: false, shared: false, method: 'termux-open', message: '`termux-open` / `termux-share` not found (share the file manually).' };
  }
  if (spec.blocked) {
    return { attempted: false, shared: false, reason: spec.reason || 'blocked', method: spec.method, message: spec.message };
  }
  try {
    const res = spawnSync(spec.bin, spec.args, {
      stdio: 'ignore',
      timeout: timeoutMs,
      windowsHide: true,
      env
    });
    if (!res.error && res.status === 0) {
      return { attempted: true, shared: true, method: spec.method, message: `Opened Android share menu (${spec.method}).` };
    }
    return { attempted: true, shared: false, method: spec.method, message: formatShareError(spec.method, res.error?.code, res.status) };
  } catch (err) {
    return { attempted: true, shared: false, method: spec.method, message: err?.message || `${spec.method} failed.` };
  }
}

export function shareFileOnAndroidAsync(filePath, { env = process.env, timeoutMs = 4000 } = {}) {
  if (!isAndroidTermux(env)) {
    return Promise.resolve({ attempted: false, shared: false, method: 'none', message: 'Native share menu is only available on Android/Termux.' });
  }
  const spec = resolveAndroidShareCommand(filePath, env);
  if (!spec) {
    return Promise.resolve({ attempted: false, shared: false, method: 'termux-open', message: '`termux-open` / `termux-share` not found (share the file manually).' });
  }
  if (spec.blocked) {
    return Promise.resolve({ attempted: false, shared: false, reason: spec.reason || 'blocked', method: spec.method, message: spec.message });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(spec.bin, spec.args, { stdio: 'ignore', windowsHide: true, env });
    } catch (err) {
      finish({ attempted: true, shared: false, method: spec.method, message: err?.message || `${spec.method} failed.` });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish({ attempted: true, shared: false, method: spec.method, message: formatShareError(spec.method, 'ETIMEDOUT', null) });
    }, timeoutMs);
    child.once('error', (err) => {
      finish({ attempted: true, shared: false, method: spec.method, message: formatShareError(spec.method, err?.code, null) });
    });
    child.once('close', (code) => {
      if (code === 0) {
        finish({ attempted: true, shared: true, method: spec.method, message: `Opened Android share menu (${spec.method}).` });
      } else {
        finish({ attempted: true, shared: false, method: spec.method, message: formatShareError(spec.method, '', code) });
      }
    });
  });
}

export function exportDiagnosticsBundle({
  statsReport,
  doctorReport,
  outFile = '',
  format = '',
  maxRows = 500,
  share = 'auto',
  env = process.env,
  cwd = process.cwd(),
  now = new Date()
}) {
  const { report, rows, debugEvents } = buildDiagnosticsPayload({ statsReport, doctorReport, maxRows, env, now });
  const chosenFormat = format || (outFile && path.extname(outFile).toLowerCase() === '.json' ? 'json' : 'zip');
  const ext = chosenFormat === 'json' ? '.json' : '.zip';
  const defaultDir = (!outFile && resolveAndroidDefaultExportDir(env)) || cwd;
  const target = outFile
    ? path.resolve(cwd, outFile)
    : path.resolve(defaultDir, `outfold-diag-${timestampSlug(now)}${ext}`);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  let bytes = 0;

  if (chosenFormat === 'json') {
    const payload = JSON.stringify({ ...report, statsRows: rows, debugEvents }, null, 2) + '\n';
    fs.writeFileSync(target, payload, { encoding: 'utf8', mode: 0o600 });
    bytes = Buffer.byteLength(payload, 'utf8');
  } else {
    const jsonl = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
    const entries = [
      { name: 'report.json', data: JSON.stringify(report, null, 2) + '\n' },
      { name: 'stats-anonymized.jsonl', data: jsonl }
    ];
    if (debugEvents.length) {
      entries.push({
        name: 'debug-anonymized.jsonl',
        data: debugEvents.map((e) => JSON.stringify(e)).join('\n') + '\n'
      });
    }
    const zipBuf = createZipBuffer(entries, now);
    fs.writeFileSync(target, zipBuf, { mode: 0o600 });
    bytes = zipBuf.length;
  }

  let shareResult = { attempted: false, shared: false, method: 'none', message: '' };
  const shouldAutoShare = share === true || (share === 'auto' && isAndroidTermux(env) && process.stdout.isTTY && !env.CI);
  if (shouldAutoShare) {
    shareResult = shareFileOnAndroid(target, { env });
  }

  return {
    outFile: target,
    format: chosenFormat,
    bytes,
    rows: rows.length,
    debugEvents: debugEvents.length,
    report,
    share: shareResult
  };
}
