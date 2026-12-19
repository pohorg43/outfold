import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cmdDoctor, cmdInit, cmdUninstall } from '../src/cli/commands.mjs';
import { detectAllHosts } from '../src/adapters/index.mjs';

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
    RTK_BIN: ''
  };
  fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
  fs.mkdirSync(env.OPENCODE_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(env.PI_CODING_AGENT_DIR, { recursive: true });
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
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
      assert.deepEqual(res.hosts.sort(), ['agy', 'claude', 'opencode', 'pi']);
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

    await t.test('CLI `outfold run`, `outfold filter`, `outfold stats --json`, and `uninstall` work cleanly', () => {
      const emitPath = path.join(tmp, 'emit.mjs');
      fs.writeFileSync(emitPath, "process.stdout.write('dup_run_line_xyz\\n'.repeat(5)); process.exit(7);\n");
      const runRes = spawnSync(process.execPath, [BIN, 'run', '--', `"${process.execPath}" "${emitPath}"`], {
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

      cmdUninstall({ env });
      const settingsAfter = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
      assert.equal(settingsAfter.hooks.PreToolUse.length, 1);
      assert.equal(settingsAfter.hooks.PreToolUse[0].matcher, 'Write');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
