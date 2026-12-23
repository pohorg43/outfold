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
import { CATEGORIES, OPT_IN_RULES, countActiveRules } from '../core/registry.mjs';
import { findRtkBin, getRtkVersion, readRtkSummary, tryRtkRewrite } from '../integrations/rtk.mjs';
import { installLatestRtkDev } from '../integrations/rtk-installer.mjs';
import { clearRawCache, getRawCacheStats, readLowSavingsCandidates, readRecentRows, readTotals } from '../storage/index.mjs';
import { renderPanel, renderTable, S, termWidth, TuiScreen } from './tui.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const VERSION = readJsonSafe(path.join(REPO_ROOT, 'package.json'))?.version || 'unknown';

const CHARS_PER_TOKEN_EST = 3.5;

const fmtInt = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const fmtBytes = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(2)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`);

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
    lines.push(`${S.dim}Handled:${S.reset} ${fmtInt(totals.cmds)} (${fmtInt(totals.compressedCmds)} compressed)`);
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
        lines.push(`  ${S.mint}${tok}${S.reset} (-${p}%) [${(r.rules || []).slice(0, 3).join(',')}] ${S.dim}${r.cmd || r.tool}${S.reset}`);
      }
    }
    if (lowSavings.length) {
      lines.push('');
      lines.push(`${S.dim}Low-savings candidates (<25%):${S.reset}`);
      for (const b of lowSavings) {
        const pct = (((b.raw - b.out) / b.raw) * 100).toFixed(1);
        const remTok = Math.round(b.out / CHARS_PER_TOKEN_EST);
        lines.push(`  ${b.bucket.padEnd(22)} ${String(b.runs).padStart(3)}x · ~${fmtInt(remTok).padStart(6)} tok left (${S.dim}saved ${pct}%${S.reset})`);
      }
    }
  }

  if (rtk.bin) {
    const rs = rtk.summary;
    const rtkTxt = rs ? `${fmtInt(rs.cmds)} cmds · -${fmtInt(rs.savedTokens)} tok` : 'installed';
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
  const rtkRwOk = rtkBin ? Boolean(tryRtkRewrite('git status', rtkBin)) : true;
  const checks = [
    { name: 'node', ok: Number.parseInt(process.versions.node, 10) >= 18, detail: `v${process.versions.node} (${process.platform}/${process.arch})` },
    checkRuntimeDelivery(REPO_ROOT, paths.runtimeDir),
    { name: 'config', ok: true, detail: `${paths.globalConfigFile} (mode=${cfg.mode}, mcp=${cfg.mcpPolicy})` },
    {
      name: 'rtk',
      ok: rtkRwOk,
      detail: rtkBin
        ? `${rtkVer || 'found'} (${rtkBin}${rtkRwOk ? ', rewrite OK' : ', rewrite FAILED — run outfold rtk install'})`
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
        const disCount = cfg.categories.disabled.length;
        const tokPart = report.totals.tokenizedRows > 0
          ? `${S.mintBold}-${fmtInt(report.totals.savedTokens)} cl100k${S.reset}`
          : `${S.dim}0 tok${S.reset}`;
        const rtkPart = report.rtk.bin ? `${S.mint}✓${S.reset}` : `${S.dim}off${S.reset}`;
        const summary = `${S.dim}Mode:${S.reset} ${S.cyanBold}${cfg.mode}${S.reset}  ${S.dim}Cats:${S.reset} ${CATEGORIES.length - disCount}/${CATEGORIES.length}  ${S.dim}MCP:${S.reset} ${cfg.mcpPolicy}  ${S.dim}RTK:${S.reset} ${rtkPart}  ${S.dim}Cache:${S.reset} ${cfg.rawCache.enabled ? `${report.cache.files}/${cfg.rawCache.maxFiles}` : 'off'}  ${S.dim}Saved:${S.reset} ${tokPart}`;
        return renderPanel({
          title: `${S.white}outfold v${VERSION}${S.reset} ${S.dim}· tool-output compressor${S.reset}`,
          subtitle: `${S.dim}↑↓ move · enter select · space toggle · esc back${S.reset}`,
          lines: [...tableLines, '', summary],
          width: w
        });
      };

      const action = await tui.select({
        headerFn: renderDashboard,
        prompt: 'Action',
        choices: [
          { value: 'agents', label: 'Install / Update agents', hint: 'select hosts & sync shared runtime' },
          { value: 'mode', label: 'Filter mode', hint: `current: ${cfg.mode}` },
          { value: 'categories', label: 'Categories & rules', hint: `${CATEGORIES.length - cfg.categories.disabled.length}/${CATEGORIES.length} enabled` },
          { value: 'mcp_cache', label: 'MCP policy & Raw cache', hint: `mcp=${cfg.mcpPolicy}, cache=${cfg.rawCache.enabled ? `${cfg.rawCache.maxMb}MB` : 'off'}` },
          { value: 'rtk', label: 'RTK integration', hint: report.rtk.bin ? (report.rtk.version || 'installed') : 'install latest dev build' },
          { value: 'stats', label: 'Stats & Doctor', hint: 'cl100k metrics & conflict check' },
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
            hint: h.installed ? `installed v${h.version}` : h.detected ? 'detected' : 'not detected'
          }))
        });
        if (picked && picked.length) {
          const res = cmdInit({ hostsFilter: picked, env });
          const bodyLines = [
            `${S.mintBold}✓ Synced runtime:${S.reset} ${res.runtimeDir}`,
            `${S.mintBold}✓ Connected hosts:${S.reset} ${res.hosts.join(', ')}`,
            `${S.dim}${res.actions.length} file operations completed.${S.reset}`
          ];
          if (!findRtkBin(env) && cfg.integrations?.rtk?.enabled !== false) {
            try {
              const rtkRes = await installLatestRtkDev();
              bodyLines.push(`${S.mintBold}✓ Installed RTK dev:${S.reset} ${rtkRes.tag} -> ${rtkRes.dest}`);
            } catch (err) {
              bodyLines.push(`${S.yellow}! RTK skipped:${S.reset} ${err?.message || 'offline'} (install later via RTK menu)`);
            }
          }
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
            { value: 'smart', label: 'smart', hint: 'full compression + adaptive budget & raw recall (recommended)' },
            { value: 'lossless', label: 'lossless', hint: 'reversible/format cleaning only, richness=1.0, no middle-fold' },
            { value: 'off', label: 'off', hint: 'exact byte-for-byte passthrough' }
          ]
        });
        if (next && next !== '__back__') {
          cfg.mode = next;
          saveGlobalConfig(cfg, { env });
        }
      } else if (action === 'categories') {
        const dis = new Set(cfg.categories.disabled);
        const enOpt = new Set(cfg.rules.enabled);
        const choices = [
          ...CATEGORIES.map((c) => ({
            value: `cat:${c.id}`,
            label: `${c.id.padEnd(17)} (${c.rules.length} rules, ${c.tier})`,
            checked: !dis.has(c.id),
            hint: c.title.en
          })),
          ...OPT_IN_RULES.map((r) => ({
            value: `opt:${r.id}`,
            label: `${r.id.padEnd(19)} ${r.experimental ? '(opt-in, experimental)' : '(opt-in)'}`,
            checked: enOpt.has(r.id),
            hint: r.title.en
          }))
        ];
        const picked = await tui.multiSelect({ headerFn: renderDashboard, prompt: 'Enabled categories & opt-in rules', choices });
        if (picked) {
          const pickedSet = new Set(picked);
          cfg.categories.disabled = CATEGORIES.filter((c) => !pickedSet.has(`cat:${c.id}`)).map((c) => c.id);
          cfg.rules.enabled = OPT_IN_RULES.filter((r) => pickedSet.has(`opt:${r.id}`)).map((r) => r.id);
          saveGlobalConfig(cfg, { env });
        }
      } else if (action === 'mcp_cache') {
        const sub = await tui.select({
          headerFn: renderDashboard,
          prompt: 'MCP & Raw Cache',
          choices: [
            { value: 'mcp:safe', label: 'MCP policy: safe', hint: 'filter MCP except file read/edit/patch tools' },
            { value: 'mcp:opt-in', label: 'MCP policy: opt-in', hint: 'only filter MCP tools listed in tools.allow' },
            { value: 'mcp:off', label: 'MCP policy: off', hint: 'never filter MCP tools' },
            { value: 'cache:toggle', label: cfg.rawCache.enabled ? 'Disable raw cache' : 'Enable raw cache', hint: `currently ${cfg.rawCache.enabled ? 'on' : 'off'}` },
            { value: 'cache:clear', label: 'Clear raw cache now', hint: `${report.cache.files} files · ${fmtBytes(report.cache.bytes)}` },
            { value: '__back__', label: 'Back' }
          ]
        });
        if (sub?.startsWith('mcp:')) {
          cfg.mcpPolicy = sub.slice(4);
          saveGlobalConfig(cfg, { env });
        } else if (sub === 'cache:toggle') {
          cfg.rawCache.enabled = !cfg.rawCache.enabled;
          saveGlobalConfig(cfg, { env });
        } else if (sub === 'cache:clear') {
          const res = clearRawCache(cfg.rawCache, env);
          await tui.showOutput({
            headerFn: renderDashboard,
            title: 'Raw Cache Cleared',
            bodyLines: [`${S.mintBold}✓ Removed ${res.removed} files (${fmtBytes(res.freedBytes)})${S.reset}`, `${S.dim}${res.dir}${S.reset}`]
          });
        }
      } else if (action === 'rtk') {
        const sub = await tui.select({
          headerFn: renderDashboard,
          prompt: 'RTK integration',
          choices: [
            { value: 'install', label: 'Install / Update RTK dev build', hint: 'SHA-256 verified from GitHub Releases' },
            { value: 'toggle', label: cfg.integrations.rtk.enabled ? 'Disable RTK rewrite cascade' : 'Enable RTK rewrite cascade', hint: `currently ${cfg.integrations.rtk.enabled ? 'enabled' : 'disabled'}` },
            { value: '__back__', label: 'Back' }
          ]
        });
        if (sub === 'toggle') {
          cfg.integrations.rtk.enabled = !cfg.integrations.rtk.enabled;
          cfg.integrations.rtk.rewrite = cfg.integrations.rtk.enabled;
          saveGlobalConfig(cfg, { env });
        } else if (sub === 'install') {
          const lines = [];
          try {
            const res = await installLatestRtkDev({ existingBin: report.rtk.bin || null });
            lines.push(`${S.mintBold}✓ Installed ${res.version || res.tag}${S.reset}`, `${S.dim}${res.targetPath} (sha256=${res.sha256Verified})${S.reset}`);
          } catch (e) {
            lines.push(`${S.red}! RTK install failed:${S.reset} ${e.message}`);
          }
          await tui.showOutput({ headerFn: renderDashboard, title: 'RTK Installer', bodyLines: lines });
        }
      } else if (action === 'stats') {
        const doc = cmdDoctor(env);
        const body = [
          ...formatStatsLines(report),
          '',
          `${S.white}Doctor:${S.reset} ${doc.ok ? `${S.mintBold}✓ All checks passed${S.reset}` : `${S.yellow}! Issues detected${S.reset}`}`,
          ...doc.checks.flatMap((c) => `  ${c.ok ? `${S.mint}✓${S.reset}` : `${S.red}!${S.reset}`} ${c.name.padEnd(8)} ${S.dim}${c.detail}${S.reset}`.split('\n')),
          ...doc.hosts.filter((h) => h.issues.length).flatMap((h) => h.issues.map((i) => `  ${S.yellow}!${S.reset} ${h.id}: ${i}`))
        ];
        await tui.showOutput({ headerFn: renderDashboard, title: 'Stats & Doctor', bodyLines: body });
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
          const res = cmdUninstall({ env });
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
