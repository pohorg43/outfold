/**
 * Local-only append-only statistics store (`stats.jsonl` + `totals.json`).
 * Never persists raw or cleaned output text. Zero network calls.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRuntimePaths } from '../config/paths.mjs';
import { countTokensMetrics, MAX_TOKENIZER_CHARS } from '../metrics/tokenizer.mjs';
import { splitTopLevelSegments, stripLeadingEnv } from '../policy/shell-policy.mjs';

const STATS_MAX_BYTES = 512 * 1024;
const WORKER_SCRIPT = fileURLToPath(new URL('../metrics/worker.mjs', import.meta.url));

function emptyTotals() {
  return {
    schemaVersion: 1,
    cmds: 0,
    compressedCmds: 0,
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

export function readTotals(env = process.env) {
  const { statsFile, totalsFile } = resolveRuntimePaths(env);
  try {
    if (fs.existsSync(totalsFile)) {
      const parsed = JSON.parse(fs.readFileSync(totalsFile, 'utf8'));
      if (parsed && typeof parsed.cmds === 'number') {
        return { ...emptyTotals(), ...parsed, rules: parsed.rules || {}, byHost: parsed.byHost || {}, byTool: parsed.byTool || {} };
      }
    }
  } catch {}
  const totals = emptyTotals();
  if (!fs.existsSync(statsFile)) return totals;
  try {
    for (const line of fs.readFileSync(statsFile, 'utf8').split('\n').filter(Boolean)) {
      try {
        applyRowToTotals(totals, JSON.parse(line));
      } catch {}
    }
  } catch {}
  return totals;
}

function applyRowToTotals(totals, row) {
  const raw = Number(row.rawChars || 0);
  const out = Number(row.outChars || 0);
  const sav = Math.max(0, Number(row.savedChars || 0));
  const ts = Number(row.ts || 0);

  totals.cmds++;
  if (sav > 0) totals.compressedCmds++;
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
  const hb = totals.byHost[host] || { cmds: 0, compressed: 0, raw: 0, out: 0, saved: 0, rawTokens: 0, outTokens: 0, savedTokens: 0, tokenized: 0 };
  hb.cmds++;
  if (sav > 0) hb.compressed++;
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
}

export function readRecentRows(limit = 50, env = process.env) {
  const { statsFile } = resolveRuntimePaths(env);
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
  const { statsFile } = resolveRuntimePaths(env);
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
      const b = buckets.get(key) || { bucket: key, runs: 0, raw: 0, out: 0 };
      b.runs++;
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

export function recordStat(
  { host = 'cli', mode = 'smart', tool = 'shell', rawChars = 0, outChars = 0, savedChars = 0, rules = [], cmd = '', rawText, cleanedText, skipTokenizer = false },
  env = process.env
) {
  const tokenMetrics = skipTokenizer
    ? { tokenizer: null, tokenStatus: 'skipped', rawTokens: null, outTokens: null, savedTokens: null }
    : countTokensMetrics(rawText, cleanedText);
  if (!rawChars || rawChars <= 0) return tokenMetrics;

  try {
    const { statsFile, totalsFile } = resolveRuntimePaths(env);
    fs.mkdirSync(path.dirname(statsFile), { recursive: true });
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
      cmd: String(cmd || '').replace(/\s+/g, ' ').slice(0, 90)
    };
    const totals = readTotals(env);
    fs.appendFileSync(statsFile, JSON.stringify(row) + '\n');
    applyRowToTotals(totals, row);
    fs.writeFileSync(totalsFile, JSON.stringify(totals));

    try {
      const st = fs.statSync(statsFile);
      if (st.size > STATS_MAX_BYTES) {
        const lines = fs.readFileSync(statsFile, 'utf8').split('\n').filter(Boolean);
        fs.writeFileSync(statsFile, lines.slice(-Math.floor(lines.length / 2)).join('\n') + '\n');
      }
    } catch {}
  } catch {}
  return tokenMetrics;
}

/**
 * Non-blocking detached stat + exact cl100k_base recorder for per-command CLI hooks
 * (`agy`, `claude`, `outfold run`/`filter`) — keeps hot-path latency at 0 ms.
 */
export function recordStatDetached(stat, env = process.env) {
  if (!stat?.rawChars || stat.rawChars <= 0) return false;
  const shouldTokenize =
    typeof stat.rawText === 'string' &&
    typeof stat.cleanedText === 'string' &&
    stat.rawText !== stat.cleanedText &&
    Math.max(stat.rawText.length, stat.cleanedText.length) <= MAX_TOKENIZER_CHARS;

  if (env.OUTFOLD_SYNC_TOKENIZER === '1' || !shouldTokenize) {
    recordStat(stat, env);
    return false;
  }

  const tmpFile = path.join(os.tmpdir(), `outfold-stat-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(stat), { mode: 0o600 });
    const child = spawn(process.execPath, [WORKER_SCRIPT, tmpFile], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env
    });
    child.unref();
    return true;
  } catch {
    try { fs.unlinkSync(tmpFile); } catch {}
    recordStat({ ...stat, skipTokenizer: true }, env);
    return false;
  }
}
