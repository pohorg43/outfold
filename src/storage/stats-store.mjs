/**
 * Local-only statistics. The bounded journal and lifetime checkpoint contain
 * metadata only, never raw or cleaned output text.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRuntimePaths } from '../config/paths.mjs';
import { countTokensMetrics, MAX_SYNC_TOKENIZER_CHARS, MAX_TOKENIZER_CHARS } from '../metrics/tokenizer.mjs';
import { splitTopLevelSegments, stripLeadingEnv } from '../policy/shell-policy.mjs';
import { sameHandoff, scratchDir } from './scratch.mjs';
import { enqueueStat, flushStats, loadCheckpoint, publishTokens } from './stats-journal.mjs';

const WORKER_SCRIPT = fileURLToPath(new URL('../metrics/worker.mjs', import.meta.url));

function emptyTotals() {
  return {
    schemaVersion: 1,
    cmds: 0,
    compressedCmds: 0,
    rtkCmds: 0,
    rawChars: 0,
    outChars: 0,
    savedChars: 0,
    tokenizedRows: 0,
    rawTokens: 0,
    outTokens: 0,
    savedTokens: 0,
    rules: {},
    byHost: {},
    byTool: {},
    firstTs: null,
    lastTs: null
  };
}

function totalsFrom(saved) {
  const totals = { ...emptyTotals(), ...saved };
  delete totals._commit; // internal recovery marker, not part of the public report
  totals.rules ||= {};
  totals.byHost ||= {};
  totals.byTool ||= {};
  return totals;
}

function recover(env) {
  const paths = resolveRuntimePaths(env);
  flushStats(paths, addRow);
  return paths;
}

export function readTotals(env = process.env) {
  const paths = recover(env);
  try { return totalsFrom(loadCheckpoint(paths).totals); } catch {
    try {
      const saved = JSON.parse(fs.readFileSync(paths.totalsFile, 'utf8'));
      if (Number.isSafeInteger(saved?.cmds)) return totalsFrom(saved);
    } catch {}
    return emptyTotals();
  }
}

function addRow(saved, row) {
  const totals = totalsFrom(saved);
  const raw = Number(row.rawChars || 0);
  const out = Number(row.outChars || 0);
  const sav = Math.max(0, Number(row.savedChars || 0));
  const ts = Number(row.ts || 0);

  totals.cmds++;
  if (sav > 0) totals.compressedCmds++;
  if (row.usedRtk) totals.rtkCmds = (totals.rtkCmds || 0) + 1;
  totals.rawChars += raw;
  totals.outChars += out;
  totals.savedChars += sav;

  if (row.tokenStatus === 'exact' && row.tokenizer === 'cl100k_base') {
    totals.tokenizedRows++;
    totals.rawTokens += Number(row.rawTokens || 0);
    totals.outTokens += Number(row.outTokens || 0);
    totals.savedTokens += Number(row.savedTokens || 0);
  }
  if (ts > 0) {
    totals.firstTs = totals.firstTs === null ? ts : Math.min(totals.firstTs, ts);
    totals.lastTs = totals.lastTs === null ? ts : Math.max(totals.lastTs, ts);
  }
  for (const r of row.rules || []) totals.rules[r] = (totals.rules[r] || 0) + 1;

  const host = String(row.host || 'cli');
  const hb = totals.byHost[host] || { cmds: 0, compressed: 0, rtkCmds: 0, raw: 0, out: 0, saved: 0, rawTokens: 0, outTokens: 0, savedTokens: 0, tokenized: 0 };
  hb.cmds++;
  if (sav > 0) hb.compressed++;
  if (row.usedRtk) hb.rtkCmds = (hb.rtkCmds || 0) + 1;
  hb.raw += raw;
  hb.out += out;
  hb.saved += sav;
  if (row.tokenStatus === 'exact') {
    hb.tokenized++;
    hb.rawTokens += Number(row.rawTokens || 0);
    hb.outTokens += Number(row.outTokens || 0);
    hb.savedTokens += Number(row.savedTokens || 0);
  }
  totals.byHost[host] = hb;

  const tool = String(row.tool || 'shell');
  const tb = totals.byTool[tool] || { cmds: 0, compressed: 0, raw: 0, out: 0, saved: 0 };
  tb.cmds++;
  if (sav > 0) tb.compressed++;
  tb.raw += raw;
  tb.out += out;
  tb.saved += sav;
  totals.byTool[tool] = tb;
  return totals;
}

export function readRecentRows(limit = 50, env = process.env) {
  const { statsFile } = recover(env);
  if (!fs.existsSync(statsFile)) return [];
  try {
    const lines = fs.readFileSync(statsFile, 'utf8').split('\n').filter(Boolean);
    const rows = [];
    for (const ln of lines.slice(-Math.max(limit * 2, 200))) {
      try {
        rows.push(JSON.parse(ln));
      } catch {}
    }
    return rows.slice(-limit);
  } catch {
    return [];
  }
}

const SETUP_SEG_RE = /^(?:set\b|cd\b|mkdir\b|chmod\b|chown\b|rm\b|cp\b|mv\b|touch\b|export\b|unset\b|true\b|echo\b|printf\b|[A-Za-z_][A-Za-z0-9_]*=)/i;
const SUBCMD_BINS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'git', 'gh', 'cargo', 'docker', 'kubectl', 'adb', 'go', 'dotnet', 'pip', 'pip3', 'uv']);

export function describeCommandBucket(rawCmd, tool = 'shell') {
  const t = String(tool || 'shell').toLowerCase();
  if (t && !['shell', 'bash', 'run_command', 'powershell', 'pwsh', 'stdin'].includes(t)) {
    return t;
  }
  const s = String(rawCmd || '').trim();
  if (!s) return t || '(unknown)';

  const segs = splitTopLevelSegments(s);
  const verbs = [];
  for (const seg of segs) {
    let clean = stripLeadingEnv(seg).replace(/^rtk(?:\.exe)?\s+(?:bypass\s+)?/i, '').trim();
    if (!clean || clean.startsWith('#') || SETUP_SEG_RE.test(clean)) continue;
    const parts = clean.split(/\s+/);
    let base = path.basename(parts[0]).replace(/^['"(]+|['")]+$/g, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    if (!base || /^[0-9a-f]{8}-[0-9a-f-]{8,}$/i.test(base)) continue;
    if (base === 'su') {
      const cIdx = parts.indexOf('-c');
      if (cIdx >= 0 && parts[cIdx + 1]) {
        const inner = parts[cIdx + 1].replace(/^['"]+|['"]+$/g, '');
        const innerVerb = path.basename(inner.split(/\s+/)[0] || '').replace(/^['"(]+|['")]+$/g, '').toLowerCase();
        if (innerVerb && !innerVerb.startsWith('-')) base = `su ${innerVerb}`;
      }
    } else if (SUBCMD_BINS.has(base)) {
      let j = 1;
      while (j < parts.length) {
        const tok = parts[j];
        if (tok === '-C' || tok === '--git-dir' || tok === '--work-tree' || tok === '-R' || tok === '--repo') {
          j += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          j++;
          continue;
        }
        base = `${base} ${tok.toLowerCase()}`;
        break;
      }
    }
    if (!verbs.includes(base)) verbs.push(base);
    if (verbs.length >= 2) break;
  }
  if (verbs.length) return verbs.join(' + ');

  const first = stripLeadingEnv(segs[0] || s).split(/\s+/)[0] || '';
  const fallback = path.basename(first).replace(/^['"(]+|['")]+$/g, '').toLowerCase();
  return fallback && !/^[0-9a-f]{8}-/i.test(fallback) ? fallback : '(script)';
}

export function readLowSavingsCandidates(limit = 6, env = process.env) {
  const { statsFile } = recover(env);
  if (!fs.existsSync(statsFile)) return [];
  const buckets = new Map();
  try {
    for (const ln of fs.readFileSync(statsFile, 'utf8').split('\n').filter(Boolean)) {
      let row;
      try { row = JSON.parse(ln); } catch { continue; }
      const raw = Number(row.rawChars || 0);
      const out = Number(row.outChars || 0);
      if (raw < 400) continue;
      const key = describeCommandBucket(row.cmd, row.tool);
      const b = buckets.get(key) || { bucket: key, runs: 0, rtkRuns: 0, raw: 0, out: 0 };
      b.runs++;
      if (row.usedRtk) b.rtkRuns++;
      b.raw += raw;
      b.out += out;
      buckets.set(key, b);
    }
  } catch {}
  return [...buckets.values()]
    .filter((b) => b.raw >= 1200 && (b.raw - b.out) / b.raw < 0.25)
    .sort((a, b) => b.out - a.out)
    .slice(0, limit);
}

function storeStat(
  { host = 'cli', mode = 'smart', tool = 'shell', rawChars = 0, outChars = 0, savedChars = 0, rules = [], cmd = '', usedRtk = false },
  env, tokenMetrics, startWorker
) {
  if (!rawChars || rawChars <= 0) return false;
  try {
    const paths = resolveRuntimePaths(env);
    const row = {
      ts: Date.now(),
      host: String(host || 'cli'),
      mode: String(mode || 'smart'),
      tool: String(tool || 'shell'),
      rawChars,
      outChars,
      savedChars: Math.max(0, savedChars || 0),
      ...tokenMetrics,
      rules: Array.isArray(rules) ? rules : [],
      ...(usedRtk ? { usedRtk: true } : {}),
      cmd: String(cmd || '').replace(/\s+/g, ' ').slice(0, 90)
    };
    const detached = enqueueStat(paths, row, startWorker);
    flushStats(paths, addRow);
    return detached;
  } catch {
    return false;
  }
}

function skipped() {
  return { tokenizer: null, tokenStatus: 'skipped', rawTokens: null, outTokens: null, savedTokens: null };
}

export function recordStat(stat, env = process.env) {
  const maxChars = Number.isFinite(stat?.maxTokenizerChars) ? stat.maxTokenizerChars : MAX_SYNC_TOKENIZER_CHARS;
  const metrics = stat.skipTokenizer ? skipped() : countTokensMetrics(stat.rawText, stat.cleanedText, { maxChars });
  storeStat(stat, env, metrics);
  return metrics;
}

// Internal worker entry point (not re-exported from the storage API).
export function recordStatTokens(id, metrics, env = process.env) {
  const paths = resolveRuntimePaths(env);
  publishTokens(paths, id, metrics);
  flushStats(paths, addRow);
}

function startTokenizer(id, stat, env) {
  let input, output;
  try {
    const tmpFile = path.join(scratchDir(env), `outfold-stat-${process.pid}-${crypto.randomUUID()}.json`);
    output = fs.openSync(tmpFile, 'wx', 0o600);
    const original = fs.fstatSync(output);
    try {
      input = fs.openSync(tmpFile, 'r');
      if (!sameHandoff(fs.fstatSync(input), original)) return 0;
    } finally {
      // Unlink while still empty. The child inherits an independent read offset;
      // even an abrupt exit before worker startup can't leave a named payload.
      if (!sameHandoff(fs.lstatSync(tmpFile), original)) throw new Error('Tokenizer file changed');
      fs.unlinkSync(tmpFile);
    }
    fs.writeFileSync(output, JSON.stringify({ id, rawText: stat.rawText, cleanedText: stat.cleanedText }));
    const child = spawn(process.execPath, [WORKER_SCRIPT, '--stdin'], {
      detached: true,
      stdio: [input, 'ignore', 'ignore'],
      windowsHide: true,
      env
    });
    // Failed spawns have no PID, so the queued command is immediately eligible.
    child.once('error', () => {});
    child.unref();
    return child.pid;
  } catch {
    return 0;
  } finally {
    for (const fd of [output, input]) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    }
  }
}

/** Exact cl100k_base tokenization runs outside the per-command CLI hook. */
export function recordStatDetached(stat, env = process.env) {
  if (!stat?.rawChars || stat.rawChars <= 0) return false;
  const shouldTokenize = !stat.skipTokenizer &&
    typeof stat.rawText === 'string' &&
    typeof stat.cleanedText === 'string' &&
    stat.rawText !== stat.cleanedText &&
    Math.max(stat.rawText.length, stat.cleanedText.length) <= MAX_TOKENIZER_CHARS;

  if (env.OUTFOLD_SYNC_TOKENIZER === '1' || !shouldTokenize) {
    recordStat(
      env.OUTFOLD_SYNC_TOKENIZER === '1' ? { ...stat, maxTokenizerChars: MAX_TOKENIZER_CHARS } : stat,
      env
    );
    return false;
  }
  return storeStat(stat, env, skipped(), id => startTokenizer(id, stat, env));
}
