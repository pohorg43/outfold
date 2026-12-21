import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cmdDoctor, cmdInit, cmdUninstall } from '../src/cli/commands.mjs';
import { detectAllHosts } from '../src/adapters/index.mjs';
import { formatWrappedInvocation } from '../src/core/runner.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/outfold.mjs');

const SUPPORTS_NATIVE_TS = Number(process.versions.node.split('.')[0]) >= 22;

test('Thin adapters (agy, opencode, pi, claude) lifecycle and scriptable CLI commands', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-e2e-'));
  const fakeHome = path.join(tmp, 'userhome');
  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
    OUTFOLD_HOME: path.join(tmp, 'outfold-home'),
    OUTFOLD_CONFIG_DIR: path.join(tmp, 'outfold-cfg'),
    OPENCODE_CONFIG_DIR: path.join(fakeHome, '.config', 'opencode'),
    PI_CODING_AGENT_DIR: path.join(fakeHome, '.pi', 'agent'),
    CLAUDE_CONFIG_DIR: path.join(fakeHome, '.claude'),
    DSH_HOME: path.join(fakeHome, '.dsh'),
    CODEX_HOME: path.join(fakeHome, '.codex'),
    RTK_BIN: ''
  };
  fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
  fs.mkdirSync(env.OPENCODE_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(env.PI_CODING_AGENT_DIR, { recursive: true });
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(env.DSH_HOME, { recursive: true });
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(
    path.join(env.CODEX_HOME, 'hooks.json'),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'apply_patch', hooks: [{ type: 'command', command: 'echo foreign' }] }] } }, null, 2)
  );
  fs.writeFileSync(
    path.join(env.DSH_HOME, 'cordis.patch.yml'),
    "- insert:\n    - id: custom-plugin\n      name: '@example/custom'\n",
    'utf8'
  );
  // Pre-seed Claude settings with a foreign hook to verify non-destructive merge
  fs.writeFileSync(
    path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo foreign' }] }] } }, null, 2)
  );

  try {
    await t.test('dry-run init writes nothing; real init installs shared runtime + all 4 thin delegates', () => {
      const dry = cmdInit({ yes: true, dryRun: true, env });
      assert.equal(dry.dryRun, true);
      assert.equal(fs.existsSync(dry.runtimeDir), false);

      const res = cmdInit({ yes: true, env });
      assert.deepEqual(res.hosts.sort(), ['agy', 'claude', 'codex', 'dsh', 'opencode', 'pi']);
      assert.equal(fs.existsSync(path.join(res.runtimeDir, 'src', 'core', 'engine.mjs')), true);

      const doc = cmdDoctor(env);
      assert.equal(doc.ok, true);
    });

    await t.test('OpenCode delegate filters bash, protects read_file, and preserves JSON in Code Mode', { skip: !SUPPORTS_NATIVE_TS && 'Node >= 22 required to import .ts delegate directly' }, async () => {
      const oc = detectAllHosts(env).find((h) => h.adapter.id === 'opencode').state;
      assert.equal(oc.installed, true);
      const prevEnv = { OUTFOLD_HOME: process.env.OUTFOLD_HOME, OUTFOLD_CONFIG_DIR: process.env.OUTFOLD_CONFIG_DIR };
      process.env.OUTFOLD_HOME = env.OUTFOLD_HOME;
      process.env.OUTFOLD_CONFIG_DIR = env.OUTFOLD_CONFIG_DIR;
      try {
        const mod = await import(`${pathToFileURL(oc.entryFile).href}?t=${Date.now()}`);
        let hookFn;
        await mod.default.setup({ tool: { hook: async (_n, fn) => { hookFn = fn; } } });

        const evBash = { tool: 'bash', status: 'completed', input: { command: 'rg x' }, result: { content: [{ type: 'text', text: 'dup_opencode_line_123456\n'.repeat(10) }] } };
        await hookFn(evBash);
        assert.ok(evBash.result.content[0].text.includes('×9 more identical lines'));

        const evRead = { tool: 'read_file', status: 'completed', input: {}, result: { content: [{ type: 'text', text: 'line1\n\n\nline2\n' + 'x'.repeat(40) }] } };
        const origRead = evRead.result.content[0].text;
        await hookFn(evRead);
        assert.equal(evRead.result.content[0].text, origRead);

        const jsonPayload = JSON.stringify(Array.from({ length: 12 }, (_, id) => ({ id, state: 'ok' })), null, 2);
        const evCode = { tool: 'mcp_api_list', codemode: true, status: 'completed', input: {}, result: { output: { exitCode: 0, output: jsonPayload } } };
        await hookFn(evCode);
        assert.equal(evCode.result.output.output, jsonPayload);
      } finally {
        if (prevEnv.OUTFOLD_HOME === undefined) delete process.env.OUTFOLD_HOME; else process.env.OUTFOLD_HOME = prevEnv.OUTFOLD_HOME;
        if (prevEnv.OUTFOLD_CONFIG_DIR === undefined) delete process.env.OUTFOLD_CONFIG_DIR; else process.env.OUTFOLD_CONFIG_DIR = prevEnv.OUTFOLD_CONFIG_DIR;
      }
    });

    await t.test('Pi delegate filters bash, preserves structuredContent, and skips read', { skip: !SUPPORTS_NATIVE_TS && 'Node >= 22 required to import .ts delegate directly' }, async () => {
      const pi = detectAllHosts(env).find((h) => h.adapter.id === 'pi').state;
      const prevEnv = { OUTFOLD_HOME: process.env.OUTFOLD_HOME, OUTFOLD_CONFIG_DIR: process.env.OUTFOLD_CONFIG_DIR };
      process.env.OUTFOLD_HOME = env.OUTFOLD_HOME;
      process.env.OUTFOLD_CONFIG_DIR = env.OUTFOLD_CONFIG_DIR;
      try {
        const mod = await import(`${pathToFileURL(pi.entryFile).href}?t=${Date.now()}`);
        let handler;
        mod.default({ on: (_ev, fn) => { handler = fn; } });

        const r = await handler({
          toolName: 'bash',
          input: { command: 'ls' },
          content: [{ type: 'text', text: 'pi_repeated_row_payload\n'.repeat(8) }],
          structuredContent: { count: 8 },
          isError: false
        });
        assert.ok(r.content[0].text.includes('×7 more identical lines'));
        assert.deepEqual(r.structuredContent, { count: 8 });

        const rRead = await handler({ toolName: 'read', content: [{ type: 'text', text: 'a\n\n\nb\n' + 'x'.repeat(40) }], isError: false });
        assert.equal(rRead, undefined);
      } finally {
        if (prevEnv.OUTFOLD_HOME === undefined) delete process.env.OUTFOLD_HOME; else process.env.OUTFOLD_HOME = prevEnv.OUTFOLD_HOME;
        if (prevEnv.OUTFOLD_CONFIG_DIR === undefined) delete process.env.OUTFOLD_CONFIG_DIR; else process.env.OUTFOLD_CONFIG_DIR = prevEnv.OUTFOLD_CONFIG_DIR;
      }
    });

    await t.test('Codex hook preserves foreign hooks in hooks.json, rewrites Bash with Codex schema, executes cleanly in OS shell, and fails open with empty stdout', () => {
      const codexState = detectAllHosts(env).find((h) => h.adapter.id === 'codex').state;
      assert.equal(codexState.installed, true);
      const hooksJson = JSON.parse(fs.readFileSync(codexState.hooksFile, 'utf8'));
      assert.equal(hooksJson.hooks.PreToolUse.length, 2);
      assert.equal(hooksJson.hooks.PreToolUse[0].matcher, 'apply_patch');

      const emitCodex = path.join(tmp, 'emit-codex.mjs');
      fs.writeFileSync(emitCodex, "process.stdout.write('dup_codex_line_12345\\n'.repeat(6));\n");
      const out = spawnSync(process.execPath, [codexState.hookFile], {
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: `node "${emitCodex.replace(/\\/g, '/')}"` }
        }),
        encoding: 'utf8',
        env
      });
      assert.equal(out.status, 0, out.stderr);
      const parsed = JSON.parse(out.stdout);
      assert.equal(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
      assert.equal(parsed.hookSpecificOutput.permissionDecision, 'allow');
      const wrappedCmd = parsed.hookSpecificOutput.updatedInput.command;
      assert.ok(wrappedCmd.includes('_exec-job'), wrappedCmd);

      // Execute the rewritten command in the real OS shell
      if (process.platform === 'win32') {
        const psRun = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wrappedCmd], { encoding: 'utf8', env });
        assert.equal(psRun.status, 0, psRun.stderr);
        assert.ok(psRun.stdout.includes('×5 more identical lines'), psRun.stdout);
      } else {
        const shRun = spawnSync('/bin/sh', ['-c', wrappedCmd], { encoding: 'utf8', env });
        assert.equal(shRun.status, 0, shRun.stderr);
        assert.ok(shRun.stdout.includes('×5 more identical lines'), shRun.stdout);
      }

      // Trivial passthrough -> MUST emit empty stdout (no unsupported allow without updatedInput)
      const passRes = spawnSync(process.execPath, [codexState.hookFile], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } }),
        encoding: 'utf8',
        env
      });
      assert.equal(passRes.status, 0, passRes.stderr);
      assert.equal(passRes.stdout.trim(), '');

      // Fail-open on missing runtime -> MUST exit 0 with empty stdout
      const brokenCodex = path.join(tmp, 'broken-codex-hook.mjs');
      const brokenSrc = fs.readFileSync(codexState.hookFile, 'utf8').replaceAll(
        pathToFileURL(path.join(env.OUTFOLD_HOME, 'runtime')).href,
        pathToFileURL(path.join(tmp, 'missing-runtime')).href
      );
      fs.writeFileSync(brokenCodex, brokenSrc);
      const brokenRes = spawnSync(process.execPath, [brokenCodex], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' } }),
        encoding: 'utf8',
        env
      });
      assert.equal(brokenRes.status, 0, brokenRes.stderr);
      assert.equal(brokenRes.stdout.trim(), '');
    });

    await t.test('DeepSeek Harness delegate filters bash via tools/post-execute, protects read/str_replace_editor/PTC/value, and preserves user cordis.patch.yml', async () => {
      const dsh = detectAllHosts(env).find((h) => h.adapter.id === 'dsh').state;
      assert.equal(dsh.installed, true);
      const patchRaw = fs.readFileSync(dsh.patchFile, 'utf8');
      assert.ok(patchRaw.includes('id: custom-plugin'), patchRaw);
      assert.ok(patchRaw.includes('id: outfold'), patchRaw);

      const prevEnv = { OUTFOLD_HOME: process.env.OUTFOLD_HOME, OUTFOLD_CONFIG_DIR: process.env.OUTFOLD_CONFIG_DIR };
      process.env.OUTFOLD_HOME = env.OUTFOLD_HOME;
      process.env.OUTFOLD_CONFIG_DIR = env.OUTFOLD_CONFIG_DIR;
      try {
        const mod = await import(`${pathToFileURL(dsh.pluginFile).href}?t=${Date.now()}`);
        assert.equal(mod.name, 'outfold');
        assert.deepEqual(mod.inject, ['tools']);
        let postFn;
        mod.apply({ on: (ev, fn) => { if (ev === 'tools/post-execute') postFn = fn; } });
        assert.equal(typeof postFn, 'function');

        const ctxMsg = [{ role: 'user', content: [] }];
        const bashRes = { content: [{ type: 'text', text: 'dup_dsh_line_payload_12345\n'.repeat(10) }], isError: false };
        const d1 = await postFn(
          { name: 'bash', arguments: { command: 'ls' } },
          bashRes,
          async () => ({ kind: 'accept', content: bashRes.content, additionalContexts: ctxMsg })
        );
        assert.equal(d1.kind, 'accept');
        assert.ok(d1.content[0].text.includes('×9 more identical lines'));
        assert.equal(d1.additionalContexts, ctxMsg);

        for (const protectedTool of ['read', 'str_replace_editor']) {
          const orig = { kind: 'accept', content: [{ type: 'text', text: 'dup_protected_line_12345\n'.repeat(10) }] };
          const dProt = await postFn({ name: protectedTool, arguments: {} }, { content: orig.content, isError: false }, async () => orig);
          assert.equal(dProt, orig);
        }

        const valDec = { kind: 'accept', value: { ok: true } };
        assert.equal(await postFn({ name: 'bash', arguments: {} }, { content: bashRes.content, isError: false }, async () => valDec), valDec);
        const ptcDec = { kind: 'accept', content: bashRes.content };
        assert.equal(await postFn({ name: 'bash', parent: {}, arguments: {} }, { content: bashRes.content, isError: false }, async () => ptcDec), ptcDec);
        const errDec = { kind: 'accept', content: bashRes.content };
        assert.equal(await postFn({ name: 'bash', arguments: {} }, { content: bashRes.content, isError: true }, async () => errDec), errDec);
      } finally {
        if (prevEnv.OUTFOLD_HOME === undefined) delete process.env.OUTFOLD_HOME; else process.env.OUTFOLD_HOME = prevEnv.OUTFOLD_HOME;
        if (prevEnv.OUTFOLD_CONFIG_DIR === undefined) delete process.env.OUTFOLD_CONFIG_DIR; else process.env.OUTFOLD_CONFIG_DIR = prevEnv.OUTFOLD_CONFIG_DIR;
      }
    });

    await t.test('Claude Code hook preserves foreign hooks in settings.json and rewrites Bash commands', () => {
      const settings = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
      assert.equal(settings.hooks.PreToolUse.length, 2);
      assert.equal(settings.hooks.PreToolUse[0].matcher, 'Write');
      const claudeHook = detectAllHosts(env).find((h) => h.adapter.id === 'claude').state.hookFile;
      const out = spawnSync(process.execPath, [claudeHook], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cargo test' } }),
        encoding: 'utf8',
        env
      });
      assert.equal(out.status, 0, out.stderr);
      const parsed = JSON.parse(out.stdout);
      assert.ok(parsed.hookSpecificOutput.updatedInput.command.includes('_exec-job'));
    });

    await t.test('Windows wrapper syntax, real shell execution of agy pre-tool hook, and fail-open on missing runtime', () => {
      const winPath = formatWrappedInvocation({
        nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
        binScript: 'C:\\Users\\dev\\AppData\\Local\\outfold\\runtime\\bin\\outfold.mjs',
        jobFile: 'C:\\Users\\dev\\AppData\\Local\\Temp\\outfold-jobs\\j-1.json',
        host: 'agy',
        isWin: true,
        nodeOnPath: true
      });
      assert.equal(winPath, 'node "C:/Users/dev/AppData/Local/outfold/runtime/bin/outfold.mjs" _exec-job "C:/Users/dev/AppData/Local/Temp/outfold-jobs/j-1.json"');

      const winAgyFallback = formatWrappedInvocation({
        nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
        binScript: 'C:\\outfold\\bin\\outfold.mjs',
        jobFile: 'C:\\tmp\\j-1.json',
        host: 'agy',
        isWin: true,
        nodeOnPath: false
      });
      assert.ok(winAgyFallback.startsWith('& "C:/Program Files/nodejs/node.exe" '));

      const winClaudeFallback = formatWrappedInvocation({
        nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
        binScript: 'C:\\outfold\\bin\\outfold.mjs',
        jobFile: 'C:\\tmp\\j-1.json',
        host: 'claude',
        isWin: true,
        nodeOnPath: false
      });
      assert.ok(winClaudeFallback.startsWith('"C:/Program Files/nodejs/node.exe" '));

      const agyHook = path.join(detectAllHosts(env).find((h) => h.adapter.id === 'agy').state.installDir, 'scripts', 'hook.mjs');
      const emitPs = path.join(tmp, 'emit-ps.mjs');
      fs.writeFileSync(emitPs, "process.stdout.write('dup_ps_line_12345\\n'.repeat(6));\n");
      const hookRes = spawnSync(process.execPath, [agyHook, 'pre-tool'], {
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: `node "${emitPs.replace(/\\/g, '/')}"` } } }),
        encoding: 'utf8',
        env
      });
      assert.equal(hookRes.status, 0, hookRes.stderr);
      const parsed = JSON.parse(hookRes.stdout);
      assert.equal(parsed.decision, 'allow');
      assert.ok(parsed.overwrite?.CommandLine);

      const wrappedCmd = parsed.overwrite.CommandLine;
      if (process.platform === 'win32') {
        const psRun = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wrappedCmd], { encoding: 'utf8', env });
        assert.equal(psRun.status, 0, psRun.stderr);
        assert.ok(psRun.stdout.includes('×5 more identical lines'), psRun.stdout);
        // Re-create job for cmd.exe check
        const hookRes2 = spawnSync(process.execPath, [agyHook, 'pre-tool'], {
          input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: `node "${emitPs.replace(/\\/g, '/')}"` } } }),
          encoding: 'utf8',
          env
        });
        const wrappedCmd2 = JSON.parse(hookRes2.stdout).overwrite.CommandLine;
        const cmdRun = spawnSync(env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `"${wrappedCmd2}"`], { encoding: 'utf8', env, windowsVerbatimArguments: true });
        assert.equal(cmdRun.status, 0, cmdRun.stderr);
        assert.ok(cmdRun.stdout.includes('×5 more identical lines'), cmdRun.stdout);
      } else {
        const shRun = spawnSync('/bin/sh', ['-c', wrappedCmd], { encoding: 'utf8', env });
        assert.equal(shRun.status, 0, shRun.stderr);
        assert.ok(shRun.stdout.includes('×5 more identical lines'), shRun.stdout);
      }

      // Fail-open when runtime files are missing/moved
      const brokenHook = path.join(tmp, 'broken-hook.mjs');
      const hookSrc = fs.readFileSync(agyHook, 'utf8').replaceAll(pathToFileURL(path.join(env.OUTFOLD_HOME, 'runtime')).href, pathToFileURL(path.join(tmp, 'missing-runtime')).href);
      fs.writeFileSync(brokenHook, hookSrc);
      const brokenRes = spawnSync(process.execPath, [brokenHook, 'pre-tool'], {
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }),
        encoding: 'utf8',
        env
      });
      assert.equal(brokenRes.status, 0, brokenRes.stderr);
      assert.equal(JSON.parse(brokenRes.stdout).decision, 'allow');
    });

    await t.test('CLI `outfold run`, `outfold filter`, `outfold stats --json`, and `uninstall` work cleanly', () => {
      const emitPath = path.join(tmp, 'emit.mjs');
      fs.writeFileSync(emitPath, "process.stdout.write('dup_run_line_xyz\\n'.repeat(5)); process.exit(7);\n");
      const runRes = spawnSync(process.execPath, [BIN, 'run', '--', `node "${emitPath}"`], {
        encoding: 'utf8',
        env: { ...env, OUTFOLD_SYNC_TOKENIZER: '1' }
      });
      assert.equal(runRes.status, 7);
      assert.ok(runRes.stdout.includes('×4 more identical lines'));

      const fltRes = spawnSync(process.execPath, [BIN, 'filter', '--mode', 'lossless'], {
        input: '\x1b[32mhello\x1b[0m   \n',
        encoding: 'utf8',
        env: { ...env, OUTFOLD_SYNC_TOKENIZER: '1' }
      });
      assert.equal(fltRes.status, 0);
      assert.equal(fltRes.stdout, 'hello\n');

      const statsRes = spawnSync(process.execPath, [BIN, 'stats', '--json'], { encoding: 'utf8', env });
      assert.equal(statsRes.status, 0);
      const statsJson = JSON.parse(statsRes.stdout);
      assert.ok(statsJson.totals.tokenizedRows >= 2);
      assert.ok(statsJson.totals.savedTokens > 0);

      // outfold get CLI e2e (list, range slice, literal query, invalid ID)
      const cacheDir = path.join(tmp, 'get-cache');
      const cfgFile = path.join(env.OUTFOLD_CONFIG_DIR, 'config.json');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
      fs.writeFileSync(cfgFile, JSON.stringify({ rawCache: { enabled: true, dir: cacheDir } }));
      const sampleFile = path.join(cacheDir, 'rabcdef012345.txt');
      fs.writeFileSync(sampleFile, 'alpha\nbeta\ngamma needle\ndelta\nepsilon\n');
      const listRes = spawnSync(process.execPath, [BIN, 'get', '--list'], { encoding: 'utf8', env });
      assert.equal(listRes.status, 0, listRes.stderr);
      assert.ok(listRes.stdout.includes('rabcdef012345'));
      const sliceRes = spawnSync(process.execPath, [BIN, 'get', 'abcdef01', '2:4'], { encoding: 'utf8', env });
      assert.equal(sliceRes.status, 0, sliceRes.stderr);
      assert.equal(sliceRes.stdout, 'beta\ngamma needle\ndelta');
      const qRes = spawnSync(process.execPath, [BIN, 'get', 'rabcdef012345', '-q', 'NEEDLE', '-C', '1'], { encoding: 'utf8', env });
      assert.equal(qRes.status, 0, qRes.stderr);
      assert.ok(qRes.stdout.includes('L3: gamma needle'));
      const badRes = spawnSync(process.execPath, [BIN, 'get', '../etc/passwd'], { encoding: 'utf8', env });
      assert.equal(badRes.status, 1);

      // outfold config export/import e2e
      const presetFile = path.join(tmp, 'preset.json');
      fs.writeFileSync(presetFile, JSON.stringify({ patterns: { surface: ['MY_PRESET_WARN'], error: ['MY_PRESET_ERR'] }, anomalies: { maxRare: 4 } }));
      const impRes = spawnSync(process.execPath, [BIN, 'config', 'import', presetFile], { encoding: 'utf8', env });
      assert.equal(impRes.status, 0, impRes.stderr);
      assert.ok(impRes.stdout.includes('surface=1'));
      const expRes = spawnSync(process.execPath, [BIN, 'config', 'export', '--patterns-only'], { encoding: 'utf8', env });
      assert.equal(expRes.status, 0, expRes.stderr);
      const expJson = JSON.parse(expRes.stdout);
      assert.deepEqual(expJson.patterns.surface, ['MY_PRESET_WARN']);
      assert.equal(expJson.anomalies.maxRare, 4);
      const projDir = path.join(tmp, 'proj-imp');
      fs.mkdirSync(projDir, { recursive: true });
      const impProj = spawnSync(process.execPath, [BIN, 'config', 'import', presetFile, '--project'], { encoding: 'utf8', cwd: projDir, env });
      assert.equal(impProj.status, 0, impProj.stderr);
      assert.ok(fs.existsSync(path.join(projDir, '.outfold.json')));

      cmdUninstall({ env });
      const settingsAfter = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
      assert.equal(settingsAfter.hooks.PreToolUse.length, 1);
      assert.equal(settingsAfter.hooks.PreToolUse[0].matcher, 'Write');
      const dshPatchAfter = fs.readFileSync(path.join(env.DSH_HOME, 'cordis.patch.yml'), 'utf8');
      assert.ok(dshPatchAfter.includes('id: custom-plugin'));
      assert.ok(!dshPatchAfter.includes('id: outfold'));
      const codexAfter = JSON.parse(fs.readFileSync(path.join(env.CODEX_HOME, 'hooks.json'), 'utf8'));
      assert.equal(codexAfter.hooks.PreToolUse.length, 1);
      assert.equal(codexAfter.hooks.PreToolUse[0].matcher, 'apply_patch');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
