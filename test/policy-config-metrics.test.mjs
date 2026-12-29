import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveGlobalConfig } from '../src/config/loader.mjs';
import { evaluateToolPolicy } from '../src/policy/tool-policy.mjs';
import { classifyShellCommand } from '../src/policy/shell-policy.mjs';
import { detectAlreadyFiltered, isAlreadyWrappedCommand } from '../src/policy/foreign-filters.mjs';
import { agyAdapter } from '../src/adapters/agy/adapter.mjs';
import { claudeAdapter } from '../src/adapters/claude/adapter.mjs';
import { matchRtkCommandEntry, shouldDelegateToRtk, tryRtkRewrite } from '../src/integrations/rtk.mjs';
import { countTokensMetrics } from '../src/metrics/tokenizer.mjs';
import { clearRawCache, containsSensitiveSecrets, describeCommandBucket, getRawCacheStats, queryRawOutput, readTotals, recordStat, recordStatDetached, resolveRawCacheEntry, saveRawOutput } from '../src/storage/index.mjs';

test('Config precedence, Tool/MCP policy, Shell policy, RTK attribution, and Tokenizer/Storage', async (t) => {
  await t.test('config precedence: OUTFOLD_DISABLED=1 > OUTFOLD_MODE > .outfold.json > global > defaults', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-cfg-'));
    try {
      const proj = path.join(tmp, 'proj');
      fs.mkdirSync(proj, { recursive: true });
      const env = { OUTFOLD_HOME: path.join(tmp, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg') };
      saveGlobalConfig({ mode: 'smart', mcpPolicy: 'opt-in' }, { env });
      fs.writeFileSync(path.join(proj, '.outfold.json'), JSON.stringify({ mode: 'lossless', budgets: { maxChars: 12345 } }));

      const cProj = loadConfig({ cwd: proj, env });
      assert.equal(cProj.mode, 'lossless');
      assert.equal(cProj.mcpPolicy, 'opt-in');
      assert.equal(cProj.budgets.maxChars, 12345);

      const cEnv = loadConfig({ cwd: proj, env: { ...env, OUTFOLD_MODE: 'smart' } });
      assert.equal(cEnv.mode, 'smart');

      const cKill = loadConfig({ cwd: proj, env: { ...env, OUTFOLD_MODE: 'smart', OUTFOLD_DISABLED: '1' } });
      assert.equal(cKill.mode, 'off');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await t.test('unified tool-policy protects all file-IO tools and respects mcpPolicy + allow/deny', () => {
    const safeCfg = { mcpPolicy: 'safe', tools: { allow: [], deny: [] } };
    for (const ok of ['bash', 'grep', 'call_mcp_tool', 'mcp_context7_query_docs', 'context7__query_docs']) {
      assert.equal(evaluateToolPolicy({ toolName: ok, config: safeCfg }).allow, true, `${ok} should be allowed`);
    }
    for (const blocked of [
      'read', 'read_file', 'edit_file', 'write_file', 'apply_patch',
      'mcp_filesystem_read_file', 'mcp_agy-fast_fast_read_slices', 'mcp_agy-fast_fast_apply_edits',
      'mcp_agy-fast_fast_quick_outline', 'fs__read_file',
      'serena__find_symbol', 'serena__replace_symbol_body', 'jcodemunch__get_symbol',
      'repomix__pack_codebase', 'context_mode__ctx_search', 'codex_saver__output_slice'
    ]) {
      assert.equal(evaluateToolPolicy({ toolName: blocked, config: safeCfg }).allow, false, `${blocked} must be immutable`);
    }
    assert.equal(evaluateToolPolicy({ toolName: 'call_mcp_tool', innerToolName: 'read_file', config: safeCfg }).allow, false);
    assert.equal(evaluateToolPolicy({ toolName: 'call_mcp_tool', innerToolName: 'find_symbol', config: safeCfg }).allow, false);
    assert.equal(evaluateToolPolicy({ toolName: 'call_mcp_tool', innerToolName: 'query-docs', config: safeCfg }).allow, true);

    const optInCfg = { mcpPolicy: 'opt-in', tools: { allow: ['mcp_context7_*'], deny: [] } };
    assert.equal(evaluateToolPolicy({ toolName: 'mcp_context7_query_docs', config: optInCfg }).allow, true);
    assert.equal(evaluateToolPolicy({ toolName: 'mcp_other_tool', config: optInCfg }).allow, false);
  });

  await t.test('universal shell-policy wraps arbitrary CLIs (incl. multiline set -e scripts) and skips streaming/REPL/redirects/already-wrapped', () => {
    for (const cmd of ['flutter test', 'just build', 'cargo test --workspace', 'find src -name "*.ts"', 'set -e\ncd /tmp\nnpm test', 'echo "=== 1 ==="\ngit status', "llvm-objdump -d --demangle /vendor/bin/hw/foo 2>&1 | awk '/<main>:/{flag=1} flag{print}' | head -n 140", 'python3 -c "print(a > b)"', "grep 'foo->bar' file.c 2>/dev/null"]) {
      assert.equal(classifyShellCommand(cmd).wrap, true, `${cmd} should wrap`);
    }
    for (const skip of ['tail -f app.log', 'kubectl logs -f pod', 'adb logcat', 'python3', 'nohup node srv.js &', 'echo hi > out.txt', 'cmd 2> err.log', 'cmd >> app.log', 'cmd &> all.log', 'cd /tmp', 'set -e\nmkdir -p /tmp/x\necho ok', 'outfold run -- ls', 'tokf run git status', 'token-saver run -- pytest']) {
      assert.equal(classifyShellCommand(skip).wrap, false, `${skip} should skip`);
    }
    assert.equal(isAlreadyWrappedCommand('token-saver run -- cargo test'), true);
    assert.equal(detectAlreadyFiltered('ok\n[token-saver: compressed 80%]\nrest of output payload'), 'foreign-spill');
    assert.equal(detectAlreadyFiltered('[CCR: ref=abc123] compressed payload text here'), 'foreign-spill');
    assert.equal(detectAlreadyFiltered('[context-mode: indexed 12 chunks] summary text'), 'foreign-spill');
    assert.equal(detectAlreadyFiltered('normal compiler output without any markers here'), null);

    // Doctor conflict detection across sibling Antigravity & Claude hooks
    const tmpDoc = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-doc-'));
    try {
      const pluginsRoot = path.join(tmpDoc, '.gemini', 'config', 'plugins');
      const rtDir = path.join(tmpDoc, '.outfold', 'runtime');
      const state = agyAdapter.detect({ HOME: tmpDoc });
      agyAdapter.install({ runtimeDir: rtDir, version: '1.0.0', state });
      // Benign neighbor (agy-fast) must NOT trigger conflict
      fs.mkdirSync(path.join(pluginsRoot, 'agy-fast'), { recursive: true });
      fs.writeFileSync(path.join(pluginsRoot, 'agy-fast', 'hooks.json'), '{}');
      assert.equal(agyAdapter.doctor({ state: agyAdapter.detect({ HOME: tmpDoc }), runtimeDir: rtDir }).ok, true);
      // Installed delegate passes explicit outerShell (`bash` on POSIX, `powershell` on win32)
      const agyHookSrc = fs.readFileSync(path.join(state.installDir, 'scripts', 'hook.mjs'), 'utf8');
      assert.ok(agyHookSrc.includes("outerShell: process.platform === 'win32' ? 'powershell' : 'bash'"), agyHookSrc);
      // Conflicting neighbor hooking PreToolUse run_command MUST trigger conflict
      fs.mkdirSync(path.join(pluginsRoot, 'Agy-Context-Saver'), { recursive: true });
      fs.writeFileSync(path.join(pluginsRoot, 'Agy-Context-Saver', 'hooks.json'), '{"PreToolUse":[{"matcher":"run_command"}]}');
      const agyDoc = agyAdapter.doctor({ state: agyAdapter.detect({ HOME: tmpDoc }), runtimeDir: rtDir });
      assert.equal(agyDoc.ok, false);
      assert.ok(agyDoc.issues.some((i) => i.includes('Agy-Context-Saver')));

      // Orphan ~/.claude with only CLAUDE.md/RTK.md (e.g. from `rtk init`) must NOT false-detect Claude Code
      const orphanClaudeEnv = { HOME: tmpDoc, OUTFOLD_HOME: path.join(tmpDoc, '.outfold'), PATH: '' };
      fs.mkdirSync(path.join(tmpDoc, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(tmpDoc, '.claude', 'RTK.md'), '# rtk');
      assert.equal(claudeAdapter.detect(orphanClaudeEnv).detected, false);

      // Claude standalone rtk hook warning
      const claudeEnv = { HOME: tmpDoc, OUTFOLD_HOME: path.join(tmpDoc, '.outfold'), PATH: '' };
      const cState = claudeAdapter.detect(claudeEnv);
      claudeAdapter.install({ runtimeDir: rtDir, version: '1.0.1', state: cState });
      assert.equal(claudeAdapter.detect(claudeEnv).detected, true);
      const settings = JSON.parse(fs.readFileSync(cState.settingsFile, 'utf8'));
      settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk-rewrite.sh' }] });
      fs.writeFileSync(cState.settingsFile, JSON.stringify(settings));
      const cDoc = claudeAdapter.doctor({ state: claudeAdapter.detect(claudeEnv) });
      assert.ok(cDoc.issues.some((i) => i.includes('standalone `rtk`')));
    } finally {
      fs.rmSync(tmpDoc, { recursive: true, force: true });
    }
    assert.equal(describeCommandBucket('set -e\ncd ~/outfold && chmod +x bin/outfold.mjs && npm test && node bench.mjs'), 'npm test + node');
    assert.equal(describeCommandBucket('SCR=/tmp/1a8e9b9c-ca79-464b-8cf8\necho "=== HDR ===" && sed -n 1,50p a.kt'), 'sed');
    assert.equal(describeCommandBucket("env -u LD_PRELOAD su -c 'ps -Af | grep audio'"), 'su ps');
    assert.equal(describeCommandBucket('export JAVA_HOME=/jdk && ./gradlew assembleDebug'), 'gradlew');
    assert.equal(describeCommandBucket('git -C /repo log -n 1 -p -S foo'), 'git log');
    assert.equal(describeCommandBucket('gh pr merge 10 --merge'), 'gh pr');
    assert.equal(describeCommandBucket('query text', 'websearch'), 'websearch');
  });

  await t.test('RTK attribution matches fresh quoted paths, handles v1.4+ exit code 3, and bypasses lossy commands', () => {
    const bin = '/opt/my tools/rtk';
    const t0 = Date.parse('2026-12-16T12:00:00.000Z');
    const fresh = { id: 2, timestamp: '2026-12-16T12:00:01.000Z', rtk_cmd: `"${bin}" grep -n foo bar.ts` };
    const stale = { id: 1, timestamp: '2026-12-16T11:59:59.000Z', rtk_cmd: `"${bin}" grep -n foo bar.ts` };
    assert.equal(matchRtkCommandEntry([fresh, stale], t0, `"${bin}" grep -n foo bar.ts`, bin), fresh);
    assert.equal(matchRtkCommandEntry([stale], t0, `"${bin}" grep -n foo bar.ts`, bin), null);
    assert.equal(matchRtkCommandEntry([fresh, { ...fresh, id: 3 }], t0, `"${bin}" grep -n foo bar.ts`, bin), null);

    // Commands outfold must own directly (RTK drops signal or expands)
    for (const bypass of [
      'find . -name "*.js"',
      'git -C /repo log -n 1 -p -S foo',
      'git log -n 10',
      'git log',
      'grep -rn "foo" src/',
      'rg -n "foo" src/',
      'cat src/index.mjs',
      'head -n 40 app.log',
      'tail -n 40 app.log',
      'diff -u a.js b.js',
      'git diff',
      'git -C repo diff HEAD~1',
      'ls -la src/',
      'ls -ltr',
      'wc -l src/*.mjs',
      'curl -s https://api.example.com/v1/items'
    ]) {
      assert.equal(shouldDelegateToRtk(bypass), false, `${bypass} must stay on outfold`);
      assert.equal(tryRtkRewrite(bypass, '/nonexistent/rtk'), null);
    }
    // Commands where RTK cleanly complements outfold in cascade
    for (const ok of ['git status', 'git branch -a', 'ls src', 'pytest -v', 'cargo test', 'docker ps', 'kubectl get pods', 'tsc --noEmit']) {
      assert.equal(shouldDelegateToRtk(ok), true, `${ok} should delegate to rtk`);
    }

    // Verify exit-code 3 handling (RTK v1.4+ dev-* protocol) using a fake executable script
    if (process.platform !== 'win32') {
      const tmpRtk = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-rtk-'));
      try {
        const fakeRtk = path.join(tmpRtk, 'rtk');
        fs.writeFileSync(
          fakeRtk,
          '#!/bin/sh\nif [ "$1" = "rewrite" ] && [ "$2" = "--" ]; then\n  case "$3" in\n    "git status") echo "rtk git status"; exit 3 ;;\n    "git branch") echo "rtk git branch"; exit 0 ;;\n    *) exit 1 ;;\n  esac\nfi\nexit 1\n',
          { mode: 0o755 }
        );
        assert.equal(shouldDelegateToRtk('git -C /repo status -sb'), true);
        assert.equal(tryRtkRewrite('git status', fakeRtk), 'rtk git status');
        assert.equal(tryRtkRewrite('git branch', fakeRtk), 'rtk git branch');
        assert.equal(tryRtkRewrite('docker ps', fakeRtk), null);
      } finally {
        fs.rmSync(tmpRtk, { recursive: true, force: true });
      }
    }
  });

  await t.test('cl100k_base tokenizer works under ESM package, stores totals without raw text, and raw cache works', () => {
    const m = countTokensMetrics('hello world', 'hello');
    assert.equal(m.tokenStatus, 'exact');
    assert.equal(m.tokenizer, 'cl100k_base');
    assert.equal(m.savedTokens, 1);
    assert.equal(countTokensMetrics('same', 'same').tokenStatus, 'unchanged');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-store-'));
    try {
      const env = { OUTFOLD_HOME: path.join(tmp, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg') };
      const cacheCfg = { enabled: true, maxFiles: 5, maxMb: 10, singleMaxMb: 5, ttlHours: 24, dir: path.join(tmp, 'cache') };
      const saved = saveRawOutput('raw payload 123', cacheCfg, env);
      assert.ok(saved.path && fs.existsSync(saved.path));
      assert.equal(getRawCacheStats(cacheCfg, env).files, 1);
      assert.equal(clearRawCache(cacheCfg, env).removed, 1);

      const secret = 'PRIVATE_RAW_PHRASE_XYZ';
      recordStat({ host: 'cli', mode: 'smart', tool: 'shell', rawChars: secret.length + 6, outChars: secret.length, savedChars: 6, rules: ['ansi'], cmd: 'demo', rawText: `${secret} world`, cleanedText: secret }, env);
      const totals = readTotals(env);
      assert.equal(totals.tokenizedRows, 1);
      assert.equal(totals.savedTokens, 1);
      const dbBuf = fs.readFileSync(path.join(tmp, 'home', 'state', 'outfold.db'));
      assert.equal(dbBuf.includes(Buffer.from(secret)), false);

      // Detached worker writes exact cl100k_base asynchronously
      recordStatDetached({ host: 'agy', mode: 'smart', tool: 'shell', rawChars: 30, outChars: 10, savedChars: 20, rules: ['repeat-lines'], cmd: 'bg', rawText: 'hello world hello world hello', cleanedText: 'hello' }, env);
      const deadline = Date.now() + 6000;
      let bgRows = 0;
      while (Date.now() < deadline) {
        bgRows = readTotals(env).tokenizedRows;
        if (bgRows >= 2) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      }
      assert.equal(bgRows, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await t.test('raw-cache secret guard + queryRawOutput + resolveRawCacheEntry', () => {
    assert.equal(containsSensitiveSecrets('ghp_1234567890abcdefghijklmnop'), true);
    assert.equal(containsSensitiveSecrets('sk-proj-1234567890abcdefghijklmnop'), true);
    assert.equal(containsSensitiveSecrets('-----BEGIN OPENSSH PRIVATE KEY-----'), true);
    assert.equal(containsSensitiveSecrets('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi'), true);
    assert.equal(containsSensitiveSecrets('API_KEY=real_secret_token_987654321'), true);
    assert.equal(containsSensitiveSecrets('API_KEY=YOUR_KEY_HERE_12345'), false);
    assert.equal(containsSensitiveSecrets('ordinary build output ok'), false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-sec-'));
    try {
      const env = { OUTFOLD_HOME: path.join(tmp, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg') };
      const cacheCfg = { enabled: true, skipSecrets: true, maxFiles: 5, maxMb: 10, singleMaxMb: 5, ttlHours: 24, dir: path.join(tmp, 'cache') };
      const skipped = saveRawOutput('token=ghp_1234567890abcdefghijklmnop\n', cacheCfg, env);
      assert.equal(skipped.skippedReason, 'secret');
      assert.equal(skipped.path, '');

      const sample = 'line1\nline2\nneedle here\nline4\nline5\n';
      const saved = saveRawOutput(sample, cacheCfg, env);
      assert.match(saved.id, /^r[0-9a-f]{12}$/);
      assert.ok(resolveRawCacheEntry(saved.id.slice(1, 7), cacheCfg, env)?.path === saved.path);
      assert.equal(resolveRawCacheEntry('../etc/passwd', cacheCfg, env), null);

      assert.equal(queryRawOutput(sample, {}).text, sample);
      assert.equal(queryRawOutput(sample, { range: '2:4' }).text, 'line2\nneedle here\nline4');
      const qRes = queryRawOutput(sample, { queries: ['NEEDLE'], context: 1 });
      assert.equal(qRes.matches, 1);
      assert.ok(qRes.text.includes('L2: line2') && qRes.text.includes('L3: needle here') && qRes.text.includes('L4: line4'));
      assert.throws(() => queryRawOutput(sample, { range: '5:2' }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await t.test('loadConfig unions global + project patterns and clamps anomalies limits', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-pat-'));
    try {
      const proj = path.join(tmp, 'proj');
      fs.mkdirSync(proj, { recursive: true });
      const env = { OUTFOLD_HOME: path.join(tmp, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg') };
      saveGlobalConfig({ patterns: { surface: ['GLOBAL_WARN'], ignore: ['noise_a'] }, anomalies: { maxErrors: 99, maxChars: -10 } }, { env });
      fs.writeFileSync(path.join(proj, '.outfold.json'), JSON.stringify({ patterns: { surface: ['PROJ_WARN'], error: ['PROJ_ERR'] }, anomalies: { maxSpikes: 0 } }));
      const cfg = loadConfig({ cwd: proj, env });
      assert.deepEqual(cfg.patterns.surface, ['GLOBAL_WARN', 'PROJ_WARN']);
      assert.deepEqual(cfg.patterns.error, ['PROJ_ERR']);
      assert.deepEqual(cfg.patterns.ignore, ['noise_a']);
      assert.equal(cfg.anomalies.maxErrors, 20);
      assert.equal(cfg.anomalies.maxChars, 0);
      assert.equal(cfg.anomalies.maxSpikes, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
