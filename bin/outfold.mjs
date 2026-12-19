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
    process.exit(await execJobFile(args[1]));
  }

  if (cmd === 'filter') {
    const { filterStdin } = await import('../src/core/runner.mjs');
    process.exit(await filterStdin({
      host: flagValue('--host') || 'cli',
      mode: flagValue('--mode') || '',
      cmd: flagValue('--cmd') || ''
    }));
  }

  if (cmd === 'run') {
    const sep = args.indexOf('--');
    const cmdTokens = sep !== -1 ? args.slice(sep + 1) : args.slice(1).filter((a) => !a.startsWith('--'));
    const commandStr = cmdTokens.join(' ').trim();
    if (!commandStr) {
      console.error('Usage: outfold run -- <command>');
      process.exit(2);
    }
    const { execFilteredCommand } = await import('../src/core/runner.mjs');
    process.exit(await execFilteredCommand(commandStr, { host: flagValue('--host') || 'cli' }));
  }

  // Management & interactive paths
  const {
    cmdDoctor,
    cmdInit,
    cmdUninstall,
    collectStatsReport,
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
      '  outfold init [--yes] [--dry-run] [--host] [--no-rtk]  Install/update runtime, hosts & optional RTK dev',
      '  outfold filter [--mode ...] [--cmd ...]    Filter stdin -> stdout',
      '  outfold run [--host cli] -- <cmd...>       Run command through outfold preserving exit code',
      '  outfold stats [--json]                     Show exact cl100k_base savings & cache status',
      '  outfold doctor [--json]                    Check runtime, hooks & plugin compatibility',
      '  outfold rtk [install|status]               Manage optional RTK integration',
      '  outfold uninstall [--yes] [--dry-run]      Remove host delegates & shared runtime'
    ].join('\n'));
    return;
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

  if (cmd === 'doctor') {
    const doc = cmdDoctor();
    if (flag('--json')) {
      console.log(JSON.stringify(doc, null, 2));
      process.exit(doc.ok ? 0 : 1);
    }
    console.log(`outfold v${VERSION} — Doctor (${doc.ok ? 'OK' : 'ISSUES'})`);
    for (const c of doc.checks) console.log(`  [${c.ok ? 'OK' : '!!'}] ${c.name.padEnd(8)} ${c.detail}`);
    for (const h of doc.hosts) {
      const st = h.installed ? `installed v${h.version}` : h.detected ? 'detected' : 'not found';
      console.log(`  [${h.ok ? 'OK' : '!!'}] host:${h.id.padEnd(8)} ${st}`);
      for (const issue of h.issues) console.log(`         - ${issue}`);
    }
    process.exit(doc.ok ? 0 : 1);
  }

  if (cmd === 'rtk') {
    const { findRtkBin, getRtkVersion } = await import('../src/integrations/rtk.mjs');
    const sub = args[1] || 'status';
    if (sub === 'install') {
      const { installLatestRtkDev } = await import('../src/integrations/rtk-installer.mjs');
      const res = await installLatestRtkDev({ existingBin: findRtkBin() });
      console.log(`[OK] Installed RTK ${res.tag} (${res.versionBanner || 'verified'}) -> ${res.dest} (sha256=${res.sha256Verified})`);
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
          const { installLatestRtkDev } = await import('../src/integrations/rtk-installer.mjs');
          const rtkRes = await installLatestRtkDev();
          console.log(`  rtk     : installed ${rtkRes.tag} (${rtkRes.versionBanner || 'ok'}) -> ${rtkRes.dest}`);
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
  process.exit(1);
});
