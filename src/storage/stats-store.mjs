/**
 * Local-only statistics backed by Node >= 24 `node:sqlite` (`state/outfold.db`).
 * Stores metadata and exact token metrics only — never raw or cleaned output text.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countTokensMetrics, MAX_SYNC_TOKENIZER_CHARS, MAX_TOKENIZER_CHARS } from '../metrics/tokenizer.mjs';
import { splitTopLevelSegments, stripLeadingEnv } from '../policy/shell-policy.mjs';
import { runTx, withStateDb } from './db.mjs';
import { sameHandoff, scratchDir } from './scratch.mjs';

const WORKER_SCRIPT = fileURLToPath(new URL('../metrics/worker.mjs', import.meta.url));
const MAX_STORED_ROWS = 2000;
const PRUNE_TRIGGER_ROWS = 2200;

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

function hydrateRow(r) {
  let rules = [];
  try { rules = JSON.parse(r.rules_json || '[]'); } catch {}
  return {
    ts: Number(r.ts || 0),
    host: String(r.host || 'cli'),
    mode: String(r.mode || 'smart'),
    tool: String(r.tool || 'shell'),
    rawChars: Number(r.raw_chars || 0),
    outChars: Number(r.out_chars || 0),
    savedChars: Math.max(0, Number(r.saved_chars || 0)),
    tokenizer: r.tokenizer ?? null,
    tokenStatus: r.token_status ?? null,
    rawTokens: r.raw_tokens ?? null,
    outTokens: r.out_tokens ?? null,
    savedTokens: r.saved_tokens ?? null,
    rules: Array.isArray(rules) ? rules : [],
    ...(r.used_rtk ? { usedRtk: true } : {}),
    cmd: String(r.cmd || '')
  };
}

export function readTotals(env = process.env) {
  try {
    return withStateDb(env, (db) => {
      const totals = emptyTotals();
      const rows = db.prepare('SELECT * FROM stats_totals').all();
      for (const r of rows) {
        if (r.scope === 'global') {
          totals.cmds = Number(r.cmds || 0);
          totals.compressedCmds = Number(r.compressed_cmds || 0);
          totals.rtkCmds = Number(r.rtk_cmds || 0);
          totals.rawChars = Number(r.raw_chars || 0);
          totals.outChars = Number(r.out_chars || 0);
          totals.savedChars = Number(r.saved_chars || 0);
          totals.tokenizedRows = Number(r.tokenized_rows || 0);
          totals.rawTokens = Number(r.raw_tokens || 0);
          totals.outTokens = Number(r.out_tokens || 0);
          totals.savedTokens = Number(r.saved_tokens || 0);
          totals.firstTs = r.first_ts === null || r.first_ts === undefined ? null : Number(r.first_ts);
          totals.lastTs = r.last_ts === null || r.last_ts === undefined ? null : Number(r.last_ts);
        } else if (r.scope.startsWith('host:')) {
          totals.byHost[r.scope.slice(5)] = {
            cmds: Number(r.cmds || 0),
            compressed: Number(r.compressed_cmds || 0),
            rtkCmds: Number(r.rtk_cmds || 0),
            raw: Number(r.raw_chars || 0),
            out: Number(r.out_chars || 0),
            saved: Number(r.saved_chars || 0),
            tokenized: Number(r.tokenized_rows || 0),
            rawTokens: Number(r.raw_tokens || 0),
            outTokens: Number(r.out_tokens || 0),
            savedTokens: Number(r.saved_tokens || 0)
          };
        } else if (r.scope.startsWith('tool:')) {
          totals.byTool[r.scope.slice(5)] = {
            cmds: Number(r.cmds || 0),
            compressed: Number(r.compressed_cmds || 0),
            raw: Number(r.raw_chars || 0),
            out: Number(r.out_chars || 0),
            saved: Number(r.saved_chars || 0)
          };
        }
      }
      for (const rr of db.prepare('SELECT rule, count FROM stats_rules').all()) {
        if (rr.rule && Number(rr.count) > 0) totals.rules[rr.rule] = Number(rr.count);
      }
      return totals;
    }, { create: false, fallback: emptyTotals() });
  } catch {
    return emptyTotals();
  }
}

export function readRecentRows(limit = 50, env = process.env) {
  try {
    const cap = Math.max(1, Math.min(MAX_STORED_ROWS, Number(limit) || 50));
    return withStateDb(env, (db) => {
      const rows = db.prepare('SELECT * FROM stats_rows ORDER BY ts DESC, rowid DESC LIMIT ?').all(cap);
      return rows.reverse().map(hydrateRow);
    }, { create: false, fallback: [] });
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
  try {
    return withStateDb(env, (db) => {
      const rows = db.prepare('SELECT cmd, tool, raw_chars, out_chars, out_tokens, used_rtk FROM stats_rows WHERE raw_chars >= 400').all();
      const buckets = new Map();
      for (const r of rows) {
        const raw = Number(r.raw_chars || 0);
        const out = Number(r.out_chars || 0);
        const outTok = Number.isFinite(r.out_tokens) && r.out_tokens > 0 ? Number(r.out_tokens) : Math.round(out / 3.5);
        const key = describeCommandBucket(r.cmd, r.tool);
        const b = buckets.get(key) || { bucket: key, runs: 0, rtkRuns: 0, raw: 0, out: 0, impactTokens: 0 };
        b.runs++;
        if (r.used_rtk) b.rtkRuns++;
        b.raw += raw;
        b.out += out;
        b.impactTokens += outTok;
        buckets.set(key, b);
      }
      return [...buckets.values()]
        .filter((b) => b.raw >= 1200 && (b.raw - b.out) / b.raw < 0.25)
        .sort((a, b) => (b.impactTokens - a.impactTokens) || (b.out - a.out))
        .slice(0, limit);
    }, { create: false, fallback: [] });
  } catch {
    return [];
  }
}

function upsertTotalsSql(db) {
  return db.prepare(`
    INSERT INTO stats_totals (
      scope, cmds, compressed_cmds, rtk_cmds, raw_chars, out_chars, saved_chars,
      tokenized_rows, raw_tokens, out_tokens, saved_tokens, first_ts, last_ts
    ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET
      cmds = cmds + 1,
      compressed_cmds = compressed_cmds + excluded.compressed_cmds,
      rtk_cmds = rtk_cmds + excluded.rtk_cmds,
      raw_chars = raw_chars + excluded.raw_chars,
      out_chars = out_chars + excluded.out_chars,
      saved_chars = saved_chars + excluded.saved_chars,
      tokenized_rows = tokenized_rows + excluded.tokenized_rows,
      raw_tokens = raw_tokens + excluded.raw_tokens,
      out_tokens = out_tokens + excluded.out_tokens,
      saved_tokens = saved_tokens + excluded.saved_tokens,
      first_ts = CASE WHEN first_ts IS NULL OR (excluded.first_ts IS NOT NULL AND excluded.first_ts < first_ts) THEN excluded.first_ts ELSE first_ts END,
      last_ts = CASE WHEN last_ts IS NULL OR (excluded.last_ts IS NOT NULL AND excluded.last_ts > last_ts) THEN excluded.last_ts ELSE last_ts END
  `);
}

function storeStat(
  { host = 'cli', mode = 'smart', tool = 'shell', rawChars = 0, outChars = 0, savedChars = 0, rules = [], cmd = '', usedRtk = false },
  env, tokenMetrics, startWorker
) {
  if (!rawChars || rawChars <= 0) return false;
  try {
    const ts = Date.now();
    const id = `${ts}-${crypto.randomUUID()}`;
    const hostStr = String(host || 'cli');
    const modeStr = String(mode || 'smart');
    const toolStr = String(tool || 'shell');
    const raw = Number(rawChars || 0);
    const out = Number(outChars || 0);
    const sav = Math.max(0, Number(savedChars || 0));
    const compressed = sav > 0 ? 1 : 0;
    const rtkFlag = usedRtk ? 1 : 0;
    const ruleList = Array.isArray(rules) ? rules.filter((r) => typeof r === 'string') : [];
    const cmdStr = String(cmd || '').replace(/\s+/g, ' ').slice(0, 90);
    const exact = tokenMetrics?.tokenStatus === 'exact' && tokenMetrics?.tokenizer === 'cl100k_base';
    const tokRow = exact ? 1 : 0;
    const rawTok = exact ? Number(tokenMetrics.rawTokens || 0) : 0;
    const outTok = exact ? Number(tokenMetrics.outTokens || 0) : 0;
    const savTok = exact ? Number(tokenMetrics.savedTokens || 0) : 0;

    withStateDb(env, (db) => {
      runTx(db, () => {
        db.prepare(`
          INSERT INTO stats_rows (
            id, ts, host, mode, tool, raw_chars, out_chars, saved_chars,
            token_status, tokenizer, raw_tokens, out_tokens, saved_tokens, rules_json, used_rtk, cmd
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, ts, hostStr, modeStr, toolStr, raw, out, sav,
          tokenMetrics?.tokenStatus ?? null,
          tokenMetrics?.tokenizer ?? null,
          tokenMetrics?.rawTokens ?? null,
          tokenMetrics?.outTokens ?? null,
          tokenMetrics?.savedTokens ?? null,
          JSON.stringify(ruleList),
          rtkFlag,
          cmdStr
        );

        const upsertTotal = upsertTotalsSql(db);
        upsertTotal.run('global', compressed, rtkFlag, raw, out, sav, tokRow, rawTok, outTok, savTok, ts, ts);
        upsertTotal.run(`host:${hostStr}`, compressed, rtkFlag, raw, out, sav, tokRow, rawTok, outTok, savTok, null, null);
        upsertTotal.run(`tool:${toolStr}`, compressed, 0, raw, out, sav, 0, 0, 0, 0, null, null);

        if (ruleList.length) {
          const upsertRule = db.prepare(`
            INSERT INTO stats_rules (rule, count) VALUES (?, 1)
            ON CONFLICT(rule) DO UPDATE SET count = count + 1
          `);
          for (const r of ruleList) upsertRule.run(r);
        }

        const totalRows = db.prepare('SELECT COUNT(*) AS n FROM stats_rows').get()?.n || 0;
        if (totalRows > PRUNE_TRIGGER_ROWS) {
          db.prepare(`
            DELETE FROM stats_rows WHERE rowid IN (
              SELECT rowid FROM stats_rows ORDER BY ts ASC, rowid ASC LIMIT ?
            )
          `).run(totalRows - MAX_STORED_ROWS);
        }
      });
    });

    if (!startWorker) return false;
    return Boolean(startWorker(id));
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
  if (!/^\d+-[\da-f-]{36}$/.test(String(id || '')) || !metrics?.tokenStatus) return false;
  try {
    return withStateDb(env, (db) => runTx(db, () => {
      const existing = db.prepare('SELECT host, token_status FROM stats_rows WHERE id = ?').get(id);
      if (!existing || existing.token_status === 'exact') return false;

      db.prepare(`
        UPDATE stats_rows
        SET token_status = ?, tokenizer = ?, raw_tokens = ?, out_tokens = ?, saved_tokens = ?
        WHERE id = ?
      `).run(
        metrics.tokenStatus ?? null,
        metrics.tokenizer ?? null,
        metrics.rawTokens ?? null,
        metrics.outTokens ?? null,
        metrics.savedTokens ?? null,
        id
      );

      if (metrics.tokenStatus === 'exact' && metrics.tokenizer === 'cl100k_base') {
        const rawTok = Number(metrics.rawTokens || 0);
        const outTok = Number(metrics.outTokens || 0);
        const savTok = Number(metrics.savedTokens || 0);
        const addTok = db.prepare(`
          UPDATE stats_totals
          SET tokenized_rows = tokenized_rows + 1,
              raw_tokens = raw_tokens + ?,
              out_tokens = out_tokens + ?,
              saved_tokens = saved_tokens + ?
          WHERE scope = ?
        `);
        addTok.run(rawTok, outTok, savTok, 'global');
        addTok.run(rawTok, outTok, savTok, `host:${existing.host}`);
      }
      return true;
    }));
  } catch {
    return false;
  }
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
  return storeStat(stat, env, skipped(), (id) => startTokenizer(id, stat, env));
}
