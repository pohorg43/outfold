#!/usr/bin/env node
/**
 * Unified `outfold` CLI entrypoint (lazy-loads management/TUI modules so
 * hot-path `filter`, `run`, and `_exec-job` stay fast).
 */

const args = process.argv.slice(2);
const cmd = args[0] || '';

const flag = (name) => args.includes(name);
const flagValue = (name) => {
  const idx = args.indexOf(name);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : '';
};

async function main() {
  // Fast hot paths — avoid loading TUI, adapters, and RTK installer
  if (cmd === '_exec-job') {
    const { execJobFile } = await import('../src/core/runner.mjs');
    process.exitCode = await execJobFile(args[1]);
    return;
  }

  if (cmd === 'filter') {
    const { filterStdin } = await import('../src/core/runner.mjs');
    process.exitCode = await filterStdin({
      host: flagValue('--host') || 'cli',
      mode: flagValue('--mode') || '',
      cmd: flagValue('--cmd') || ''
    });
    return;
  }

  if (cmd === 'run') {
    let i = 1, host = 'cli', argv = false;
    for (; i < args.length; i++) {
      if (args[i] === '--argv') argv = true;
      else if (args[i] === '--host' && args[i + 1] && args[i + 1] !== '--') host = args[++i];
      else break;
    }
    const separated = args[i] === '--';
    const tokens = args.slice(i + Number(separated));
    // The separator ends option parsing. Preserve legacy one-string commands;
    // never concatenate an argument vector for execution by a shell.
    const direct = argv || (separated && tokens.length > 1);
    const command = direct ? tokens : tokens.join(' ');
    if (args[i] === '--host' || !(direct ? tokens[0] : command.trim())) {
      console.error('Usage: outfold run [--host cli] [--argv] -- <program> [args...] | <shell-string>');
      process.exitCode = 2;
      return;
    }
    const { execFilteredCommand } = await import('../src/core/runner.mjs');
    process.exitCode = await execFilteredCommand(command, { host });
    return;
  }

  if (cmd === 'get') {
    const { loadConfig } = await import('../src/config/loader.mjs');
    const { listRawCacheEntries, readRawCacheFile, resolveRawCacheEntry, queryRawOutput } = await import('../src/storage/raw-cache.mjs');
    const cfg = loadConfig({ host: flagValue('--host') || 'cli' });
    if (args.includes('--list')) {
      const entries = listRawCacheEntries(cfg.rawCache);
      if (!entries.length) {
        console.log('(raw cache empty)');
        return;
      }
      for (const e of entries) {
        const kb = (e.bytes / 1024).toFixed(1);
        console.log(`${e.id}  ${kb.padStart(7)} KB  ${new Date(e.mtimeMs).toISOString()}  ${e.path}`);
      }
      return;
    }
    const queries = [];
    let context = 2;
    const positionals = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if ((a === '-q' || a === '--query') && i + 1 < args.length) {
        queries.push(args[++i]);
      } else if ((a === '-C' || a === '--context') && i + 1 < args.length) {
        context = Number(args[++i]);
      } else if (a === '--host' && i + 1 < args.length) {
        i++;
      } else if (!a.startsWith('-')) {
        positionals.push(a);
      }
    }
    const target = positionals[0] || '';
    const range = positionals[1] || '';
    if (!target) {
      console.error('Usage: outfold get <id|path> [START:END] [-q <term> ...] [-C <n>] | --list');
      process.exit(2);
    }
    const entry = resolveRawCacheEntry(target, cfg.rawCache);
    if (!entry) {
      console.error(`outfold get: cache entry not found or invalid ID: ${target}`);
      process.exit(1);
    }
    const raw = readRawCacheFile(entry.path);
    const res = queryRawOutput(raw, { range, queries, context });
    process.stdout.write(res.text);
    return;
  }

  // Management & interactive paths
  const {
    cmdConfigExport,
    cmdConfigImport,
    cmdConfigLimits,
    cmdDebugLog,
    cmdDiagExport,
    cmdDoctor,
    cmdDoctorFix,
    cmdInit,
    cmdUninstall,
    collectStatsReport,
    formatDebugLogLines,
    formatLimitsLines,
    formatRtkProgress,
    formatStatsLines,
    runInteractiveTui,
    VERSION
  } = await import('../src/cli/commands.mjs');

  if (cmd === '--version' || cmd === '-v') {
    console.log(`outfold v${VERSION}`);
    return;
  }

  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log([
      `outfold v${VERSION} — deterministic tool-output compressor for AI coding agents`,
      '',
      'Usage:',
      '  outfold                                    Open interactive TUI',
      '  outfold init [--yes] [--dry-run] [--host] [--no-rtk]  Install/update runtime, hosts & optional RTK v1.x',
      '  outfold filter [--mode ...] [--cmd ...]    Filter stdin -> stdout',
      '  outfold run [--host cli] -- <program> <args...>   Pass arguments directly (no shell)',
      '  outfold run [--host cli] -- <shell-string>        Run one command string in a shell',
      '  outfold run --argv -- <program> [args...]         Force direct execution, even for one path',
      '  outfold get <id|path> [START:END] [-q term] [-C n] | --list  Slice/search cached raw output',
      '  outfold config limits [--json]             Show effective limits and their sources for all hosts',
      '  outfold config export [file] [--patterns-only]  Export portable config/patterns JSON',
      '  outfold config import <file> [--replace] [--project]  Import global or .outfold.json preset',
      '  outfold stats [--json]                     Show lifetime totals, recent savings & cache status',
      '  outfold doctor [--json] [--fix] [--export [file]]  Check runtime, fix hook conflicts & export diag',
      '  outfold diag [file] [--json] [--share|--no-share]  Export offline anonymized diagnostics bundle',
      '  outfold logs [on|off|status|clear] [--tail N] [--json]  Toggle or inspect local decision log',
      '  outfold rtk [install [--dev] [--full]|status]  Manage optional RTK integration (default: stable v1.x oss)',
      '  outfold uninstall [--yes] [--dry-run]      Remove host delegates & shared runtime'
    ].join('\n'));
    return;
  }

  if (cmd === 'config') {
    const sub = args[1] || '';
    if (sub === 'limits') {
      const limits = cmdConfigLimits();
      console.log(flag('--json') ? JSON.stringify(limits, null, 2) : formatLimitsLines(limits).join('\n'));
      return;
    }
    if (sub === 'export') {
      const patternsOnly = flag('--patterns-only');
      const outFile = args.slice(2).find((a) => !a.startsWith('-')) || '';
      const res = cmdConfigExport({ patternsOnly, outFile });
      if (res.outFile) console.log(`[OK] Exported config -> ${res.outFile}`);
      else console.log(JSON.stringify(res.payload, null, 2));
      return;
    }
    if (sub === 'import') {
      const inFile = args.slice(2).find((a) => !a.startsWith('-')) || '';
      if (!inFile) {
        console.error('Usage: outfold config import <file> [--replace] [--project]');
        process.exit(2);
      }
      const res = cmdConfigImport(inFile, { replace: flag('--replace'), project: flag('--project') });
      const pc = res.patternCounts;
      console.log(`[OK] Imported -> ${res.target} (patterns: error=${pc.error}, warn=${pc.warn}, surface=${pc.surface}, ignore=${pc.ignore})`);
      return;
    }
    console.error('Usage: outfold config <limits [--json] | export [file] [--patterns-only] | import <file> [--replace] [--project]>');
    process.exit(2);
  }

  if (cmd === 'stats') {
    const { stripAnsi } = await import('../src/cli/tui.mjs');
    const report = collectStatsReport();
    if (flag('--json')) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const out = (line) => console.log(process.stdout.isTTY ? line : stripAnsi(line));
    out(`outfold v${VERSION} — Statistics`);
    for (const ln of formatStatsLines(report)) out(ln);
    return;
  }

  if (cmd === 'logs') {
    const { stripAnsi } = await import('../src/cli/tui.mjs');
    const sub = args[1] && !args[1].startsWith('-') ? args[1] : 'tail';
    if (!['on', 'off', 'status', 'clear', 'tail'].includes(sub)) {
      console.error('Usage: outfold logs [on|off|status|clear] [--tail N] [--json]');
      process.exit(2);
    }
    const tail = Number(flagValue('--tail') || 30);
    const res = cmdDebugLog({ action: sub, tail });
    if (flag('--json')) {
      console.log(JSON.stringify({
        enabled: res.cfg.debugLog.enabled,
        maxKb: res.cfg.debugLog.maxKb,
        entries: res.stats.entries,
        bytes: res.stats.bytes,
        events: res.events
      }, null, 2));
      return;
    }
    if (sub === 'on' || sub === 'off') {
      console.log(`[OK] Detailed decision log is now ${sub.toUpperCase()} (local anonymized metadata only).`);
      return;
    }
    if (sub === 'clear') {
      console.log(res.cleared.removed ? `[OK] Cleared decision log (${res.cleared.freedBytes} B freed).` : '[OK] Decision log is already empty.');
      return;
    }
    const out = (line) => console.log(process.stdout.isTTY ? line : stripAnsi(line));
    out(`outfold v${VERSION} — Detailed Decision Log`);
    for (const ln of formatDebugLogLines(res.events, res.stats, res.cfg)) out(ln);
    return;
  }

  if (cmd === 'diag' || (cmd === 'doctor' && flag('--export'))) {
    const outFile = args.slice(1).find((a) => !a.startsWith('-')) || '';
    const format = flag('--json') ? 'json' : '';
    const share = flag('--no-share') ? false : flag('--share') ? true : 'auto';
    const res = cmdDiagExport({ outFile, format, share });
    const kb = res.bytes >= 1024 ? `${(res.bytes / 1024).toFixed(1)} KB` : `${res.bytes} B`;
    const dbgPart = res.debugEvents ? `, ${res.debugEvents} log events` : '';
    console.log(`[OK] Exported offline diagnostics (${res.format}, ${kb}, ${res.rows} stat rows${dbgPart}) -> ${res.outFile}`);
    console.log('     Anonymized: no raw command outputs, secrets, usernames, or CLI arguments.');
    if (res.share?.shared) {
      console.log(`[OK] ${res.share.message}`);
    } else if (res.share?.message && (flag('--share') || res.share.attempted || res.share.reason === 'external-apps-disabled')) {
      console.log(`[!!] Share skipped: ${res.share.message}`);
      if (res.share.reason === 'external-apps-disabled') {
        console.log('     Run `outfold` (TUI -> Diagnostics -> Export) to auto-enable & reload, or run `termux-reload-settings` after editing.');
      }
    }
    return;
  }

  if (cmd === 'doctor') {
    if (flag('--fix')) {
      const fixRes = await cmdDoctorFix();
      if (!flag('--json')) {
        if (fixRes.fixed > 0) {
          for (const a of fixRes.actions) console.log(`[FIX] ${a}`);
        } else {
          console.log('[OK] No auto-fixable hook conflicts found.');
        }
      }
    }
    const doc = cmdDoctor();
    if (flag('--json')) {
      console.log(JSON.stringify(doc, null, 2));
      process.exitCode = doc.ok ? 0 : 1;
      return;
    }
    console.log(`outfold v${VERSION} — Doctor (${doc.ok ? 'OK' : 'ISSUES'})`);
    for (const c of doc.checks) console.log(`  [${c.ok ? 'OK' : '!!'}] ${c.name.padEnd(8)} ${c.detail}`);
    for (const h of doc.hosts) {
      const st = h.installed ? `installed v${h.version}` : h.detected ? 'detected' : 'not found';
      console.log(`  [${h.ok ? 'OK' : '!!'}] host:${h.id.padEnd(8)} ${st}`);
      for (const issue of h.issues) console.log(`         - ${issue}`);
    }
    console.log(formatLimitsLines(doc.effectiveLimits).join('\n'));
    process.exitCode = doc.ok ? 0 : 1;
    return;
  }

  if (cmd === 'rtk') {
    const { findRtkBin, getRtkVersion } = await import('../src/integrations/rtk.mjs');
    const sub = args[1] && !args[1].startsWith('-') ? args[1] : 'status';
    if (sub === 'install') {
      const { installRtk } = await import('../src/integrations/rtk-installer.mjs');
      const channel = flag('--dev') ? 'dev' : 'stable';
      const edition = flag('--full') ? 'full' : 'oss';
      const res = await installRtk({
        channel,
        edition,
        existingBin: findRtkBin(),
        onProgress: (stage) => {
          const p = formatRtkProgress(stage);
          console.error(`  ... ${p.message}${p.detail ? ` (${p.detail})` : ''}`);
        }
      });
      console.log(`[OK] Installed RTK ${res.tag} (${res.channel}/${res.edition}, ${res.versionBanner || 'verified'}) -> ${res.dest} (sha256=${res.sha256Verified})`);
    } else {
      const bin = findRtkBin();
      console.log(bin ? `RTK: ${getRtkVersion(bin) || 'installed'} (${bin})` : 'RTK: not installed');
    }
    return;
  }

  if (cmd === 'uninstall') {
    const dryRun = flag('--dry-run');
    const hostsRaw = flagValue('--host');
    const hostsFilter = hostsRaw ? hostsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const res = cmdUninstall({ dryRun, hostsFilter });
    console.log(dryRun ? 'Dry-run uninstall plan:' : 'Uninstalled outfold:');
    for (const a of res.actions) console.log(`  ${a.op.padEnd(6)} ${a.target}`);
    return;
  }

  if (cmd === 'init' && (flag('--yes') || flag('--dry-run') || !process.stdout.isTTY)) {
    const dryRun = flag('--dry-run');
    const skipRtk = flag('--no-rtk');
    const hostsRaw = flagValue('--host');
    const hostsFilter = hostsRaw ? hostsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const res = cmdInit({ yes: true, dryRun, hostsFilter });
    console.log(dryRun ? `outfold v${VERSION} — Dry-run plan:` : `outfold v${VERSION} — Installed:`);
    console.log(`  runtime : ${res.runtimeDir}`);
    console.log(`  hosts   : ${res.hosts.length ? res.hosts.join(', ') : '(none detected)'}`);
    for (const a of res.actions) console.log(`  ${a.op.padEnd(6)} ${a.target}`);
    if (!dryRun && !skipRtk) {
      const { findRtkBin } = await import('../src/integrations/rtk.mjs');
      if (!findRtkBin()) {
        try {
          const { installRtk } = await import('../src/integrations/rtk-installer.mjs');
          const rtkRes = await installRtk({ channel: flag('--dev-rtk') ? 'dev' : 'stable' });
          console.log(`  rtk     : installed ${rtkRes.tag} (${rtkRes.channel}/${rtkRes.edition}, ${rtkRes.versionBanner || 'ok'}) -> ${rtkRes.dest}`);
        } catch (err) {
          console.log(`  rtk     : skipped (${err?.message || 'offline'}); run \`outfold rtk install\` later`);
        }
      }
    }
    return;
  }

  if (!cmd || cmd === 'init') {
    if (process.stdout.isTTY && process.stdin.isTTY) {
      await runInteractiveTui();
    } else {
      const res = cmdInit({ yes: true });
      console.log(`outfold v${VERSION} installed (${res.hosts.join(', ') || 'cli only'}).`);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}. Run \`outfold --help\`.`);
  process.exit(2);
}

main().catch((err) => {
  console.error(`outfold error: ${err?.message || err}`);
  process.exitCode = 1;
});
