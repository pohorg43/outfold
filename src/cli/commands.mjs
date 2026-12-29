/**
 * Scriptable CLI commands (`init`, `stats`, `doctor`, `rtk`, `uninstall`) and
 * unified TUI dashboard controller for `outfold`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAllHosts } from '../adapters/index.mjs';
import { readJsonSafe, removeSharedRuntime, syncSharedRuntime } from '../adapters/runtime.mjs';
import { checkRuntimeDelivery } from '../adapters/runtime-manifest.mjs';
import { loadConfig, loadConfigReport, saveGlobalConfig } from '../config/loader.mjs';
import { resolveRuntimePaths } from '../config/paths.mjs';
import { DEFAULT_CONFIG } from '../config/schema.mjs';
import { CATEGORIES, OPT_IN_RULES, countActiveRules } from '../core/registry.mjs';
import { findRtkBin, getRtkVersion, parseRtkVersion, readRtkSummary, tryRtkRewrite } from '../integrations/rtk.mjs';
import { installRtk, RTK_COMPATIBLE_MAJOR } from '../integrations/rtk-installer.mjs';
import { clearDebugLog, clearRawCache, getDebugLogStats, getRawCacheStats, readDebugEvents, readLowSavingsCandidates, readRecentRows, readTotals } from '../storage/index.mjs';
import { enableTermuxExternalApps, exportDiagnosticsBundle, isAndroidTermux, shareFileOnAndroidAsync } from './diag-export.mjs';
import { BADGE, renderPanel, renderTable, S, termWidth, TuiScreen } from './tui.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const VERSION = readJsonSafe(path.join(REPO_ROOT, 'package.json'))?.version || 'unknown';

const CHARS_PER_TOKEN_EST = 3.5;

const fmtInt = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const fmtBytes = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(2)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`);

export function formatRtkProgress(stage) {
  const s = String(stage || '');
  if (s === 'fetching') return { message: 'Checking latest RTK release on GitHub…', detail: '' };
  if (s.startsWith('release:')) {
    const [, tag = '', asset = ''] = s.split(':');
    return { message: `Found RTK ${tag || 'release'}`, detail: asset };
  }
  if (s === 'downloading') return { message: 'Downloading RTK release archive…', detail: '' };
  if (s === 'verifying') return { message: 'Verifying SHA-256 checksum…', detail: '' };
  if (s === 'extracting') return { message: 'Extracting RTK binary…', detail: '' };
  if (s === 'testing') return { message: 'Smoke-testing binary (rtk --version)…', detail: '' };
  if (s === 'installing') return { message: 'Installing RTK binary…', detail: '' };
  return { message: s || 'Working…', detail: '' };
}

export function getBudgetSpec(targetId, field, current) {
  const defaultBudgets = targetId === 'cli'
    ? DEFAULT_CONFIG.budgets
    : (DEFAULT_CONFIG.hosts[targetId]?.budgets || DEFAULT_CONFIG.budgets);
  if (field === 'maxChars') {
    const presets = [...new Set([4000, 9200, 16000, 24000, 32000, 48000, defaultBudgets.maxChars])].sort((a, b) => a - b);
    return {
      prompt: 'Max chars',
      current,
      defaultVal: defaultBudgets.maxChars,
      min: 1000,
      max: 500000,
      unit: 'chars',
      presets
    };
  }
  const presets = [...new Set([100, 220, 300, 400, 600, 1000, defaultBudgets.maxLines])].sort((a, b) => a - b);
  return {
    prompt: 'Max lines',
    current,
    defaultVal: defaultBudgets.maxLines,
    min: 20,
    max: 20000,
    unit: 'lines',
    presets
  };
}

export function setTargetBudget(cfg, targetId, patch) {
  const clamp = (v, min, max) => Math.min(max, Math.max(min, Math.trunc(Number(v))));
  if (targetId === 'cli') {
    const def = DEFAULT_CONFIG.budgets;
    if (patch === null) {
      cfg.budgets = { maxChars: def.maxChars, maxLines: def.maxLines };
      return cfg.budgets;
    }
    cfg.budgets = { maxChars: def.maxChars, maxLines: def.maxLines, ...(cfg.budgets || {}) };
    if (patch.maxChars !== undefined && Number.isFinite(Number(patch.maxChars))) {
      cfg.budgets.maxChars = clamp(patch.maxChars, 1000, 500000);
    }
    if (patch.maxLines !== undefined && Number.isFinite(Number(patch.maxLines))) {
      cfg.budgets.maxLines = clamp(patch.maxLines, 20, 20000);
    }
    return cfg.budgets;
  }
  const def = DEFAULT_CONFIG.hosts[targetId]?.budgets || DEFAULT_CONFIG.budgets;
  cfg.hosts ||= {};
  cfg.hosts[targetId] ||= {};
  if (patch === null) {
    cfg.hosts[targetId].budgets = { maxChars: def.maxChars, maxLines: def.maxLines };
    return cfg.hosts[targetId].budgets;
  }
  cfg.hosts[targetId].budgets = { maxChars: def.maxChars, maxLines: def.maxLines, ...(cfg.hosts[targetId].budgets || {}) };
  if (patch.maxChars !== undefined && Number.isFinite(Number(patch.maxChars))) {
    cfg.hosts[targetId].budgets.maxChars = clamp(patch.maxChars, 1000, 500000);
  }
  if (patch.maxLines !== undefined && Number.isFinite(Number(patch.maxLines))) {
    cfg.hosts[targetId].budgets.maxLines = clamp(patch.maxLines, 20, 20000);
  }
  return cfg.hosts[targetId].budgets;
}

async function pickNumericLimit(tui, headerFn, { prompt, current, defaultVal, min, max, unit = '', presets = [], zeroLabel = '' }) {
  const fmtVal = (v) => (v === 0 && zeroLabel ? `0 (${zeroLabel})` : `${v}${unit ? ` ${unit}` : ''}`);
  const choices = presets.map((v) => ({
    value: `val:${v}`,
    label: fmtVal(v),
    hint: [v === defaultVal ? 'default' : '', v === current ? 'current' : ''].filter(Boolean).join(', ')
  }));
  choices.push({ value: 'custom', label: 'Custom value…', hint: `${min}..${max}${unit ? ` ${unit}` : ''}` });
  choices.push({ value: '__back__', label: 'Back' });
  const initialIndex = Math.max(0, presets.indexOf(current));
  const picked = await tui.select({ headerFn, prompt: `${prompt} (current: ${fmtVal(current)})`, choices, initialIndex });
  if (!picked || picked === '__back__') return null;
  if (picked === 'custom') {
    return tui.promptNumber({
      headerFn,
      prompt,
      current,
      min,
      max,
      unit,
      hint: zeroLabel ? `0 = ${zeroLabel}` : `Default: ${fmtVal(defaultVal)}`
    });
  }
  return Number(picked.slice(4));
}

export function cmdInit({ yes = false, dryRun = false, hostsFilter = [], env = process.env } = {}) {
  const hosts = detectAllHosts(env);
  const targets = hostsFilter.length
    ? hosts.filter((h) => hostsFilter.includes(h.adapter.id))
    : hosts.filter((h) => h.state.detected || h.state.installed);

  const actions = [];
  const { runtimeDir, actions: rtActions } = syncSharedRuntime(REPO_ROOT, { dryRun, env });
  actions.push(...rtActions);

  const cfg = loadConfig({ env });
  if (!dryRun) {
    const { file } = saveGlobalConfig(cfg, { env });
    actions.push({ op: 'write', target: file });
  } else {
    actions.push({ op: 'write', target: resolveRuntimePaths(env).globalConfigFile });
  }

  const installedHosts = [];
  for (const h of targets) {
    const res = h.adapter.install({ runtimeDir, version: VERSION, state: h.state, dryRun, env });
    actions.push(...(res.actions || []));
    installedHosts.push(h.adapter.id);
  }

  return { ok: true, dryRun, version: VERSION, runtimeDir, hosts: installedHosts, actions };
}

export async function cmdInitAsync({ dryRun = false, hostsFilter = [], env = process.env, onProgress = null } = {}) {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const step = typeof onProgress === 'function' ? onProgress : () => {};

  const hosts = detectAllHosts(env);
  const targets = hostsFilter.length
    ? hosts.filter((h) => hostsFilter.includes(h.adapter.id))
    : hosts.filter((h) => h.state.detected || h.state.installed);

  const actions = [];
  step('Syncing shared runtime…');
  await tick();
  const { runtimeDir, actions: rtActions } = syncSharedRuntime(REPO_ROOT, { dryRun, env });
  actions.push(...rtActions);

  const cfg = loadConfig({ env });
  if (!dryRun) {
    const { file } = saveGlobalConfig(cfg, { env });
    actions.push({ op: 'write', target: file });
  } else {
    actions.push({ op: 'write', target: resolveRuntimePaths(env).globalConfigFile });
  }

  const installedHosts = [];
  for (const h of targets) {
    step(`Configuring ${h.adapter.label}…`);
    await tick();
    const res = h.adapter.install({ runtimeDir, version: VERSION, state: h.state, dryRun, env, deferActivation: true });
    actions.push(...(res.actions || []));
    installedHosts.push(h.adapter.id);
    if (!dryRun && typeof h.adapter.activateAsync === 'function') {
      step(`Enabling ${h.adapter.label} plugin…`);
      await h.adapter.activateAsync(h.state);
    }
  }

  return { ok: true, dryRun, version: VERSION, runtimeDir, hosts: installedHosts, actions };
}

export async function cmdUninstallAsync({ dryRun = false, hostsFilter = [], removeRuntime = true, env = process.env, onProgress = null } = {}) {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const step = typeof onProgress === 'function' ? onProgress : () => {};

  const hosts = detectAllHosts(env);
  const targets = hostsFilter.length ? hosts.filter((h) => hostsFilter.includes(h.adapter.id)) : hosts;
  const actions = [];
  for (const h of targets) {
    if (!dryRun && typeof h.adapter.deactivateAsync === 'function' && h.state.installed) {
      step(`Disabling ${h.adapter.label} plugin…`);
      await h.adapter.deactivateAsync(h.state);
    }
    step(`Removing ${h.adapter.label}…`);
    await tick();
    const res = h.adapter.uninstall({ state: h.state, dryRun, env, deferDeactivation: true });
    actions.push(...(res.actions || []));
  }
  if (removeRuntime && !hostsFilter.length) {
    step('Removing shared runtime…');
    await tick();
    actions.push(...removeSharedRuntime({ dryRun, env }));
  }
  return { ok: true, dryRun, actions };
}

export function cmdUninstall({ dryRun = false, hostsFilter = [], removeRuntime = true, env = process.env } = {}) {
  const hosts = detectAllHosts(env);
  const targets = hostsFilter.length ? hosts.filter((h) => hostsFilter.includes(h.adapter.id)) : hosts;
  const actions = [];
  for (const h of targets) {
    const res = h.adapter.uninstall({ state: h.state, dryRun, env });
    actions.push(...(res.actions || []));
  }
  if (removeRuntime && !hostsFilter.length) {
    actions.push(...removeSharedRuntime({ dryRun, env }));
  }
  return { ok: true, dryRun, actions };
}

export function collectStatsReport(env = process.env) {
  const cfg = loadConfig({ env });
  const totals = readTotals(env);
  const recent = readRecentRows(10, env).filter((r) => Number(r.savedChars || 0) > 0).slice(-5).reverse();
  const lowSavings = readLowSavingsCandidates(6, env);
  const cache = getRawCacheStats(cfg.rawCache, env);
  const rtkBin = findRtkBin(env);
  const rtkSummary = rtkBin ? readRtkSummary(rtkBin) : null;
  const hosts = detectAllHosts(env).map((h) => ({
    id: h.adapter.id,
    label: h.adapter.label,
    detected: h.state.detected,
    installed: h.state.installed,
    version: h.state.version,
    location: h.state.location
  }));
  return { version: VERSION, config: cfg, hosts, totals, recent, lowSavings, cache, rtk: { bin: rtkBin || '', version: getRtkVersion(rtkBin), summary: rtkSummary } };
}

export function formatStatsLines(report) {
  const { config: cfg, totals, recent, lowSavings = [], cache, rtk } = report;
  const lines = [];
  const estRaw = Math.round(totals.rawChars / CHARS_PER_TOKEN_EST);
  const estOut = Math.round(totals.outChars / CHARS_PER_TOKEN_EST);
  const charPct = totals.rawChars > 0 ? (((totals.rawChars - totals.outChars) / totals.rawChars) * 100).toFixed(1) : '0.0';
  const activeRules = countActiveRules({
    disabledCategories: cfg.categories.disabled,
    disabledRules: cfg.rules.disabled,
    enabledRules: cfg.rules.enabled
  });

  lines.push(`${S.dim}Mode:${S.reset} ${S.cyanBold}${cfg.mode}${S.reset}  ${S.dim}MCP:${S.reset} ${cfg.mcpPolicy}  ${S.dim}Rules:${S.reset} ${activeRules}/${CATEGORIES.flatMap((c) => c.rules).length}  ${S.dim}Cache:${S.reset} ${cfg.rawCache.enabled ? `${cache.files}/${cfg.rawCache.maxFiles} (${fmtBytes(cache.bytes)})` : 'off'}`);

  if (totals.cmds === 0) {
    lines.push(`${S.dim}No commands recorded yet.${S.reset}`);
  } else {
    const rtkPart = Number(totals.rtkCmds || 0) > 0 ? `, ${fmtInt(totals.rtkCmds)} via RTK` : '';
    lines.push(`${S.dim}Handled:${S.reset} ${fmtInt(totals.cmds)} (${fmtInt(totals.compressedCmds)} compressed${rtkPart})`);
    lines.push(`${S.dim}Char est (~3.5/t):${S.reset} ~${fmtInt(estRaw)} -> ~${fmtInt(estOut)} tok (${charPct}% net, ${fmtBytes(Math.max(0, totals.rawChars - totals.outChars))})`);
    if (totals.tokenizedRows > 0) {
      const tokPct = totals.rawTokens > 0 ? ((totals.savedTokens / totals.rawTokens) * 100).toFixed(1) : '0.0';
      lines.push(`${S.dim}Exact cl100k_base:${S.reset} ${S.mintBold}${fmtInt(totals.rawTokens)} -> ${fmtInt(totals.outTokens)} (-${fmtInt(totals.savedTokens)} tok, -${tokPct}%)${S.reset} ${S.dim}(${fmtInt(totals.tokenizedRows)} changed; ref only)${S.reset}`);
    }
    const topRules = Object.entries(totals.rules || {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
    if (topRules.length) {
      lines.push(`${S.dim}Top rules:${S.reset} ${topRules.map(([k, v]) => `${k}(${v})`).join(', ')}`);
    }
    if (recent.length) {
      lines.push('');
      lines.push(`${S.dim}Recent compressions:${S.reset}`);
      for (const r of recent) {
        const p = r.rawChars > 0 ? Math.round((r.savedChars / r.rawChars) * 100) : 0;
        const tok = r.tokenStatus === 'exact' ? `-${fmtInt(r.savedTokens)} cl100k` : `~${fmtInt(r.savedChars / CHARS_PER_TOKEN_EST)} est`;
        const ruleList = [...(r.usedRtk ? ['rtk+'] : []), ...(r.rules || []).slice(0, 3)].join(',');
        const preview = String(r.cmd || r.tool || '').replace(/\s+/g, ' ').trim().slice(0, 90);
        lines.push(`  ${S.mint}${tok}${S.reset} (-${p}%) [${ruleList}] ${S.dim}${preview}${S.reset}`);
      }
    }
    if (lowSavings.length) {
      lines.push('');
      lines.push(`${S.dim}Low-savings candidates (<25%):${S.reset}`);
      for (const b of lowSavings) {
        const pct = (((b.raw - b.out) / b.raw) * 100).toFixed(1);
        const remTok = Number.isFinite(b.impactTokens) && b.impactTokens > 0
          ? b.impactTokens
          : Math.round(b.out / CHARS_PER_TOKEN_EST);
        const rtkRuns = Number(b.rtkRuns || 0);
        const rtkTag = rtkRuns > 0 ? (rtkRuns === b.runs ? ' · via rtk' : ` · ${rtkRuns}/${b.runs} via rtk`) : '';
        lines.push(`  ${b.bucket.padEnd(22)} ${String(b.runs).padStart(3)}x · ~${fmtInt(remTok).padStart(6)} tok left (${S.dim}saved ${pct}%${rtkTag}${S.reset})`);
      }
    }
  }

  if (rtk.bin) {
    const rs = rtk.summary;
    const tokDelta = rs
      ? (rs.savedTokens >= 0 ? `-${fmtInt(rs.savedTokens)}` : `+${fmtInt(Math.abs(rs.savedTokens))}`)
      : '';
    const rtkTxt = rs ? `${fmtInt(rs.cmds)} cmds · ${tokDelta} tok` : 'installed';
    lines.push('');
    lines.push(`${S.dim}RTK (${rtk.version || 'bin'}):${S.reset} ${rtkTxt}`);
  }
  return lines;
}

export function cmdConfigLimits(options = {}) {
  return loadConfigReport(options).effectiveLimits;
}

export function formatLimitsLines({ budgets, anomalies, rawCache, ignored }) {
  const lines = ['Effective limits — budgets (soft targets) and shared settings [source]:'];
  for (const [name, fields] of Object.entries({ ...budgets, anomalies, rawCache })) {
    const cells = Object.entries(fields).map(([key, { value, source, limitedBy }]) =>
      `${key}=${value} [${source}${limitedBy ? `: ${limitedBy}` : ''}]`);
    for (let i = 0; i < cells.length; i += 2) {
      lines.push(`  ${(i ? '' : name).padEnd(10)} ${cells[i].padEnd(33)} ${cells[i + 1] || ''}`.trimEnd());
    }
  }
  for (const key of ignored) lines.push(`  Ignored invalid setting: ${key}`);
  return lines;
}

export function cmdDoctor(env = process.env) {
  const paths = resolveRuntimePaths(env);
  const cfg = loadConfigReport({ env });
  const hosts = detectAllHosts(env);
  const rtkBin = findRtkBin(env);
  const rtkVer = getRtkVersion(rtkBin);
  const rtkParsed = parseRtkVersion(rtkVer);
  const rtkRwOk = rtkBin ? Boolean(tryRtkRewrite('git status', rtkBin)) : true;
  const rtkCompatNote = !rtkRwOk
    ? ', rewrite FAILED — run outfold rtk install'
    : rtkParsed && rtkParsed.major > RTK_COMPATIBLE_MAJOR
      ? `, rewrite OK; untested major v${rtkParsed.major}.x (tested: v${RTK_COMPATIBLE_MAJOR}.x)`
      : rtkParsed && rtkParsed.major < RTK_COMPATIBLE_MAJOR
        ? `, rewrite OK (dev/0.x; stable v${RTK_COMPATIBLE_MAJOR}.x recommended via outfold rtk install)`
        : ', rewrite OK';
  const checks = [
    { name: 'node', ok: Number.parseInt(process.versions.node, 10) >= 24, detail: `v${process.versions.node} (${process.platform}/${process.arch})` },
    checkRuntimeDelivery(REPO_ROOT, paths.runtimeDir),
    { name: 'config', ok: true, detail: `${paths.globalConfigFile} (mode=${cfg.mode}, mcp=${cfg.mcpPolicy})` },
    {
      name: 'rtk',
      ok: rtkRwOk,
      detail: rtkBin
        ? `${rtkVer || 'found'} (${rtkBin}${rtkCompatNote})`
        : 'not installed (optional)'
    }
  ];

  const hostReports = hosts.map(({ adapter, state }) => {
    const doc = adapter.doctor({ state, runtimeDir: paths.runtimeDir, env });
    return { id: adapter.id, label: adapter.label, detected: state.detected, installed: state.installed, version: state.version, ok: doc.ok, issues: doc.issues };
  });

  const ok = checks.every((c) => c.ok) && hostReports.every((h) => h.ok);
  return { ok, version: VERSION, checks, hosts: hostReports, effectiveLimits: cfg.effectiveLimits };
}

export function countFixableDoctorWarnings(doc) {
  let count = 0;
  for (const h of doc?.hosts || []) {
    for (const issue of h.issues || []) {
      if (
        (h.id === 'codex' || h.id === 'claude') &&
        /standalone `rtk` Bash hook detected/i.test(issue)
      ) {
        count++;
      } else if (h.id === 'agy' && /sibling plugin `rtk`/i.test(issue)) {
        count++;
      }
    }
  }
  return count;
}

export async function cmdDoctorFix(env = process.env) {
  const hosts = detectAllHosts(env);
  let fixed = 0;
  const actions = [];
  for (const { adapter, state } of hosts) {
    if (!state.installed) continue;
    let res = null;
    if (typeof adapter.fixWarningsAsync === 'function') {
      res = await adapter.fixWarningsAsync({ state, env });
    } else if (typeof adapter.fixWarnings === 'function') {
      res = adapter.fixWarnings({ state, env });
    }
    if (res?.fixed > 0) {
      fixed += res.fixed;
      actions.push(...(res.actions || []));
    }
  }
  return { fixed, actions };
}

export function cmdDiagExport({ outFile = '', format = '', maxRows = 500, share = 'auto', env = process.env, cwd = process.cwd() } = {}) {
  const statsReport = collectStatsReport(env);
  const doctorReport = cmdDoctor(env);
  return exportDiagnosticsBundle({ statsReport, doctorReport, outFile, format, maxRows, share, env, cwd });
}

export function formatDebugLogLines(events, stats, cfg) {
  const status = cfg?.debugLog?.enabled ? `${S.mintBold}on${S.reset}` : `${S.dim}off${S.reset}`;
  const lines = [
    `${S.dim}Detailed decision log:${S.reset} ${status}  ${S.dim}Entries:${S.reset} ${fmtInt(stats?.entries || 0)} (${fmtBytes(stats?.bytes || 0)} / ${cfg?.debugLog?.maxKb || 512} KB)`,
    `${S.dim}Privacy: local anonymized decisions only (buckets, reasons, timings & shape; no raw output or CLI args).${S.reset}`
  ];
  if (!events.length) {
    lines.push('', `${S.dim}No decision log entries recorded yet.${S.reset}`);
    return lines;
  }
  lines.push('');
  for (const e of events) {
    const t = e.ts ? new Date(e.ts).toISOString().slice(11, 19) : '--:--:--';
    const act = String(e.action || 'unknown').padEnd(11);
    const actStyled = e.action === 'compressed' ? `${S.mint}${act}${S.reset}` : e.action === 'passthrough' ? `${S.yellow}${act}${S.reset}` : `${S.dim}${act}${S.reset}`;
    const sizePart = Number.isFinite(e.rawChars)
      ? ` ${fmtBytes(e.rawChars)}->${fmtBytes(e.outChars ?? e.rawChars)}`
      : '';
    const pctPart = Number(e.rawChars) > 0 && Number(e.savedChars) > 0
      ? ` (-${Math.round((e.savedChars / e.rawChars) * 100)}%)`
      : '';
    const msPart = Number.isFinite(e.durationMs) ? ` ${e.durationMs}ms` : '';
    const rtkPart = e.usedRtk ? ' rtk' : '';
    const reasonPart = e.reason ? ` [${e.reason}]` : '';
    lines.push(`  ${S.dim}${t}${S.reset} ${String(e.host || 'cli').padEnd(8)} ${actStyled} ${String(e.bucket || e.tool || '').slice(0, 22).padEnd(22)}${sizePart}${pctPart}${msPart}${rtkPart}${S.dim}${reasonPart}${S.reset}`);
  }
  return lines;
}

export function cmdDebugLog({ action = 'tail', tail = 30, env = process.env } = {}) {
  const cfg = loadConfig({ env });
  if (action === 'on' || action === 'off') {
    cfg.debugLog.enabled = action === 'on';
    saveGlobalConfig(cfg, { env });
  } else if (action === 'clear') {
    const cleared = clearDebugLog(env);
    return { action, cfg, cleared, stats: getDebugLogStats(env), events: [] };
  }
  const stats = getDebugLogStats(env);
  const events = action === 'tail' ? readDebugEvents(Math.max(1, Math.min(500, Number(tail) || 30)), env) : [];
  return { action, cfg, stats, events };
}

export function cmdConfigExport({ patternsOnly = false, outFile = '', env = process.env } = {}) {
  const cfg = loadConfig({ env });
  const payload = patternsOnly
    ? { schemaVersion: cfg.schemaVersion, anomalies: cfg.anomalies, patterns: cfg.patterns }
    : {
        schemaVersion: cfg.schemaVersion,
        mode: cfg.mode,
        mcpPolicy: cfg.mcpPolicy,
        categories: cfg.categories,
        rules: cfg.rules,
        budgets: cfg.budgets,
        anomalies: cfg.anomalies,
        patterns: cfg.patterns,
        rawCache: { enabled: cfg.rawCache.enabled, skipSecrets: cfg.rawCache.skipSecrets }
      };
  if (outFile) {
    const abs = path.resolve(outFile);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    return { payload, outFile: abs };
  }
  return { payload, outFile: '' };
}

function unionPatterns(base = {}, incoming = {}) {
  const uniq = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])];
  return {
    error: uniq(base.error, incoming.error),
    warn: uniq(base.warn, incoming.warn),
    surface: uniq(base.surface, incoming.surface),
    ignore: uniq(base.ignore, incoming.ignore)
  };
}

export function cmdConfigImport(inFile, { replace = false, project = false, cwd = process.cwd(), env = process.env } = {}) {
  const abs = path.resolve(String(inFile || ''));
  if (!inFile || !fs.existsSync(abs)) {
    throw new Error(`Config file not found: ${inFile}`);
  }
  const incoming = JSON.parse(fs.readFileSync(abs, 'utf8'));
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new Error('Invalid config JSON: expected an object.');
  }

  if (project) {
    const target = path.join(path.resolve(cwd), '.outfold.json');
    let cur = {};
    if (!replace && fs.existsSync(target)) {
      try {
        cur = JSON.parse(fs.readFileSync(target, 'utf8')) || {};
      } catch {
        cur = {};
      }
    }
    const next = replace ? { ...incoming } : { ...cur, ...incoming };
    if (!replace && (cur.patterns || incoming.patterns)) {
      next.patterns = unionPatterns(cur.patterns, incoming.patterns);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(next, null, 2) + '\n', 'utf8');
    const pc = next.patterns || {};
    return {
      target,
      config: next,
      patternCounts: {
        error: (pc.error || []).length,
        warn: (pc.warn || []).length,
        surface: (pc.surface || []).length,
        ignore: (pc.ignore || []).length
      }
    };
  }

  const current = loadConfig({ env });
  const merged = replace ? { ...incoming } : { ...current, ...incoming };
  if (!replace) {
    if (incoming.anomalies) merged.anomalies = { ...current.anomalies, ...incoming.anomalies };
    if (incoming.patterns) merged.patterns = unionPatterns(current.patterns, incoming.patterns);
    if (incoming.budgets) merged.budgets = { ...current.budgets, ...incoming.budgets };
    if (incoming.rawCache) merged.rawCache = { ...current.rawCache, ...incoming.rawCache };
  }
  const { file, config } = saveGlobalConfig(merged, { env });
  const pc = config.patterns || {};
  return {
    target: file,
    config,
    patternCounts: {
      error: (pc.error || []).length,
      warn: (pc.warn || []).length,
      surface: (pc.surface || []).length,
      ignore: (pc.ignore || []).length
    }
  };
}

export async function runInteractiveTui(env = process.env) {
  const tui = new TuiScreen();
  tui.enter();
  try {
    while (true) {
      const report = collectStatsReport(env);
      const cfg = report.config;
      const w = termWidth();

      const renderDashboard = () => {
        const hostRows = report.hosts.map((h) => {
          const st = h.installed
            ? `${S.mintBold}✓ active${S.reset}`
            : h.detected
              ? `${S.yellow}● available${S.reset}`
              : `${S.dim}· not found${S.reset}`;
          const ver = h.version ? `v${h.version}` : `${S.dim}—${S.reset}`;
          return [`${S.cyanBold}${h.label}${S.reset}`, st, ver, `${S.dim}${h.location}${S.reset}`];
        });
        const tableLines = renderTable(['Host', 'Status', 'Ver', 'Location'], hostRows, w - 4);
        const nonPrivacyCats = CATEGORIES.filter((c) => c.id !== 'privacy');
        const disSet = new Set(cfg.categories.disabled);
        const activeNonPriv = nonPrivacyCats.filter((c) => !disSet.has(c.id)).length;
        const shieldOn = !disSet.has('privacy') && cfg.privacy?.secrets !== false;
        const tokPart = report.totals.tokenizedRows > 0
          ? `${S.mintBold}-${fmtInt(report.totals.savedTokens)} cl100k${S.reset}`
          : `${S.dim}0 tok${S.reset}`;
        const rtkPart = report.rtk.bin ? `${S.mint}✓${S.reset}` : `${S.dim}off${S.reset}`;
        const shieldPart = shieldOn ? `${S.mint}✓${S.reset}` : `${S.dim}off${S.reset}`;
        const summary = `${S.dim}Mode:${S.reset} ${S.cyanBold}${cfg.mode}${S.reset}  ${S.dim}Shield:${S.reset} ${shieldPart}  ${S.dim}Cats:${S.reset} ${activeNonPriv}/${nonPrivacyCats.length}  ${S.dim}MCP:${S.reset} ${cfg.mcpPolicy}  ${S.dim}RTK:${S.reset} ${rtkPart}  ${S.dim}Saved:${S.reset} ${tokPart}`;
        return renderPanel({
          title: `${S.white}outfold v${VERSION}${S.reset} ${S.dim}· tool-output compressor${S.reset}`,
          subtitle: `${S.dim}↑↓ move · enter select · space toggle · esc back${S.reset}`,
          lines: [...tableLines, '', summary],
          width: w
        });
      };

      const nonPrivacyCats = CATEGORIES.filter((c) => c.id !== 'privacy');
      const disSet = new Set(cfg.categories.disabled);
      const activeCats = nonPrivacyCats.filter((c) => !disSet.has(c.id)).length;
      const priv = cfg.privacy || DEFAULT_CONFIG.privacy;
      const privDisabled = disSet.has('privacy');
      const privActiveCount =
        Number(!privDisabled && priv.secrets !== false) +
        Number(cfg.rawCache.skipSecrets !== false) +
        Number(!privDisabled && (priv.credentialFiles === true || cfg.rules.enabled.includes('cred-file-redact'))) +
        Number(!privDisabled && (priv.promptInjection === true || cfg.rules.enabled.includes('prompt-injection-warn')));
      const modeHint = cfg.mode === 'smart'
        ? `${S.mintBold}smart${S.reset}`
        : cfg.mode === 'lossless'
          ? `${S.cyan}lossless${S.reset}`
          : BADGE.off;
      const shieldHint = privActiveCount > 0 ? `${BADGE.on} ${S.dim}(${privActiveCount}/4)${S.reset}` : BADGE.off;
      const cacheHint = cfg.rawCache.enabled
        ? `${S.dim}${cfg.mcpPolicy} · ${cfg.rawCache.maxFiles}f/${cfg.rawCache.maxMb}MB/${cfg.rawCache.ttlHours}h${S.reset}`
        : `${S.dim}${cfg.mcpPolicy} · cache ${S.reset}${BADGE.off}`;
      const rtkHint = report.rtk.bin
        ? `${S.mint}${report.rtk.version || 'installed'}${S.reset}${cfg.integrations.rtk.enabled ? '' : ` ${BADGE.off}`}`
        : BADGE.off;

      const action = await tui.select({
        headerFn: renderDashboard,
        prompt: 'Action',
        choices: [
          { value: 'agents', label: 'Install / Update agents', hint: 'hosts & shared runtime' },
          { value: 'mode', label: 'Filter mode', hint: modeHint },
          { value: 'privacy', label: 'Privacy Shield', hint: `${shieldHint} ${S.dim}· secrets & markup${S.reset}` },
          { value: 'categories', label: 'Categories & rules', hint: `${activeCats}/${nonPrivacyCats.length} enabled` },
          { value: 'mcp_cache', label: 'Budgets, MCP & Cache', hint: cacheHint },
          { value: 'rtk', label: 'RTK integration', hint: rtkHint },
          { value: 'stats', label: 'Stats & Doctor', hint: 'cl100k savings & health' },
          { value: 'diag', label: 'Diagnostics & Logs', hint: `${S.dim}log ${S.reset}${cfg.debugLog?.enabled ? BADGE.on : BADGE.off} ${S.dim}· offline .zip${S.reset}` },
          { value: 'uninstall', label: 'Uninstall', hint: 'remove delegates & runtime' },
          { value: 'quit', label: 'Quit' }
        ]
      });

      if (!action || action === 'quit' || action === '__back__') break;

      if (action === 'agents') {
        const picked = await tui.multiSelect({
          headerFn: renderDashboard,
          prompt: 'Select agents to connect',
          choices: report.hosts.map((h) => ({
            value: h.id,
            label: h.label,
            checked: h.installed || h.detected,
            hint: h.installed ? `${S.mint}v${h.version}${S.reset}` : h.detected ? `${S.yellow}detected${S.reset}` : ''
          }))
        });
        if (picked && picked.length) {
          const bodyLines = await tui.withSpinner({
            headerFn: renderDashboard,
            title: 'Installing / Updating',
            message: 'Syncing shared runtime & host delegates…',
            task: async (update) => {
              const res = await cmdInitAsync({ hostsFilter: picked, env, onProgress: (msg) => update(msg) });
              const lines = [
                `${S.mintBold}✓ Synced runtime:${S.reset} ${res.runtimeDir}`,
                `${S.mintBold}✓ Connected hosts:${S.reset} ${res.hosts.join(', ')}`,
                `${S.dim}${res.actions.length} file operations completed.${S.reset}`
              ];
              if (!findRtkBin(env) && cfg.integrations?.rtk?.enabled !== false) {
                update('Checking latest stable RTK v1.x release on GitHub…');
                try {
                  let lastAsset = '';
                  const rtkRes = await installRtk({
                    channel: 'stable',
                    onProgress: (stage) => {
                      const p = formatRtkProgress(stage);
                      if (p.detail) lastAsset = p.detail;
                      update(p.message, p.detail || lastAsset);
                    }
                  });
                  lines.push(`${S.mintBold}✓ Installed RTK (${rtkRes.channel}/${rtkRes.edition}):${S.reset} ${rtkRes.versionBanner || rtkRes.tag} -> ${rtkRes.dest}`);
                } catch (err) {
                  lines.push(`${S.yellow}! RTK skipped:${S.reset} ${err?.message || 'offline'} (install later via RTK menu)`);
                }
              }
              return lines;
            }
          });
          await tui.showOutput({
            headerFn: renderDashboard,
            title: 'Installed / Updated',
            bodyLines
          });
        }
      } else if (action === 'mode') {
        const next = await tui.select({
          headerFn: renderDashboard,
          prompt: 'Filter mode',
          initialIndex: ['smart', 'lossless', 'off'].indexOf(cfg.mode),
          choices: [
            { value: 'smart', label: 'smart', hint: `${BADGE.recommended} ${S.dim}· full compression + budget & recall${S.reset}` },
            { value: 'lossless', label: 'lossless', hint: 'reversible cleaning only, no middle-fold' },
            { value: 'off', label: 'off', hint: `${BADGE.off} ${S.dim}· byte-for-byte passthrough${S.reset}` }
          ]
        });
        if (next && next !== '__back__') {
          cfg.mode = next;
          saveGlobalConfig(cfg, { env });
        }
      } else if (action === 'privacy') {
        while (true) {
          const curPriv = cfg.privacy || (cfg.privacy = { ...DEFAULT_CONFIG.privacy });
          const catOff = cfg.categories.disabled.includes('privacy');
          const secretsOn = !catOff && curPriv.secrets !== false;
          const cacheSkipOn = cfg.rawCache.skipSecrets !== false;
          const credOn = !catOff && (curPriv.credentialFiles === true || cfg.rules.enabled.includes('cred-file-redact'));
          const injOn = !catOff && (curPriv.promptInjection === true || cfg.rules.enabled.includes('prompt-injection-warn'));

          const sub = await tui.select({
            headerFn: renderDashboard,
            prompt: 'Privacy Shield',
            choices: [
              { value: 'secrets', toggle: true, label: 'Secret redaction (stdout)', hint: `${secretsOn ? `${BADGE.on} · ${BADGE.recommended}` : BADGE.off} ${S.dim}· SHA-safe, skips file tools${S.reset}` },
              { value: 'cache', toggle: true, label: 'Skip secrets in raw cache', hint: `${cacheSkipOn ? `${BADGE.on} · ${BADGE.recommended}` : BADGE.off} ${S.dim}· never cache secret outputs${S.reset}` },
              { value: 'creds', toggle: true, label: 'Credential files in grep/rg', hint: `${credOn ? BADGE.on : `${BADGE.off} · ${BADGE.optIn}`} ${S.dim}· .env/.pem/.key matches${S.reset}` },
              { value: 'inject', toggle: true, label: 'Hidden prompt-injection warn', hint: `${injOn ? BADGE.on : `${BADGE.off} · ${BADGE.optIn}`} ${S.dim}· HTML comments & hidden markup${S.reset}` },
              { value: '__back__', label: 'Back' }
            ]
          });
          if (!sub || sub === '__back__') break;
          const ensurePrivacyCat = () => {
            cfg.categories.disabled = cfg.categories.disabled.filter((id) => id !== 'privacy');
          };
          const syncRuleEnabled = (ruleId, on) => {
            cfg.rules.enabled = cfg.rules.enabled.filter((id) => id !== ruleId);
            if (on) cfg.rules.enabled.push(ruleId);
          };
          if (sub === 'secrets') {
            curPriv.secrets = !secretsOn;
            if (curPriv.secrets) {
              ensurePrivacyCat();
              cfg.rules.disabled = cfg.rules.disabled.filter((id) => id !== 'secret-redact');
            }
            saveGlobalConfig(cfg, { env });
          } else if (sub === 'cache') {
            cfg.rawCache.skipSecrets = !cacheSkipOn;
            saveGlobalConfig(cfg, { env });
          } else if (sub === 'creds') {
            curPriv.credentialFiles = !credOn;
            if (curPriv.credentialFiles) ensurePrivacyCat();
            syncRuleEnabled('cred-file-redact', curPriv.credentialFiles);
            saveGlobalConfig(cfg, { env });
          } else if (sub === 'inject') {
            curPriv.promptInjection = !injOn;
            if (curPriv.promptInjection) ensurePrivacyCat();
            syncRuleEnabled('prompt-injection-warn', curPriv.promptInjection);
            saveGlobalConfig(cfg, { env });
          }
        }
      } else if (action === 'categories') {
        const dis = new Set(cfg.categories.disabled);
        const enOpt = new Set(cfg.rules.enabled);
        const visibleCats = CATEGORIES.filter((c) => c.id !== 'privacy');
        const visibleOpts = OPT_IN_RULES.filter((r) => r.category !== 'privacy');
        const choices = [
          ...visibleCats.map((c) => ({
            value: `cat:${c.id}`,
            label: c.id.padEnd(17),
            checked: !dis.has(c.id),
            hint: `${c.rules.length} rules (${c.tier}) · ${c.title.en}`
          })),
          ...visibleOpts.map((r) => ({
            value: `opt:${r.id}`,
            label: r.id.padEnd(19),
            checked: enOpt.has(r.id),
            hint: `${r.experimental ? BADGE.experimental : BADGE.optIn} ${S.dim}· ${r.title.en.replace(/\s*\[experimental\]$/i, '')}${S.reset}`
          }))
        ];
        const picked = await tui.multiSelect({ headerFn: renderDashboard, prompt: 'Categories & rules', choices });
        if (picked) {
          const pickedSet = new Set(picked);
          const preservePrivacyDis = dis.has('privacy') ? ['privacy'] : [];
          const preservePrivacyOpt = OPT_IN_RULES
            .filter((r) => r.category === 'privacy' && enOpt.has(r.id))
            .map((r) => r.id);
          cfg.categories.disabled = [
            ...visibleCats.filter((c) => !pickedSet.has(`cat:${c.id}`)).map((c) => c.id),
            ...preservePrivacyDis
          ];
          cfg.rules.enabled = [
            ...visibleOpts.filter((r) => pickedSet.has(`opt:${r.id}`)).map((r) => r.id),
            ...preservePrivacyOpt
          ];
          saveGlobalConfig(cfg, { env });
        }
      } else if (action === 'mcp_cache') {
        while (true) {
          const liveCache = getRawCacheStats(cfg.rawCache, env);
          const rc = cfg.rawCache;
          const ttlLabel = rc.ttlHours === 0 ? '∞' : `${rc.ttlHours}h`;
          const cliB = cfg.budgets || DEFAULT_CONFIG.budgets;
          const allTargetIds = ['cli', ...Object.keys(DEFAULT_CONFIG.hosts)];
          const customBudgetCount = allTargetIds.filter((id) => {
            const def = id === 'cli' ? DEFAULT_CONFIG.budgets : DEFAULT_CONFIG.hosts[id].budgets;
            const cur = id === 'cli' ? cliB : (cfg.hosts?.[id]?.budgets || def);
            return cur.maxChars !== def.maxChars || cur.maxLines !== def.maxLines;
          }).length;
          const budgetsHint = customBudgetCount > 0
            ? `cli ${cliB.maxChars}/${cliB.maxLines} · ${customBudgetCount} custom`
            : `cli ${cliB.maxChars}/${cliB.maxLines} · per-host presets`;
          const mcpHint = {
            safe: `${S.cyanBold}safe${S.reset} · ${BADGE.recommended} ${S.dim}· skip file read/edit tools${S.reset}`,
            'opt-in': `${S.cyanBold}opt-in${S.reset} · ${BADGE.optIn} ${S.dim}· tools.allow only${S.reset}`,
            off: `${BADGE.off} ${S.dim}· never filter MCP${S.reset}`
          }[cfg.mcpPolicy] || cfg.mcpPolicy;
          const sub = await tui.select({
            headerFn: renderDashboard,
            prompt: 'Budgets, MCP & Cache',
            choices: [
              { value: 'budgets', label: 'Output budgets', hint: budgetsHint },
              { value: 'mcp:cycle', toggle: true, label: 'MCP policy', hint: mcpHint },
              { value: 'cache:toggle', toggle: true, label: 'Raw cache', hint: `${rc.enabled ? BADGE.on : BADGE.off} ${S.dim}· Zstd recall store${S.reset}` },
              { value: 'cache:limits', label: 'Raw cache limits', hint: `${rc.maxFiles}f · ${rc.maxMb}MB · ${rc.singleMaxMb}MB/f · ${ttlLabel}` },
              { value: 'cache:clear', label: 'Clear raw cache', hint: `${liveCache.files} files · ${fmtBytes(liveCache.bytes)}` },
              { value: '__back__', label: 'Back' }
            ]
          });
          if (!sub || sub === '__back__') break;
          if (sub === 'budgets') {
            while (true) {
              const curCli = cfg.budgets || DEFAULT_CONFIG.budgets;
              const cliCustom = curCli.maxChars !== DEFAULT_CONFIG.budgets.maxChars || curCli.maxLines !== DEFAULT_CONFIG.budgets.maxLines;
              const targetChoices = [
                {
                  value: 'cli',
                  label: 'Global (CLI)',
                  hint: `${curCli.maxChars} chars · ${curCli.maxLines} lines · ${cliCustom ? `${S.cyan}custom${S.reset}` : `${S.dim}default${S.reset}`}`
                },
                ...report.hosts.map((h) => {
                  const def = DEFAULT_CONFIG.hosts[h.id]?.budgets || DEFAULT_CONFIG.budgets;
                  const cur = cfg.hosts?.[h.id]?.budgets || def;
                  const isCustom = cur.maxChars !== def.maxChars || cur.maxLines !== def.maxLines;
                  const stateTag = isCustom ? `${S.cyan}custom${S.reset}` : (h.installed ? `${S.mint}active${S.reset}` : `${S.dim}default${S.reset}`);
                  return {
                    value: h.id,
                    label: `${h.label} (${h.id})`,
                    hint: `${cur.maxChars} chars · ${cur.maxLines} lines · ${stateTag}`
                  };
                }),
                { value: 'reset_all', label: 'Reset all budgets to defaults', hint: 'restore CLI & all host presets' },
                { value: '__back__', label: 'Back' }
              ];
              const targetId = await tui.select({
                headerFn: renderDashboard,
                prompt: 'Output Budgets',
                choices: targetChoices
              });
              if (!targetId || targetId === '__back__') break;
              if (targetId === 'reset_all') {
                setTargetBudget(cfg, 'cli', null);
                for (const hid of Object.keys(DEFAULT_CONFIG.hosts)) setTargetBudget(cfg, hid, null);
                saveGlobalConfig(cfg, { env });
                continue;
              }
              const hostMeta = report.hosts.find((h) => h.id === targetId);
              const targetLabel = targetId === 'cli' ? 'Global (CLI)' : `${hostMeta?.label || targetId} (${targetId})`;
              const defB = targetId === 'cli' ? DEFAULT_CONFIG.budgets : (DEFAULT_CONFIG.hosts[targetId]?.budgets || DEFAULT_CONFIG.budgets);
              while (true) {
                const curB = targetId === 'cli' ? (cfg.budgets || defB) : (cfg.hosts?.[targetId]?.budgets || defB);
                const field = await tui.select({
                  headerFn: renderDashboard,
                  prompt: `Budget: ${targetLabel}`,
                  choices: [
                    { value: 'maxChars', label: 'Max chars', hint: `${curB.maxChars} chars (range 1000..500000, default ${defB.maxChars})` },
                    { value: 'maxLines', label: 'Max lines', hint: `${curB.maxLines} lines (range 20..20000, default ${defB.maxLines})` },
                    { value: 'reset', label: 'Reset to default', hint: `${defB.maxChars} chars · ${defB.maxLines} lines` },
                    { value: '__back__', label: 'Back' }
                  ]
                });
                if (!field || field === '__back__') break;
                if (field === 'reset') {
                  setTargetBudget(cfg, targetId, null);
                  saveGlobalConfig(cfg, { env });
                  continue;
                }
                const nextVal = await pickNumericLimit(tui, renderDashboard, getBudgetSpec(targetId, field, curB[field]));
                if (nextVal !== null) {
                  setTargetBudget(cfg, targetId, { [field]: nextVal });
                  saveGlobalConfig(cfg, { env });
                }
              }
            }
          } else if (sub === 'mcp:cycle') {
            const order = ['safe', 'opt-in', 'off'];
            cfg.mcpPolicy = order[(order.indexOf(cfg.mcpPolicy) + 1) % order.length];
            saveGlobalConfig(cfg, { env });
          } else if (sub === 'cache:toggle') {
            cfg.rawCache.enabled = !cfg.rawCache.enabled;
            saveGlobalConfig(cfg, { env });
          } else if (sub === 'cache:limits') {
            while (true) {
              const effCap = Math.min(cfg.rawCache.maxMb, cfg.rawCache.singleMaxMb);
              const singleNote = effCap < cfg.rawCache.singleMaxMb ? ` (effective cap ${effCap} MB)` : '';
              const field = await tui.select({
                headerFn: renderDashboard,
                prompt: 'Raw Cache Limits',
                choices: [
                  { value: 'maxFiles', label: 'Max cached files', hint: `${cfg.rawCache.maxFiles} (range 1..500)` },
                  { value: 'maxMb', label: 'Total cache size', hint: `${cfg.rawCache.maxMb} MB (range 1..2048)` },
                  { value: 'singleMaxMb', label: 'Single file max', hint: `${cfg.rawCache.singleMaxMb} MB${singleNote} (range 1..512)` },
                  { value: 'ttlHours', label: 'Retention TTL', hint: cfg.rawCache.ttlHours === 0 ? '0 (no expiry, range 0..720h)' : `${cfg.rawCache.ttlHours} h (range 0..720h)` },
                  { value: 'reset', label: 'Reset cache limits to defaults', hint: `${DEFAULT_CONFIG.rawCache.maxFiles} files · ${DEFAULT_CONFIG.rawCache.maxMb}MB · ${DEFAULT_CONFIG.rawCache.singleMaxMb}MB/file · ${DEFAULT_CONFIG.rawCache.ttlHours}h` },
                  { value: '__back__', label: 'Back' }
                ]
              });
              if (!field || field === '__back__') break;
              if (field === 'reset') {
                cfg.rawCache.maxFiles = DEFAULT_CONFIG.rawCache.maxFiles;
                cfg.rawCache.maxMb = DEFAULT_CONFIG.rawCache.maxMb;
                cfg.rawCache.singleMaxMb = DEFAULT_CONFIG.rawCache.singleMaxMb;
                cfg.rawCache.ttlHours = DEFAULT_CONFIG.rawCache.ttlHours;
                saveGlobalConfig(cfg, { env });
                continue;
              }
              const specs = {
                maxFiles: { prompt: 'Max cached files', current: cfg.rawCache.maxFiles, defaultVal: DEFAULT_CONFIG.rawCache.maxFiles, min: 1, max: 500, unit: 'files', presets: [10, 30, 50, 100, 250] },
                maxMb: { prompt: 'Total cache size', current: cfg.rawCache.maxMb, defaultVal: DEFAULT_CONFIG.rawCache.maxMb, min: 1, max: 2048, unit: 'MB', presets: [10, 25, 50, 100, 250, 500] },
                singleMaxMb: { prompt: 'Single file max', current: cfg.rawCache.singleMaxMb, defaultVal: DEFAULT_CONFIG.rawCache.singleMaxMb, min: 1, max: 512, unit: 'MB', presets: [5, 10, 25, 50, 100] },
                ttlHours: { prompt: 'Retention TTL', current: cfg.rawCache.ttlHours, defaultVal: DEFAULT_CONFIG.rawCache.ttlHours, min: 0, max: 720, unit: 'h', presets: [0, 6, 24, 72, 168], zeroLabel: 'no expiry' }
              };
              const nextVal = await pickNumericLimit(tui, renderDashboard, specs[field]);
              if (nextVal !== null) {
                cfg.rawCache[field] = nextVal;
                saveGlobalConfig(cfg, { env });
              }
            }
          } else if (sub === 'cache:clear') {
            const res = await tui.withSpinner({
              headerFn: renderDashboard,
              title: 'Clearing Raw Cache',
              message: 'Removing cached raw outputs…',
              task: () => clearRawCache(cfg.rawCache, env)
            });
            await tui.showOutput({
              headerFn: renderDashboard,
              title: 'Raw Cache Cleared',
              bodyLines: [`${S.mintBold}✓ Removed ${res.removed} files (${fmtBytes(res.freedBytes)})${S.reset}`, `${S.dim}${res.dir}${S.reset}`]
            });
          }
        }
      } else if (action === 'rtk') {
        const sub = await tui.select({
          headerFn: renderDashboard,
          prompt: 'RTK integration',
          choices: [
            { value: 'install:stable', label: `Install / Update RTK v${RTK_COMPATIBLE_MAJOR}.x`, hint: `${BADGE.recommended} ${S.dim}· Apache-2.0${S.reset}` },
            { value: 'install:dev', label: 'Install / Update RTK dev', hint: `${BADGE.dev} ${S.dim}· latest rc${S.reset}` },
            { value: 'toggle', toggle: true, label: 'RTK rewrite cascade', hint: `${cfg.integrations.rtk.enabled ? BADGE.on : BADGE.off} ${S.dim}· rtk → outfold${S.reset}` },
            { value: '__back__', label: 'Back' }
          ]
        });
        if (sub === 'toggle') {
          cfg.integrations.rtk.enabled = !cfg.integrations.rtk.enabled;
          cfg.integrations.rtk.rewrite = cfg.integrations.rtk.enabled;
          saveGlobalConfig(cfg, { env });
        } else if (sub === 'install:stable' || sub === 'install:dev') {
          const channel = sub === 'install:dev' ? 'dev' : 'stable';
          const lines = await tui.withSpinner({
            headerFn: renderDashboard,
            title: `RTK Installer (${channel})`,
            message: `Checking latest RTK ${channel} release on GitHub…`,
            task: async (update) => {
              let lastAsset = '';
              try {
                const res = await installRtk({
                  channel,
                  existingBin: report.rtk.bin || null,
                  onProgress: (stage) => {
                    const p = formatRtkProgress(stage);
                    if (p.detail) lastAsset = p.detail;
                    update(p.message, p.detail || lastAsset);
                  }
                });
                return [
                  `${S.mintBold}✓ Installed ${res.versionBanner || res.tag} (${res.channel}/${res.edition})${S.reset}`,
                  `${S.dim}${res.dest} (sha256=${res.sha256Verified})${S.reset}`
                ];
              } catch (e) {
                return [`${S.red}! RTK install failed:${S.reset} ${e.message}`];
              }
            }
          });
          await tui.showOutput({ headerFn: renderDashboard, title: 'RTK Installer', bodyLines: lines });
        }
      } else if (action === 'stats') {
        const loadStatsAndDoctor = () =>
          tui.withSpinner({
            headerFn: renderDashboard,
            title: 'Stats & Doctor',
            message: 'Collecting statistics & running doctor checks…',
            task: () => ({ freshReport: collectStatsReport(env), doc: cmdDoctor(env) })
          });
        let { freshReport, doc } = await loadStatsAndDoctor();
        while (true) {
          const body = [
            ...formatStatsLines(freshReport),
            '',
            `${S.white}Doctor:${S.reset} ${doc.ok ? `${S.mintBold}✓ All checks passed${S.reset}` : `${S.yellow}! Issues detected${S.reset}`}`,
            ...doc.checks.flatMap((c) => `  ${c.ok ? `${S.mint}✓${S.reset}` : `${S.red}!${S.reset}`} ${c.name.padEnd(8)} ${S.dim}${c.detail}${S.reset}`.split('\n')),
            ...doc.hosts.filter((h) => h.issues.length).flatMap((h) => h.issues.map((i) => `  ${S.yellow}!${S.reset} ${h.id}: ${i}`))
          ];
          const fixable = countFixableDoctorWarnings(doc);
          if (fixable === 0) {
            await tui.showOutput({ headerFn: renderDashboard, title: 'Stats & Doctor', bodyLines: body });
            break;
          }
          const panel = renderPanel({ title: `${S.white}Stats & Doctor${S.reset}`, lines: body });
          const pick = await tui.select({
            headerFn: () => [renderDashboard(), '', panel].join('\n'),
            prompt: 'Doctor actions',
            choices: [
              { value: 'fix', label: `Fix detected warnings (${fixable})`, hint: `${BADGE.recommended} ${S.dim}· remove duplicate standalone rtk hooks${S.reset}` },
              { value: '__back__', label: 'Back' }
            ]
          });
          if (pick !== 'fix') break;
          const fixRes = await tui.withSpinner({
            headerFn: renderDashboard,
            title: 'Fixing Doctor Warnings',
            message: 'Removing conflicting standalone hooks…',
            task: () => cmdDoctorFix(env)
          });
          ({ freshReport, doc } = await loadStatsAndDoctor());
          if (fixRes.fixed > 0 && countFixableDoctorWarnings(doc) === 0) {
            const fixedBody = [
              ...fixRes.actions.map((a) => `${S.mintBold}✓${S.reset} ${a}`),
              '',
              ...formatStatsLines(freshReport),
              '',
              `${S.white}Doctor:${S.reset} ${doc.ok ? `${S.mintBold}✓ All checks passed${S.reset}` : `${S.yellow}! Issues detected${S.reset}`}`,
              ...doc.checks.flatMap((c) => `  ${c.ok ? `${S.mint}✓${S.reset}` : `${S.red}!${S.reset}`} ${c.name.padEnd(8)} ${S.dim}${c.detail}${S.reset}`.split('\n')),
              ...doc.hosts.filter((h) => h.issues.length).flatMap((h) => h.issues.map((i) => `  ${S.yellow}!${S.reset} ${h.id}: ${i}`))
            ];
            await tui.showOutput({ headerFn: renderDashboard, title: 'Stats & Doctor (Fixed)', bodyLines: fixedBody });
            break;
          }
        }
      } else if (action === 'diag') {
        while (true) {
          const dbgStats = getDebugLogStats(env);
          const dbgOn = Boolean(cfg.debugLog?.enabled);
          const sub = await tui.select({
            headerFn: renderDashboard,
            prompt: 'Diagnostics & Logs',
            choices: [
              { value: 'log:toggle', toggle: true, label: 'Detailed decision log', hint: `${dbgOn ? BADGE.on : BADGE.off} ${S.dim}· local anonymized metadata${S.reset}` },
              { value: 'log:view', label: 'View recent log', hint: `${fmtInt(dbgStats.entries)} entries (${fmtBytes(dbgStats.bytes)})` },
              { value: 'diag:export', label: 'Export diagnostics (.zip)', hint: '100% offline anonymized bundle' },
              { value: 'log:clear', label: 'Clear detailed log', hint: dbgStats.entries ? `${fmtInt(dbgStats.entries)} entries · ${fmtBytes(dbgStats.bytes)}` : 'empty' },
              { value: '__back__', label: 'Back' }
            ]
          });
          if (!sub || sub === '__back__') break;
          if (sub === 'log:toggle') {
            cfg.debugLog.enabled = !cfg.debugLog.enabled;
            saveGlobalConfig(cfg, { env });
          } else if (sub === 'log:view') {
            const events = readDebugEvents(18, env);
            await tui.showOutput({
              headerFn: renderDashboard,
              title: 'Detailed Decision Log (recent)',
              bodyLines: formatDebugLogLines(events, dbgStats, cfg)
            });
          } else if (sub === 'log:clear') {
            const cleared = await tui.withSpinner({
              headerFn: renderDashboard,
              title: 'Clearing Detailed Log',
              message: 'Removing local decision log…',
              task: () => clearDebugLog(env)
            });
            await tui.showOutput({
              headerFn: renderDashboard,
              title: 'Detailed Log Cleared',
              bodyLines: [
                cleared.removed
                  ? `${S.mintBold}✓ Removed decision log (${fmtBytes(cleared.freedBytes)})${S.reset}`
                  : `${S.dim}Decision log was already empty.${S.reset}`
              ]
            });
          } else if (sub === 'diag:export') {
            const res = await tui.withSpinner({
              headerFn: renderDashboard,
              title: 'Exporting Diagnostics',
              message: 'Collecting & compressing offline diagnostics bundle…',
              task: async (update) => {
                const exported = cmdDiagExport({ env, share: false });
                if (isAndroidTermux(env) && !env.CI) {
                  update('Opening Android share menu…', path.basename(exported.outFile));
                  exported.share = await shareFileOnAndroidAsync(exported.outFile, { env });
                }
                return exported;
              }
            });
            let termuxNotice = '';
            if (res.share?.reason === 'external-apps-disabled') {
              const enablePick = await tui.select({
                headerFn: renderDashboard,
                prompt: 'Enable allow-external-apps = true for Android share?',
                choices: [
                  { value: 'enable', label: 'Enable, reload Termux & share now' },
                  { value: 'skip', label: 'Skip' }
                ]
              });
              if (enablePick === 'enable') {
                const retry = await tui.withSpinner({
                  headerFn: renderDashboard,
                  title: 'Enabling Android Share',
                  message: 'Updating ~/.termux/termux.properties & reloading Termux…',
                  task: async (update) => {
                    const en = enableTermuxExternalApps({ env });
                    if (!en.ok) return { en, share: res.share };
                    // Give Termux a brief moment to apply reloaded settings before broadcasting open intent.
                    await new Promise((r) => setTimeout(r, 250));
                    update('Opening Android share menu…', path.basename(res.outFile));
                    const share = await shareFileOnAndroidAsync(res.outFile, { env });
                    return { en, share };
                  }
                });
                termuxNotice = retry.en.ok
                  ? `${S.mintBold}✓ ${retry.en.message}${S.reset}`
                  : `${S.red}! ${retry.en.message}${S.reset}`;
                res.share = retry.share;
              }
            }
            const body = [
              `${S.mintBold}✓ Saved offline diagnostics bundle:${S.reset}`,
              `  ${res.outFile}`,
              `  ${S.dim}Size:${S.reset} ${fmtBytes(res.bytes)}  ${S.dim}Format:${S.reset} ${res.format}  ${S.dim}Stats:${S.reset} ${fmtInt(res.rows)}  ${S.dim}Log:${S.reset} ${fmtInt(res.debugEvents || 0)}`,
              '',
              `${S.dim}Privacy: 100% offline, anonymized (no raw outputs, secrets, usernames, or CLI args).${S.reset}`
            ];
            if (termuxNotice) body.push(termuxNotice);
            if (res.share?.attempted || res.share?.message) {
              body.push(res.share.shared
                ? `${S.mintBold}✓ ${res.share.message}${S.reset}`
                : `${S.yellow}! Share:${S.reset} ${res.share.message}`);
            }
            await tui.showOutput({ headerFn: renderDashboard, title: 'Diagnostics Export', bodyLines: body });
          }
        }
      } else if (action === 'uninstall') {
        const confirm = await tui.select({
          headerFn: renderDashboard,
          prompt: 'Remove all outfold host delegates and shared runtime?',
          choices: [
            { value: 'no', label: 'Cancel' },
            { value: 'yes', label: `${S.red}Yes, uninstall outfold${S.reset}` }
          ]
        });
        if (confirm === 'yes') {
          const res = await tui.withSpinner({
            headerFn: renderDashboard,
            title: 'Uninstalling',
            message: 'Removing host delegates & shared runtime…',
            task: (update) => cmdUninstallAsync({ env, onProgress: (msg) => update(msg) })
          });
          await tui.showOutput({
            headerFn: renderDashboard,
            title: 'Uninstalled',
            bodyLines: res.actions.length
              ? res.actions.map((a) => `  ${S.dim}${a.op}${S.reset} ${a.target}`)
              : [`${S.dim}Nothing was installed.${S.reset}`]
          });
        }
      }
    }
  } finally {
    tui.leave();
  }
}
