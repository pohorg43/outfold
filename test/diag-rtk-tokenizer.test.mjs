import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { cmdDebugLog, cmdDiagExport, collectStatsReport, formatDebugLogLines, formatRtkProgress, formatStatsLines, getBudgetSpec, setTargetBudget } from '../src/cli/commands.mjs';
import {
  anonymizeStatRow,
  createZipBuffer,
  enableTermuxExternalApps,
  isAndroidTermux,
  isTermuxExternalAppsAllowed,
  redactPath,
  resolveAndroidDefaultExportDir,
  shareFileOnAndroid,
  shareFileOnAndroidAsync
} from '../src/cli/diag-export.mjs';
import { stripAnsi, TuiScreen } from '../src/cli/tui.mjs';
import { loadConfig, saveGlobalConfig } from '../src/config/loader.mjs';
import { DEFAULT_CONFIG } from '../src/config/schema.mjs';
import { buildWrappedCommand } from '../src/core/runner.mjs';
import { countTokensMetrics, MAX_SYNC_TOKENIZER_CHARS, MAX_TOKENIZER_CHARS } from '../src/metrics/tokenizer.mjs';
import { clearDebugLog, computeOutputShape, getDebugLogStats, readDebugEvents, recordDebugEvent } from '../src/storage/debug-log.mjs';
import { readLowSavingsCandidates, readTotals, recordStat, recordStatDetached } from '../src/storage/stats-store.mjs';

function extractZipEntries(buf) {
  const entries = new Map();
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const payload = buf.subarray(dataStart, dataStart + compSize);
    const raw = method === 8 ? zlib.inflateRawSync(payload) : payload;
    entries.set(name, raw.toString('utf8'));
    off = dataStart + compSize;
  }
  return entries;
}

test('Tokenizer limits: 10M detached / 1M sync threshold and exact >1M tokenization', () => {
  assert.equal(MAX_SYNC_TOKENIZER_CHARS, 1_000_000);
  assert.equal(MAX_TOKENIZER_CHARS, 10_000_000);

  const over = countTokensMetrics('a'.repeat(120), 'a'.repeat(10), { maxChars: 100 });
  assert.equal(over.tokenStatus, 'over_limit');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-tok-lim-'));
  try {
    const env = {
      ...process.env,
      OUTFOLD_HOME: path.join(tmp, 'home'),
      OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg'),
      OUTFOLD_SYNC_TOKENIZER: '1'
    };
    const bigRaw = 'd:\\GITHUB\\proj\\file.ts 12345\n'.repeat(40000); // ~1.16M chars (>1M, <10M)
    assert.ok(bigRaw.length > MAX_SYNC_TOKENIZER_CHARS && bigRaw.length < MAX_TOKENIZER_CHARS);

    // Sync recordStat respects 1M cap
    const syncM = recordStat({
      host: 'opencode', mode: 'smart', tool: 'shell',
      rawChars: bigRaw.length, outChars: 100, savedChars: bigRaw.length - 100,
      rules: ['path-tree'], cmd: 'ls -R', rawText: bigRaw, cleanedText: 'short output'
    }, env);
    assert.equal(syncM.tokenStatus, 'over_limit');

    // Detached path (with OUTFOLD_SYNC_TOKENIZER=1 in test) uses 10M cap
    recordStatDetached({
      host: 'agy', mode: 'smart', tool: 'shell',
      rawChars: bigRaw.length, outChars: 100, savedChars: bigRaw.length - 100,
      rules: ['path-tree'], cmd: 'Get-ChildItem -Recurse', rawText: bigRaw, cleanedText: 'short output'
    }, env);
    const totals = readTotals(env);
    assert.equal(totals.tokenizedRows, 1);
    assert.ok(totals.savedTokens > 100000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RTK cascade stats: keeps both plugins in low-savings candidates and labels RTK runs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-rtk-stats-'));
  try {
    const env = {
      ...process.env,
      OUTFOLD_HOME: path.join(tmp, 'home'),
      OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg'),
      OUTFOLD_SYNC_TOKENIZER: '1'
    };

    // Pure RTK-cascaded bucket (2 runs, 0% extra saved by outfold)
    for (let i = 0; i < 2; i++) {
      recordStat({
        host: 'agy', mode: 'smart', tool: 'shell', usedRtk: true,
        rawChars: 1500, outChars: 1500, savedChars: 0,
        rules: [], cmd: 'npx vitest run', rawText: 'x'.repeat(1500), cleanedText: 'x'.repeat(1500)
      }, env);
    }

    // Mixed bucket (1 RTK + 1 non-RTK)
    recordStat({
      host: 'agy', mode: 'smart', tool: 'shell', usedRtk: true,
      rawChars: 1000, outChars: 1000, savedChars: 0,
      rules: [], cmd: 'cargo test', rawText: 'y'.repeat(1000), cleanedText: 'y'.repeat(1000)
    }, env);
    recordStat({
      host: 'agy', mode: 'smart', tool: 'shell', usedRtk: false,
      rawChars: 1000, outChars: 1000, savedChars: 0,
      rules: [], cmd: 'cargo test', rawText: 'z'.repeat(1000), cleanedText: 'z'.repeat(1000)
    }, env);

    // Non-RTK low-savings bucket
    recordStat({
      host: 'agy', mode: 'smart', tool: 'shell', usedRtk: false,
      rawChars: 2000, outChars: 1900, savedChars: 100,
      rules: ['trailing-ws'], cmd: 'custom-tool --check', rawText: 'a'.repeat(2000), cleanedText: 'a'.repeat(1900)
    }, env);

    // RTK-cascaded compression where outfold compressed further on top of RTK
    recordStat({
      host: 'agy', mode: 'smart', tool: 'shell', usedRtk: true,
      rawChars: 2000, outChars: 400, savedChars: 1600,
      rules: ['repeat-lines'], cmd: 'git status', rawText: 'line\n'.repeat(400), cleanedText: 'line\n'.repeat(80)
    }, env);

    const totals = readTotals(env);
    assert.equal(totals.cmds, 6);
    assert.equal(totals.rtkCmds, 4);
    assert.equal(totals.byHost.agy.rtkCmds, 4);

    const cands = readLowSavingsCandidates(6, env);
    const byName = new Map(cands.map((c) => [c.bucket, c]));
    assert.equal(byName.get('npx')?.rtkRuns, 2);
    assert.equal(byName.get('npx')?.runs, 2);
    assert.equal(byName.get('cargo test')?.rtkRuns, 1);
    assert.equal(byName.get('cargo test')?.runs, 2);
    assert.equal(byName.get('custom-tool')?.rtkRuns, 0);

    const report = collectStatsReport(env);
    const text = formatStatsLines(report).map(stripAnsi).join('\n');
    assert.match(text, /Handled:\s+6 \(2 compressed, 4 via RTK\)/);
    assert.match(text, /\[rtk\+,repeat-lines\]/);
    assert.match(text, /npx\s+2x .*saved 0\.0% · via rtk/);
    assert.match(text, /cargo test\s+2x .*saved 0\.0% · 1\/2 via rtk/);
    assert.match(text, /custom-tool\s+1x .*saved 5\.0%\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Offline diagnostics export: valid ZIP/JSON, strict anonymization, and Android share hook', async () => {
  assert.equal(redactPath('C:\\Users\\alice\\AppData\\Local\\outfold', 'C:\\Users\\alice'), '~\\AppData\\Local\\outfold');
  assert.equal(redactPath('C:\\Users\\bob\\project\\file.ts', 'C:\\Users\\other'), 'C:\\Users\\<USER>\\project\\file.ts');
  assert.equal(redactPath('/home/charlie/.outfold/runtime', ''), '/home/<USER>/.outfold/runtime');

  const anon = anonymizeStatRow({
    ts: 1700000000000, host: 'agy', mode: 'smart', tool: 'shell',
    rawChars: 5000, outChars: 500, savedChars: 4500,
    rules: ['path-tree'], usedRtk: true,
    cmd: 'npx secret-client --api-key=ghp_1234567890abcdef d:\\PrivateCorp\\Repo'
  });
  assert.equal(anon.bucket, 'npx');
  assert.equal(anon.usedRtk, true);
  assert.equal(JSON.stringify(anon).includes('secret-client'), false);
  assert.equal(JSON.stringify(anon).includes('ghp_'), false);
  assert.equal(JSON.stringify(anon).includes('PrivateCorp'), false);

  const zip = createZipBuffer([
    { name: 'hello.txt', data: 'hello outfold world\n'.repeat(50) },
    { name: 'tiny.txt', data: 'ok' }
  ]);
  const extracted = extractZipEntries(zip);
  assert.equal(extracted.get('hello.txt'), 'hello outfold world\n'.repeat(50));
  assert.equal(extracted.get('tiny.txt'), 'ok');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-diag-'));
  try {
    const env = {
      ...process.env,
      OUTFOLD_HOME: path.join(tmp, 'home'),
      OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg'),
      OUTFOLD_SYNC_TOKENIZER: '1'
    };
    recordStat({
      host: 'agy', mode: 'smart', tool: 'shell', usedRtk: true,
      rawChars: 1800, outChars: 1800, savedChars: 0,
      rules: [], cmd: 'npx top-secret-internal-tool --token=sk-1234567890',
      rawText: 'SECRET_RAW_PAYLOAD_DO_NOT_EXPORT'.repeat(60),
      cleanedText: 'SECRET_RAW_PAYLOAD_DO_NOT_EXPORT'.repeat(60)
    }, env);

    const zipOut = path.join(tmp, 'diag-test.zip');
    const resZip = cmdDiagExport({ outFile: zipOut, share: false, env, cwd: tmp });
    assert.equal(resZip.format, 'zip');
    assert.ok(fs.existsSync(zipOut));
    assert.equal(resZip.share.attempted, false);

    const files = extractZipEntries(fs.readFileSync(zipOut));
    assert.equal(files.has('README.txt'), false);
    assert.ok(files.has('report.json'));
    assert.ok(files.has('stats-anonymized.jsonl'));
    for (const content of files.values()) {
      assert.equal(content.includes('top-secret-internal-tool'), false);
      assert.equal(content.includes('sk-1234567890'), false);
      assert.equal(content.includes('SECRET_RAW_PAYLOAD'), false);
    }
    const parsedReport = JSON.parse(files.get('report.json'));
    assert.equal(parsedReport.totals.cmds, 1);
    assert.equal(parsedReport.totals.rtkCmds, 1);
    assert.equal(parsedReport.recentSummary[0].bucket, 'npx');

    const jsonOut = path.join(tmp, 'diag-test.json');
    const resJson = cmdDiagExport({ outFile: jsonOut, share: false, env, cwd: tmp });
    assert.equal(resJson.format, 'json');
    const parsedJson = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(parsedJson.statsRows.length, 1);
    assert.equal(parsedJson.statsRows[0].bucket, 'npx');

    // CLI integration check (`outfold diag --no-share` & `outfold doctor --export --no-share`)
    const cliOut = path.join(tmp, 'cli-diag.zip');
    const cliStdout = execFileSync(process.execPath, [path.resolve('bin/outfold.mjs'), 'doctor', '--export', cliOut, '--no-share'], {
      env, encoding: 'utf8'
    });
    assert.match(cliStdout, /\[OK\] Exported offline diagnostics \(zip,/);
    assert.ok(fs.existsSync(cliOut));

    // Android share hook detection + allow-external-apps guard + external-0 default dir + termux-open/termux-share
    assert.equal(isAndroidTermux({ TERMUX_VERSION: '0.118.1' }), true);
    if (process.platform !== 'win32') {
      const termuxHome = path.join(tmp, 'termux-home');
      const termuxCfgDir = path.join(termuxHome, '.termux');
      const extStorageDir = path.join(tmp, 'android-ext-files');
      fs.mkdirSync(termuxCfgDir, { recursive: true });
      fs.mkdirSync(path.join(termuxHome, 'storage'), { recursive: true });
      fs.mkdirSync(extStorageDir, { recursive: true });
      fs.symlinkSync(extStorageDir, path.join(termuxHome, 'storage', 'external-0'));

      const nodeStub = (logFile) =>
        `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(logFile)}, process.argv.slice(2).join('\\n') + '\\n');\n`;
      const fakeOpenDir = path.join(tmp, 'fake-open-bin');
      const openLog = path.join(tmp, 'open-args.txt');
      fs.mkdirSync(fakeOpenDir, { recursive: true });
      fs.writeFileSync(path.join(fakeOpenDir, 'termux-open'), nodeStub(openLog), { mode: 0o755 });

      const androidEnvBase = { ...env, HOME: termuxHome, TERMUX_VERSION: '0.118.1', PATH: fakeOpenDir };
      assert.equal(resolveAndroidDefaultExportDir(androidEnvBase), fs.realpathSync(extStorageDir));

      // Default export on Android goes to storage/external-0 when available
      const defaultAndroidRes = cmdDiagExport({ share: false, env: androidEnvBase, cwd: tmp });
      assert.equal(path.dirname(defaultAndroidRes.outFile), fs.realpathSync(extStorageDir));
      assert.ok(fs.existsSync(defaultAndroidRes.outFile));

      // Blocked when allow-external-apps = true is commented out / missing
      fs.writeFileSync(path.join(termuxCfgDir, 'termux.properties'), 'bell-character=ignore\n# allow-external-apps = true\n');
      assert.equal(isTermuxExternalAppsAllowed(androidEnvBase), false);
      const blockedRes = shareFileOnAndroid(zipOut, { env: androidEnvBase });
      assert.equal(blockedRes.attempted, false);
      assert.equal(blockedRes.shared, false);
      assert.equal(blockedRes.reason, 'external-apps-disabled');
      assert.match(blockedRes.message, /allow-external-apps = true/);
      assert.equal(fs.existsSync(openLog), false);

      // Auto-enable helper uncomments allow-external-apps = true, keeps other settings, and reloads Termux
      const reloadLog = path.join(tmp, 'reload-called.txt');
      fs.writeFileSync(path.join(fakeOpenDir, 'termux-reload-settings'), nodeStub(reloadLog), { mode: 0o755 });
      const enabled = enableTermuxExternalApps({ env: androidEnvBase });
      assert.equal(enabled.ok, true);
      assert.equal(enabled.reloaded, true);
      assert.equal(fs.existsSync(reloadLog), true);
      const propsAfter = fs.readFileSync(path.join(termuxCfgDir, 'termux.properties'), 'utf8');
      assert.match(propsAfter, /^bell-character=ignore$/m);
      assert.match(propsAfter, /^allow-external-apps = true$/m);
      assert.equal(isTermuxExternalAppsAllowed(androidEnvBase), true);

      const openRes = shareFileOnAndroid(zipOut, { env: androidEnvBase });
      assert.equal(openRes.shared, true);
      assert.equal(openRes.method, 'termux-open');
      assert.deepEqual(fs.readFileSync(openLog, 'utf8').trim().split('\n'), ['--send', '--chooser', '--content-type', 'application/zip', zipOut]);

      const asyncRes = await shareFileOnAndroidAsync(zipOut, { env: androidEnvBase });
      assert.equal(asyncRes.shared, true);
      assert.equal(asyncRes.method, 'termux-open');

      const fakeShareDir = path.join(tmp, 'fake-share-bin');
      const shareLog = path.join(tmp, 'share-args.txt');
      fs.mkdirSync(fakeShareDir, { recursive: true });
      fs.writeFileSync(path.join(fakeShareDir, 'termux-share'), nodeStub(shareLog), { mode: 0o755 });
      const shareRes = shareFileOnAndroid(zipOut, {
        env: { ...androidEnvBase, PATH: fakeShareDir }
      });
      assert.equal(shareRes.shared, true);
      assert.equal(shareRes.method, 'termux-share');
      assert.deepEqual(fs.readFileSync(shareLog, 'utf8').trim().split('\n'), ['-a', 'send', '-c', 'application/zip', '-t', 'diag-test.zip', zipOut]);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('TUI spinner, number prompt validation, and RTK progress formatting', async () => {
  assert.match(formatRtkProgress('fetching').message, /Checking latest RTK/);
  assert.deepEqual(formatRtkProgress('release:dev-123:rtk.zip'), { message: 'Found RTK dev-123', detail: 'rtk.zip' });
  assert.match(formatRtkProgress('downloading').message, /Downloading/);
  assert.match(formatRtkProgress('verifying').message, /SHA-256/);
  assert.match(formatRtkProgress('extracting').message, /Extracting/);
  assert.match(formatRtkProgress('testing').message, /Smoke-testing/);
  assert.match(formatRtkProgress('installing').message, /Installing/);

  // Spinner draws frames, accepts live updates, and always clears its timer
  const tui = new TuiScreen();
  const drawn = [];
  tui.active = true;
  tui.draw = (content) => drawn.push(stripAnsi(content));

  const out = await tui.withSpinner({
    headerFn: () => 'HEADER',
    title: 'RTK Installer',
    message: 'Starting…',
    task: async (update) => {
      update('Downloading…', 'rtk-win.zip');
      await new Promise((r) => setTimeout(r, 30));
      return 'done';
    }
  });
  assert.equal(out, 'done');
  assert.equal(tui._spinnerTimer, null);
  assert.ok(drawn.some((s) => s.includes('Starting…')));
  assert.ok(drawn.some((s) => s.includes('Downloading…') && s.includes('rtk-win.zip')));

  // Spinner cleans up timer when task throws
  await assert.rejects(() =>
    tui.withSpinner({
      headerFn: () => 'HEADER',
      title: 'Fail',
      message: 'Boom',
      task: async () => { throw new Error('expected'); }
    })
  );
  assert.equal(tui._spinnerTimer, null);

  // promptNumber validates range, supports backspace/digits/enter/escape
  const keys = ['\x7f', '\x7f', '9', '9', '9', 'enter', '\x7f', '\x7f', '\x7f', '7', '5', 'enter'];
  tui.readKey = async () => keys.shift() ?? 'escape';
  const val = await tui.promptNumber({
    headerFn: () => 'HEADER',
    prompt: 'Max cached files',
    current: 30,
    min: 1,
    max: 500,
    unit: 'files'
  });
  assert.equal(val, 75);
  assert.ok(drawn.some((s) => s.includes('between 1 and 500')));

  tui.readKey = async () => 'escape';
  const cancelled = await tui.promptNumber({
    headerFn: () => 'HEADER',
    prompt: 'Max cached files',
    current: 30,
    min: 1,
    max: 500
  });
  assert.equal(cancelled, null);
});

test('Output budget helpers: specs, clamping, per-host isolation, reset, and save/load round-trip', () => {
  const agyCharSpec = getBudgetSpec('agy', 'maxChars', 9200);
  assert.equal(agyCharSpec.defaultVal, 9200);
  assert.equal(agyCharSpec.min, 1000);
  assert.equal(agyCharSpec.max, 500000);
  assert.ok(agyCharSpec.presets.includes(9200));

  const cliLineSpec = getBudgetSpec('cli', 'maxLines', 400);
  assert.equal(cliLineSpec.defaultVal, 400);
  assert.equal(cliLineSpec.min, 20);
  assert.equal(cliLineSpec.max, 20000);
  assert.ok(cliLineSpec.presets.includes(400));

  const cfg = structuredClone(DEFAULT_CONFIG);
  setTargetBudget(cfg, 'agy', { maxChars: 12000, maxLines: 10 });
  assert.equal(cfg.hosts.agy.budgets.maxChars, 12000);
  assert.equal(cfg.hosts.agy.budgets.maxLines, 20);
  assert.equal(cfg.budgets.maxChars, DEFAULT_CONFIG.budgets.maxChars);

  setTargetBudget(cfg, 'cli', { maxChars: 9999999 });
  assert.equal(cfg.budgets.maxChars, 500000);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-budget-tui-'));
  try {
    const env = { ...process.env, OUTFOLD_HOME: path.join(tmp, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg') };
    saveGlobalConfig(cfg, { env });
    const loadedAgy = loadConfig({ host: 'agy', env });
    assert.equal(loadedAgy.budgets.maxChars, 12000);
    assert.equal(loadedAgy.budgets.maxLines, 20);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  setTargetBudget(cfg, 'agy', null);
  assert.deepEqual(cfg.hosts.agy.budgets, DEFAULT_CONFIG.hosts.agy.budgets);
});

test('Optional detailed decision log: off by default, anonymized shape, CLI toggle, and diag ZIP inclusion', () => {
  const shape = computeOutputShape('\x1b[32mPASS\x1b[0m\nline A\nline A\nline B\n');
  assert.equal(shape.lines, 5);
  assert.equal(shape.ansi, true);
  assert.equal(shape.json, false);
  assert.equal(shape.dupPct, 25);

  const jsonShape = computeOutputShape('{"ok":true,"items":[1,2,3]}\n');
  assert.equal(jsonShape.json, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-dbglog-'));
  try {
    const env = {
      ...process.env,
      OUTFOLD_HOME: path.join(tmp, 'home'),
      OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg'),
      OUTFOLD_RTK: '0'
    };

    // Disabled by default: writes nothing
    const defCfg = loadConfig({ env });
    assert.equal(defCfg.debugLog.enabled, false);
    assert.equal(recordDebugEvent({ host: 'agy', action: 'compressed', cmd: 'git status' }, defCfg, env), false);
    assert.equal(getDebugLogStats(env).entries, 0);

    // Enable via cmdDebugLog('on')
    const onRes = cmdDebugLog({ action: 'on', env });
    assert.equal(onRes.cfg.debugLog.enabled, true);
    const enabledCfg = loadConfig({ env });
    assert.equal(enabledCfg.debugLog.enabled, true);

    // Pre-tool passthrough + wrapped decision recording without leaking secrets/paths
    const pt = buildWrappedCommand('cd /private/kids_db_2026', { host: 'agy', env, config: enabledCfg });
    assert.equal(pt.mode, 'passthrough');
    const wr = buildWrappedCommand('psql -c "SELECT full_name FROM students_2026"', { host: 'agy', env, config: enabledCfg });
    assert.ok(wr.rewritten);

    // Record an exec event with private output text -> only numeric shape stored
    recordDebugEvent({
      host: 'agy', phase: 'exec', tool: 'shell', mode: 'smart',
      cmd: 'psql -d children_prod --password=SUPER_SECRET_PASS',
      action: 'unchanged', reason: 'no-rule-matched',
      rawChars: 240, outChars: 240, savedChars: 0, durationMs: 3.4,
      rawText: 'Ivanov Ivan 2014-05-01\nPetrov Petr 2015-03-11\nIvanov Ivan 2014-05-01\n'
    }, enabledCfg, env);

    const events = readDebugEvents(20, env);
    assert.equal(events.length, 3);
    assert.equal(events[0].action, 'passthrough');
    assert.equal(events[1].action, 'wrapped');
    assert.equal(events[2].bucket, 'psql');
    assert.equal(events[2].shape.dupPct, 33);

    const rawLog = fs.readFileSync(getDebugLogStats(env).file, 'utf8');
    for (const secret of ['kids_db_2026', 'students_2026', 'children_prod', 'SUPER_SECRET_PASS', 'Ivanov', 'Petrov']) {
      assert.equal(rawLog.includes(secret), false, `secret leaked in debug.jsonl: ${secret}`);
    }

    // Formatted view includes bucket and reason
    const lines = formatDebugLogLines(events, getDebugLogStats(env), enabledCfg).map(stripAnsi).join('\n');
    assert.match(lines, /Detailed decision log:\s+on/);
    assert.match(lines, /no-rule-matched/);

    // Included in diag ZIP & JSON with full privacy
    const zipPath = path.join(tmp, 'with-debug.zip');
    const exp = cmdDiagExport({ outFile: zipPath, share: false, env, cwd: tmp });
    assert.equal(exp.debugEvents, 3);
    const extracted = extractZipEntries(fs.readFileSync(zipPath));
    assert.equal(extracted.has('README.txt'), false);
    assert.ok(extracted.has('debug-anonymized.jsonl'));
    for (const content of extracted.values()) {
      assert.equal(content.includes('SUPER_SECRET_PASS'), false);
      assert.equal(content.includes('Ivanov'), false);
    }

    // CLI status JSON + clear + off
    const cliStatus = JSON.parse(
      execFileSync(process.execPath, [path.resolve('bin/outfold.mjs'), 'logs', 'status', '--json'], { env, encoding: 'utf8' })
    );
    assert.equal(cliStatus.enabled, true);
    assert.equal(cliStatus.entries, 3);

    const cleared = clearDebugLog(env);
    assert.equal(cleared.removed, true);
    assert.equal(getDebugLogStats(env).entries, 0);

    const offRes = cmdDebugLog({ action: 'off', env });
    assert.equal(offRes.cfg.debugLog.enabled, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
