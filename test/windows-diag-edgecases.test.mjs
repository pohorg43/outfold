import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { filterText, selectText } from '../src/adapters/post-filter.mjs';
import { cmdDiagExport } from '../src/cli/commands.mjs';
import { summarizeDiagnostics } from '../src/cli/diag-export.mjs';
import { loadConfig } from '../src/config/loader.mjs';
import { createEngine } from '../src/core/engine.mjs';
import { canWrapShell, commandSpec, explainWrapShellFailure } from '../src/core/shells.mjs';
import { countTokensMetrics } from '../src/metrics/tokenizer.mjs';
import { detectAlreadyFiltered, explainAlreadyFiltered } from '../src/policy/foreign-filters.mjs';
import { stripLeadingEnv } from '../src/policy/shell-policy.mjs';
import { recordDebugEvent } from '../src/storage/debug-log.mjs';
import { describeCommandBucket, recordStat, sanitizeBucketLabel } from '../src/storage/stats-store.mjs';

test('Privacy Shield runs before protected-layout, already-filtered, preserveJson, and post-filter foreign markers', () => {
  const cfg = loadConfig({ env: {} });
  cfg.privacy = { secrets: true, credentialFiles: false, promptInjection: true };
  cfg.rules = { ...cfg.rules, enabled: [...(cfg.rules?.enabled || []), 'prompt-injection-warn'] };
  const engine = createEngine(cfg);

  const secret = 'sk-proj-1234567890abcdefghijklmnopqrstuvwx';
  const ghp = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz12';

  // 1. Fenced code block (`protected-layout`) must still redact secrets
  const fenced = `Log snippet:\n\`\`\`bash\nexport OPENAI_API_KEY=${secret}\n\`\`\`\n`;
  const rFenced = engine.process(fenced, { cmd: 'mcp_search', tool: 'mcp_search' });
  assert.equal(rFenced.changed, true);
  assert.equal(rFenced.reason, 'privacy-shield');
  assert.equal(rFenced.detail, 'fenced-code');
  assert.equal(rFenced.text.includes(secret), false);
  assert.ok(rFenced.rules.includes('secret-redact'));

  // 2a. Non-trailing foreign spill (`already-filtered`) must still redact secrets without refolding layout
  const topSpill = `Full output saved: /tmp/spill-0.txt\nLine 1        padded\nTOKEN=${ghp}\n`;
  const rTopSpill = engine.process(topSpill, { cmd: 'mcp_agy-fast_fast_batch_search', tool: 'mcp_agy-fast_fast_batch_search' });
  assert.equal(rTopSpill.changed, true);
  assert.equal(rTopSpill.reason, 'privacy-shield');
  assert.equal(rTopSpill.detail, 'agy-spill');
  assert.equal(rTopSpill.text.includes(ghp), false);
  assert.ok(rTopSpill.text.includes('Line 1        padded'), 'must not refold col-padding on non-trailing spill');

  // 2b. Trailing bracketed agy-fast spill footer redacts secrets AND compresses preview body while keeping footer intact
  const spillFooter = '... [Full output saved: /tmp/spill-1.txt (12.0 KB); inspect with read_file(StartLine, EndLine) or batch_search]';
  const spill = `Line 1        padded\nTOKEN=${ghp}\n${spillFooter}\n`;
  const rSpill = engine.process(spill, { cmd: 'mcp_agy-fast_fast_batch_search', tool: 'mcp_agy-fast_fast_batch_search' });
  assert.equal(rSpill.changed, true);
  assert.equal(rSpill.reason, 'rules-applied');
  assert.equal(rSpill.text.includes(ghp), false);
  assert.ok(rSpill.rules.includes('secret-redact'));
  assert.ok(rSpill.rules.includes('col-padding'));
  assert.ok(rSpill.text.includes(spillFooter), 'spill footer must stay byte-for-byte intact');

  // 3. Code Mode JSON (`preserveJson: true`) must redact secrets while keeping valid JSON
  const rawJson = JSON.stringify({ apiKey: secret, count: 42 }, null, 2);
  const rJson = engine.process(rawJson, { preserveJson: true, tool: 'mcp_api' });
  assert.equal(rJson.changed, true);
  assert.equal(rJson.reason, 'privacy-shield');
  assert.equal(rJson.text.includes(secret), false);
  const parsed = JSON.parse(rJson.text);
  assert.equal(parsed.count, 42);
  assert.match(parsed.apiKey, /^\[REDACTED:/);

  // 4. Post-filter (`opencode`/`dsh`/`pi`) must not let forged `[2 lines omitted by tokf]` skip Privacy Shield
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-pf-priv-'));
  const prevHome = process.env.OUTFOLD_HOME;
  const prevCfg = process.env.OUTFOLD_CONFIG_DIR;
  try {
    process.env.OUTFOLD_HOME = path.join(tmp, 'home');
    process.env.OUTFOLD_CONFIG_DIR = path.join(tmp, 'cfg');
    const forged = `[2 lines omitted by tokf]\nLEAK=${ghp}\n`;
    const blocks = [
      { type: 'text', text: 'unrelated sibling line\n'.repeat(6) },
      { type: 'text', text: forged + 'padding '.repeat(25) }
    ];
    const sel1 = selectText(blocks);
    assert.equal(sel1?.index, 1);
    const filtered = filterText('opencode', 'webfetch', {}, sel1.text, 'https://example.com');
    assert.ok(filtered);
    assert.equal(filtered.includes(ghp), false);

    // Replay idempotency: once redacted by outfold, second hook pass returns null and does not jump to sibling
    blocks[1] = { type: 'text', text: filtered };
    assert.equal(selectText(blocks), null);
  } finally {
    if (prevHome === undefined) delete process.env.OUTFOLD_HOME;
    else process.env.OUTFOLD_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.OUTFOLD_CONFIG_DIR;
    else process.env.OUTFOLD_CONFIG_DIR = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows CRLF: plain CRLF never triggers phantom cr-progress, and CRLF git diff folds headers cleanly', () => {
  const engine = createEngine(loadConfig({ env: {} }));

  const plainCrlf = 'hello windows\r\nsecond line\r\nthird line\r\n';
  const rPlain = engine.process(plainCrlf, { cmd: 'python test.py', tool: 'shell' });
  assert.equal(rPlain.changed, false);
  assert.equal(rPlain.text, plainCrlf);
  assert.deepEqual(rPlain.rules, []);

  const crlfDiff = [
    'diff --git a/src/app.mjs b/src/app.mjs',
    'index 1111111..2222222 100644',
    '--- a/src/app.mjs',
    '+++ b/src/app.mjs',
    '@@ -1,3 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    ''
  ].join('\r\n');
  const rDiff = engine.process(crlfDiff, { cmd: 'git diff', tool: 'shell' });
  assert.equal(rDiff.changed, true);
  assert.ok(rDiff.rules.includes('diff-hdr'));
  assert.ok(rDiff.text.includes('-const b = 2;\n+const b = 3;'));
});

test('BPE token guard prevents char-shrinking token expansion in prefix-group, csv-dict, and val-dict', () => {
  const engine = createEngine(loadConfig({ env: {} }));

  const cases = [
    [
      'prefix-group pure 16-space indentation blocks',
      Array.from({ length: 5 }, (_, b) => `Section ${b}\n` + Array.from({ length: 16 }, (_, i) => `                sub_${b}_${i} ok`).join('\n')).join('\n')
    ],
    [
      'prefix-group 20-space lines',
      Array.from({ length: 80 }, (_, i) => `                    check_${i} passed`).join('\n')
    ],
    [
      'csv-dict 2-subword kebab cells',
      Array.from({ length: 30 }, (_, i) => `${i},production-cluster,application-service,healthy-status`).join('\n')
    ],
    [
      'val-dict 2-subword quoted identifier',
      Array.from({ length: 25 }, (_, i) => `id=${i} type="authentication_provider"`).join('\n')
    ]
  ];

  for (const [label, raw] of cases) {
    const res = engine.process(raw);
    if (res.changed) {
      const tok = countTokensMetrics(raw, res.text);
      assert.ok(tok.savedTokens >= 0, `${label} expanded BPE tokens by ${-tok.savedTokens} (rules=${res.rules})`);
    }
  }

  // Positive control: substantive prefix still compresses both chars and BPE tokens
  const goodPrefix = Array.from({ length: 30 }, (_, i) => `2026-12-25T10:00:00Z [worker-pool-main] task_${i} done`).join('\n');
  const rGood = engine.process(goodPrefix);
  assert.ok(rGood.rules.includes('prefix-group'));
  const mGood = countTokensMetrics(goodPrefix, rGood.text);
  assert.ok(mGood.savedTokens > 40, `expected strong token savings, got ${mGood.savedTokens}`);
});

test('Windows PowerShell routing, PS_SYNTAX flag boundaries, and NativeCommandError exit-code guard', () => {
  const winPs = { isWin: true, outerShell: 'powershell', env: { Path: '' } };
  for (const cmd of [
    'git fetch; Write-Output "done"',
    '$env:FOO = "1"; git status',
    'Get-ChildItem src | Where-Object { $_.Length -gt 0 }',
    'Start-Process node -ArgumentList "srv.js"; Start-Sleep -Seconds 1'
  ]) {
    assert.equal(canWrapShell(cmd, winPs), true, `expected PowerShell wrapping for: ${cmd}`);
  }
  assert.equal(explainWrapShellFailure('git status && git log', winPs), 'ps-and-or-no-pwsh');
  assert.equal(explainWrapShellFailure('Write-Output hi', { isWin: true, env: { Path: '' } }), 'unknown-win-ps-syntax');

  // POSIX/CLI flags like `--get-all`, `--write-out`, `--out-dir`, `--set-upstream` must NOT match PS_SYNTAX
  for (const posixCmd of [
    'git config --get-all remote.origin.url',
    'curl --write-out "status_ok" https://example.com',
    'tsc --out-dir dist',
    'git push --set-upstream origin main'
  ]) {
    assert.equal(canWrapShell(posixCmd, { isWin: true, env: { Path: '' } }), true, `CLI flag falsely matched PS_SYNTAX: ${posixCmd}`);
  }

  // PowerShell wrapper script handles PS 5.1 NativeCommandError when LASTEXITCODE == 0
  const spec = commandSpec('git fetch 2>&1', { isWin: true, windowsShell: 'powershell', env: {} });
  const psScript = Buffer.from(spec.args.at(-1), 'base64').toString('utf16le');
  assert.match(psScript, /\$Error\.Clear\(\)/);
  assert.match(psScript, /\$global:LASTEXITCODE = \$null/);
  assert.match(psScript, /NativeCommandError\*/);
});

test('PowerShell bucket sanitization & diagnostics debugSummary remove variable leaks while preserving verbs', () => {
  assert.equal(
    describeCommandBucket('$env:sovenok_keep_sessions_on_start = "1"; Start-Process python -ArgumentList "app.py"'),
    'start-process'
  );
  assert.equal(
    describeCommandBucket('$env:sovenok_privkey_path = "C:\\keys\\k.pem"; Get-ChildItem'),
    'get-childitem'
  );
  assert.equal(
    describeCommandBucket('$hubprocs = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "node.exe" }'),
    'get-ciminstance + where-object'
  );
  assert.equal(describeCommandBucket('$hubprocs | Where-Object { $_.Id -gt 0 }'), 'where-object');
  assert.equal(describeCommandBucket('$oldfiles | ForEach-Object { Remove-Item $_ }'), 'foreach-object');
  assert.equal(describeCommandBucket('Start-Sleep -Seconds 2; $h5006.ExitCode'), 'start-sleep');
  assert.equal(describeCommandBucket('$code = 0; Write-Output $code'), 'write-output');
  assert.equal(describeCommandBucket("@'\nprint(123)\n'@ | python -"), 'python');
  assert.equal(describeCommandBucket('& "C:\\Program Files\\Python312\\python.exe" -m pytest'), 'python');
  assert.equal(stripLeadingEnv('$env:FOO="bar"; Set-Location "C:\\repo"; git status'), 'git status');

  // Historical debug_events sanitization + debugSummary computation
  assert.equal(sanitizeBucketLabel('$env:secret_proj + start-process'), 'start-process');
  assert.equal(sanitizeBucketLabel('$hubprocs + where-object'), 'where-object');
  assert.equal(sanitizeBucketLabel('$env:only_secret'), '(ps-env)');
  assert.equal(sanitizeBucketLabel('$local_only'), '(ps-var)');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-diag-ps-'));
  try {
    const env = {
      ...process.env,
      OUTFOLD_HOME: path.join(tmp, 'home'),
      OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg'),
      OUTFOLD_SYNC_TOKENIZER: '1'
    };
    const cfg = loadConfig({ env });
    cfg.debugLog = { enabled: true, maxKb: 256 };
    recordDebugEvent({
      host: 'agy', phase: 'pre-tool', tool: 'shell', mode: 'smart',
      cmd: '$env:internal_proj_var = "1"; Start-Process app',
      action: 'wrapped', reason: 'wrapped'
    }, cfg, env);
    recordDebugEvent({
      host: 'agy', phase: 'post-tool', tool: 'mcp_agy-fast_fast_batch_search', mode: 'smart',
      cmd: 'mcp_agy-fast_fast_batch_search',
      action: 'unchanged', reason: 'already-filtered', detail: 'agy-spill',
      rawChars: 8000, outChars: 8000, savedChars: 0, durationMs: 2
    }, cfg, env);
    recordStat({
      host: 'agy', mode: 'smart', tool: 'shell',
      rawChars: 600, outChars: 300, savedChars: 300,
      rules: ['repeat-lines'], cmd: '$env:internal_proj_var = "1"; python run.py',
      rawText: 'line\n'.repeat(120), cleanedText: 'line\n'.repeat(60)
    }, env);

    const outJson = path.join(tmp, 'diag.json');
    cmdDiagExport({ outFile: outJson, format: 'json', share: false, env, cwd: tmp });
    const rawExport = fs.readFileSync(outJson, 'utf8');
    assert.equal(rawExport.includes('internal_proj_var'), false);
    const parsed = JSON.parse(rawExport);
    assert.equal(parsed.debugSummary.shellPreTool.total, 1);
    assert.equal(parsed.debugSummary.shellPreTool.wrapPct, 100);
    assert.equal(parsed.debugSummary.postAndExec.byReason['already-filtered:agy-spill'], 1);
    assert.equal(parsed.debugSummary.tokenStatus.exact, 1);
    assert.equal(parsed.debugSummary.tokenExpandedRows, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POSIX quoted-space env assignments, line continuations, OpenCode umask prologues, and oversized compound diffs', () => {
  // 1. Quoted path with spaces on its own line must never backtrack into `|\S+` and leak `.zip` filename
  const multiLineZip = [
    'SRC="/storage/emulated/0/Android/data/com.exteragram.messenger/files/exteraGram/exteraGram Files/nlsound_report_20261223_202506.zip"',
    'DST="/tmp/scratch/diag"',
    'mkdir -p "$DST"',
    'if [ -r "$SRC" ]; then cp "$SRC" "$DST/bundle.zip"; fi',
    'unzip -o "$DST/bundle.zip" -d "$DST/extracted"'
  ].join('\n');
  const zipBucket = describeCommandBucket(multiLineZip);
  assert.equal(zipBucket.includes('nlsound'), false, `leaked zip filename: ${zipBucket}`);
  assert.equal(zipBucket.includes('exteragram'), false, `leaked dir name: ${zipBucket}`);
  assert.equal(zipBucket, 'if + unzip');

  // 2. OpenCode `umask 077\n...` prologue & bash `\<newline>` continuations
  assert.equal(describeCommandBucket('umask 077\nsed -n "1,80p" src/core/engine.mjs'), 'sed');
  assert.equal(
    describeCommandBucket('clang \\\n  -fno-unwind-tables \\\n  -O2 main.c && git status'),
    'clang + git status'
  );
  assert.equal(
    describeCommandBucket('for cmd in \\\n  "a" \\\n  "b"\ndo\n  rtk rewrite -- "$cmd"\ndone'),
    'rewrite'
  );
  assert.equal(sanitizeBucketLabel('nlsound_report_20261223_202506.zip + if'), 'if');
  assert.equal(sanitizeBucketLabel('\\ + git add'), 'git add');
  assert.equal(sanitizeBucketLabel('clang + -fno-unwind-tables'), 'clang');

  // 3. Empty output returns `reason: "empty"` instead of `""`
  const engine = createEngine({ ...loadConfig({ env: {} }), budgets: { maxChars: 2500, maxLines: 60 } });
  const emptyRes = engine.process('');
  assert.equal(emptyRes.reason, 'empty');

  // 4. Oversized compound output (`logs + middle diff + logs` > maxChars) preserves compressed logs
  //    and exact diff hunks instead of rolling back to 0% `diff-hunk-mutated`
  const compoundBig = [
    ...Array.from({ length: 80 }, () => '2026-12-25T10:00:00Z INFO build step compiling target module ok'),
    'diff --git a/src/foo.js b/src/foo.js',
    'index 1111111..2222222 100644',
    '--- a/src/foo.js',
    '+++ b/src/foo.js',
    '@@ -10,3 +10,3 @@',
    ' const keep = true;',
    '-const oldVal = 1;',
    '+const newVal = 2;',
    ...Array.from({ length: 80 }, () => '2026-12-25T10:00:01Z INFO post-check verifying bundle checksum ok')
  ].join('\n') + '\n';
  assert.ok(compoundBig.length > 8000);
  const rComp = engine.process(compoundBig, { cmd: 'su', tool: 'shell' });
  assert.equal(rComp.changed, true, `expected compression instead of ${rComp.reason}`);
  assert.ok(rComp.savedChars > 4000, `expected >4000 savedChars, got ${rComp.savedChars}`);
  assert.ok(rComp.text.includes('@@ -10,3 +10,3 @@\n const keep = true;\n-const oldVal = 1;\n+const newVal = 2;'));
});

test('v1.11.0 compression & privacy fixes: search layout bypass, oversized protected-layout budget fold, path-prefix BPE guard, and .NET bucket sanitization', () => {
  const cfg = { ...loadConfig({ env: {} }), budgets: { maxChars: 9200, maxLines: 220 } };
  let savedRawCount = 0;
  const engine = createEngine(cfg, {
    saveRaw: () => {
      savedRawCount++;
      return { path: '/tmp/raw-mock.zst', id: 'raw-mock', compressed: true, truncated: false, savedBytes: 100, totalBytes: 100 };
    }
  });

  // 1. Search output (`batch_search` / `## Query 1 [text]`) containing unpaired backticks & fenced code still compresses
  const searchWithTicks = [
    '## Query 1 [text] template',
    ...Array.from({ length: 18 }, (_, i) => `packages/core/src/components/editor/file${i}.ts:${i + 1}: const msg = \`unpaired template ${i}`),
    'docs/guide.md:10: ```ts',
    'docs/guide.md:11: const x = 1;',
    'docs/guide.md:12: ```'
  ].join('\n') + '\n';
  const rSearch = engine.process(searchWithTicks, { cmd: 'mcp_agy-fast_fast_batch_search', tool: 'mcp_agy-fast_fast_batch_search' });
  assert.equal(rSearch.changed, true, `expected search output to compress, got ${rSearch.reason}:${rSearch.detail || ''}`);
  assert.notEqual(rSearch.reason, 'protected-layout');

  // 2. Oversized non-source output (>9200 chars) containing ``` gets budget-folded with raw recall; source reads stay verbatim
  const bigFencedScript = [
    '=== report start ===',
    '```markdown',
    ...Array.from({ length: 260 }, (_, i) => `section-${i}: payload=${'x'.repeat(60)}`),
    '```',
    '=== report end ==='
  ].join('\n') + '\n';
  assert.ok(bigFencedScript.length > 9200);
  const rScript = engine.process(bigFencedScript, { cmd: 'foreach + try', tool: 'shell' });
  assert.equal(rScript.changed, true);
  assert.equal(rScript.reason, 'budget-folded');
  assert.ok(rScript.rules.includes('head-tail-fold'));
  assert.equal(rScript.rawPath, '/tmp/raw-mock.zst');
  assert.ok(savedRawCount >= 1);
  assert.ok(rScript.outChars < bigFencedScript.length * 0.65);

  const rSource = engine.process(bigFencedScript, { cmd: 'cat example.js', tool: 'shell' });
  assert.equal(rSource.changed, false);
  assert.equal(rSource.reason, 'protected-layout');

  // 3. `path-prefix` BPE guard prevents token expansion on short 3-segment paths repeated 4-6x
  const shortPaths = [
    'src/app/core/alpha.ts',
    'src/app/core/beta.ts',
    'src/app/core/gamma.ts',
    'src/app/core/delta.ts',
    'src/app/core/epsilon.ts'
  ].join('\n') + '\n';
  const rShortPaths = engine.process(shortPaths, { cmd: 'git diff --name-only', tool: 'shell' });
  const mShort = countTokensMetrics(shortPaths, rShortPaths.text);
  assert.ok(mShort.savedTokens >= 0, `path-prefix expanded BPE tokens by ${-mShort.savedTokens}\n${rShortPaths.text}`);

  // Genuinely long deep paths still fold cleanly and save BPE tokens
  const longPaths = Array.from(
    { length: 8 },
    (_, i) => `/workspace/company/monorepo/packages/backend/services/billing/src/handlers/file_${i}.ts`
  ).join('\n') + '\n';
  const rLongPaths = engine.process(longPaths, { cmd: 'find . -name "*.ts"', tool: 'shell' });
  assert.ok(rLongPaths.rules.includes('path-prefix') || rLongPaths.rules.includes('path-tree'));
  assert.ok(countTokensMetrics(longPaths, rLongPaths.text).savedTokens > 0);

  // Embedded short repeated paths inside mixed text (triggers `path-prefix` directly, not `path-tree`)
  const mixedShortPaths = [
    'checked C:\\Users\\dev\\app\\alpha.ts ok',
    'checked C:\\Users\\dev\\app\\beta.ts ok',
    'checked C:\\Users\\dev\\app\\gamma.ts ok',
    'checked C:\\Users\\dev\\app\\delta.ts ok'
  ].join('\n') + '\n';
  const rMixedShort = engine.process(mixedShortPaths, { cmd: 'python check.py', tool: 'shell' });
  assert.ok(countTokensMetrics(mixedShortPaths, rMixedShort.text).savedTokens >= 0);

  // 4. PowerShell static .NET method calls strip `($var,` arguments from diagnostic buckets
  const cleanedBucket = sanitizeBucketLabel('get-content + [system.io.file]::writealltext($tmp,');
  assert.equal(cleanedBucket.includes('$'), false, `leaked PowerShell var: ${cleanedBucket}`);
  assert.equal(cleanedBucket.includes('('), false, `leaked call args: ${cleanedBucket}`);
  const descBucket = describeCommandBucket('Get-Content a.txt; [System.IO.File]::WriteAllText($tmp, $body)');
  assert.equal(descBucket.includes('$'), false, `leaked PowerShell var in describeCommandBucket: ${descBucket}`);
});

test('v1.11.1 fixes: heredoc bucket, rtk recall body compression, and git progress/rebase CR folding', () => {
  // 1. Closed heredoc body lines never pollute command buckets
  assert.equal(describeCommandBucket("python3 - <<'PY'\nimport os\nop_odm = 1\nPY"), 'python3');

  // 2. Trailing `[full output: rtk recall <id>]` footer compresses body in smart mode & keeps footer verbatim
  const cfg = loadConfig({ env: {} });
  cfg.privacy = { secrets: true, credentialFiles: false, promptInjection: false };
  const engine = createEngine(cfg);
  const rtkFooter = '[full output: rtk recall 7c7e9ff04eca5569]';
  const ghp = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz12';
  const rtkOut = `Line 1        padded\nLine 2        padded\nTOKEN=${ghp}\n${rtkFooter}\n`;
  assert.equal(explainAlreadyFiltered(rtkOut), 'rtk-recall');
  assert.equal(detectAlreadyFiltered(rtkOut), 'foreign-spill');
  const rSmart = engine.process(rtkOut, { cmd: 'gradlew test', tool: 'shell' });
  assert.equal(rSmart.changed, true);
  assert.equal(rSmart.rawPath, '');
  assert.ok(rSmart.rules.includes('col-padding'));
  assert.ok(rSmart.rules.includes('secret-redact'));
  assert.equal(rSmart.text.includes(ghp), false);
  assert.ok(rSmart.text.includes(rtkFooter));
  const rReplay = engine.process(rSmart.text, { cmd: 'gradlew test', tool: 'shell' });
  assert.equal(rReplay.changed, false);
  const rLoss = engine.process(rtkOut, { mode: 'lossless', cmd: 'gradlew test', tool: 'shell' });
  assert.equal(rLoss.rules.includes('col-padding'), false);
  assert.ok(rLoss.text.includes('Line 1        padded'));

  // 3. Git Updating files & Rebasing CR frames fold cleanly and preserve downstream compression
  const upd = 'Updating files:  16% (1/6)\rUpdating files: 100% (6/6)\rUpdating files: 100% (6/6), done.\n';
  const rUpd = engine.process(upd, { cmd: 'git clone repo', tool: 'shell' });
  assert.equal(rUpd.changed, true);
  assert.deepEqual(rUpd.rules, ['cr-progress']);
  assert.equal(rUpd.text, 'Updating files: 100% (6/6), done.\n');

  const reb = 'Rebasing (1/1)\rAuto-merging app/Main.kt\n' +
    Array.from({ length: 6 }, (_, i) => `pkg/core/src/main/java/app/File${i}.kt`).join('\n') + '\n';
  const rReb = engine.process(reb, { cmd: 'git rebase origin/main', tool: 'shell' });
  assert.equal(rReb.changed, true);
  assert.ok(rReb.rules.includes('cr-progress'));
  assert.ok(rReb.text.startsWith('Auto-merging app/Main.kt\n'));

  const reb2 = 'Rebasing (1/2)\rRebasing (2/2)\rSuccessfully rebased and updated refs/heads/main.\n';
  const rReb2 = engine.process(reb2, { cmd: 'git rebase', tool: 'shell' });
  assert.equal(rReb2.text, 'Successfully rebased and updated refs/heads/main.\n');

  for (const bad of [
    'Rebasing (1/2)\rERROR: conflict\rRebasing (2/2)\n',
    'Rebasing (2/3)\rRebasing (1/3)\rAuto-merging a.kt\n'
  ]) {
    const rBad = engine.process(bad, { cmd: 'git rebase', tool: 'shell' });
    assert.equal(rBad.changed, false, bad);
    assert.equal(rBad.text, bad);
  }
});

test('val-dict BPE guard skips repeated-punctuation divider literals while folding multi-word literals', () => {
  const engine = createEngine(loadConfig({ env: {} }));
  const dividerRun = [
    '3131- echo "=========================================================="',
    '3132- echo "        OVERRIDIFY COMPREHENSIVE AUDIT REPORT             "',
    '3133- echo "=========================================================="',
    '3134- echo "Date / Time   : Mon"',
    '3140- echo "=========================================================="'
  ].join('\n') + '\n';
  const rDiv = engine.process(dividerRun, { cmd: 'grep -n -A 10 report', tool: 'shell' });
  assert.equal(rDiv.rules.includes('val-dict'), false, `unexpected val-dict: ${rDiv.text}`);
  assert.ok(countTokensMetrics(dividerRun, rDiv.text).savedTokens >= 0);

  const multiWord = Array.from(
    { length: 6 },
    (_, i) => `item_${i}: status="service_temporarily_unavailable_retry_later" code=503`
  ).join('\n') + '\n';
  const rMulti = engine.process(multiWord, { cmd: 'python check.py', tool: 'shell' });
  assert.ok(rMulti.rules.includes('val-dict'), `expected val-dict on repeated multi-word literal: ${rMulti.rules}`);
  assert.ok(countTokensMetrics(multiWord, rMulti.text).savedTokens > 0);
});

