import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planHookRegistration } from '../src/adapters/hook-registration.mjs';
import { claudeAdapter } from '../src/adapters/claude/adapter.mjs';
import { codexAdapter } from '../src/adapters/codex/adapter.mjs';

function fixtureTest(adapter, name, check) {
  test(`${adapter.id}: ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold hooks-'));
    try {
      const env = {
        ...process.env, PATH: '', HOME: dir, USERPROFILE: dir, TMPDIR: dir, TMP: dir, TEMP: dir,
        OUTFOLD_HOME: path.join(dir, 'outfold'), OUTFOLD_CONFIG_DIR: path.join(dir, 'config'),
        CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex')
      };
      const state = adapter.detect(env);
      const file = state.settingsFile || state.hooksFile;
      const runtimeDir = path.join(dir, 'runtime');
      const install = () => adapter.install({ state, runtimeDir, version: '1.0.0' });
      const uninstall = (dryRun = false) => adapter.uninstall({ state, dryRun });
      const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
      const write = (data) => fs.writeFileSync(file, JSON.stringify(data));
      install();
      check({ env, state, runtimeDir, install, uninstall, read, write, group: read().hooks.PreToolUse[0] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const adapter of [claudeAdapter, codexAdapter]) {
  fixtureTest(adapter, 'reinstall deduplicates in place; uninstall preserves mixed groups', ({
    env, state, install, uninstall, read, write, group
  }) => {
    const own = { ...group.hooks[0], timeout: 9 };
    const left = { type: 'command', command: 'before', timeout: 3 };
    const right = { type: 'prompt', prompt: 'after' };
    const mixed = { matcher: 'Bash', extra: { keep: true }, hooks: [left, own, right] };
    const other = { matcher: 'Read|Bash', label: 'custom', hooks: [right] };
    const config = (first, second, ...rest) => ({
      theme: 'dark',
      hooks: { PreToolUse: [first, second, ...rest, { matcher: 'Write', hooks: [] }], PostToolUse: [other] }
    });
    write(config({ ...mixed, hooks: [...mixed.hooks, own] }, { ...other, hooks: [own, right] }, group));
    install();
    install();
    assert.deepEqual(read(), config(mixed, other));
    assert.equal(adapter.detect(env).installed, true);
    uninstall(true);
    assert.deepEqual(read(), config(mixed, other));
    assert.ok(fs.existsSync(state.hookFile));

    // Removing just the nested command leaves the number of groups unchanged.
    uninstall();
    const clean = config({ ...mixed, hooks: [left, right] }, other);
    assert.deepEqual(read(), clean);
    assert.equal(fs.existsSync(state.hookFile), false);
    assert.deepEqual(uninstall().actions, []);
    assert.deepEqual(read(), clean);
  });

  fixtureTest(adapter, 'lookalike names, other paths and command arguments are not registrations', ({
    env, install, uninstall, read, write, group
  }) => {
    const own = group.hooks[0];
    const foreign = { matcher: 'Bash', hooks: [
      { ...own, command: own.command.replace('.mjs"', '-copy.mjs"') },
      { ...own, command: own.command.replace('/hooks/', '/other/') },
      { ...own, command: `${own.command} --extra` },
      { ...own, command: `echo ${own.command}` },
      { ...own, type: 'prompt' }
    ] };
    const original = { hooks: { PreToolUse: [foreign] } };
    write(original);
    assert.equal(adapter.detect(env).installed, false);
    install();
    install();
    assert.deepEqual(read().hooks.PreToolUse, [foreign, group]);
    uninstall();
    assert.deepEqual(read(), original);
  });

  fixtureTest(adapter, 'delegate respects tool_name and only Claude supplies a Bash shell', ({
    env, state, runtimeDir
  }) => {
    // Stub the runtime so a rewrite only reports its inputs and never creates a job.
    for (const part of ['config', 'core']) fs.mkdirSync(path.join(runtimeDir, 'src', part), { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, 'src/config/loader.mjs'), 'export const loadConfig = () => ({ mode: "smart" });');
    fs.writeFileSync(path.join(runtimeDir, 'src/core/runner.mjs'),
      'export const buildWrappedCommand = (cmd, opts) => ({ rewritten: JSON.stringify([cmd, opts]) });');
    const tool_input = { command: 'cargo test', description: 'keep' };
    const run = (tool_name) => {
      const res = spawnSync(process.execPath, [state.hookFile], {
        input: JSON.stringify({ tool_name, tool_input }), encoding: 'utf8', cwd: runtimeDir, env
      });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };
    for (const tool of ['Read', 'Edit', 'BashOther']) assert.equal(run(tool), '');
    const expected = { host: adapter.id, config: { mode: 'smart' } };
    if (adapter.id === 'claude') expected.outerShell = 'bash';
    for (const tool of ['Bash', undefined]) {
      const output = JSON.parse(run(tool)).hookSpecificOutput;
      assert.equal(output.permissionDecision, 'allow');
      assert.equal(output.updatedInput.description, 'keep');
      assert.deepEqual(JSON.parse(output.updatedInput.command), [tool_input.command, expected]);
    }
  });

  fixtureTest(adapter, 'install refuses to overwrite invalid JSON and doctor detects stale runtime + catch-all hooks', ({
    state, runtimeDir, install, read
  }) => {
    const file = state.settingsFile || state.hooksFile;
    // 1. Corrupt config file must not be overwritten by install()
    const broken = '{ /* jsonc comment */ "hooks": ';
    fs.writeFileSync(file, broken, 'utf8');
    const prevHook = fs.readFileSync(state.hookFile, 'utf8');
    assert.throws(() => install(), /Refusing to overwrite invalid JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
    assert.equal(fs.readFileSync(state.hookFile, 'utf8'), prevHook);

    // 2. Restore valid config with a catch-all PreToolUse hook and check doctor
    fs.writeFileSync(file, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'tokf run' }] }] }
    }), 'utf8');
    install();
    const okDoc = adapter.doctor({ state: { ...state, installed: true }, runtimeDir });
    assert.equal(okDoc.ok, true);
    assert.ok(okDoc.issues.some((i) => i.includes('tokf')));

    // 3. Stale runtime with shared >24-char prefix must be detected
    const movedRuntime = `${runtimeDir}-moved-v2`;
    const staleDoc = adapter.doctor({ state: { ...state, installed: true }, runtimeDir: movedRuntime });
    assert.equal(staleDoc.ok, false);
    assert.ok(staleDoc.issues.some((i) => i.includes('stale runtime path')));
    assert.ok(read().hooks.PreToolUse.length >= 2);
  });
}

if (process.platform !== 'win32') {
  test('literal POSIX hook path survives shell expansion; reinstall updates only its old command', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold $USER "quoted" '));
    try {
      const file = path.join(dir, 'outfold-claude-hook.mjs');
      fs.writeFileSync(file, "console.log('ok');");
      const legacy = { type: 'command', command: `node "${file}"`, timeout: 7 };
      const other = { ...legacy, command: 'echo untouched' };
      const input = [{ matcher: 'Bash', hooks: [other, legacy] }];
      const { groups } = planHookRegistration(input, file, { install: true });
      const [first, actual] = groups[0].hooks;
      assert.deepEqual(first, other);
      assert.equal(actual.timeout, 7);
      const result = spawnSync(fs.existsSync('/bin/sh') ? '/bin/sh' : 'sh', ['-c', actual.command], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'ok');
      assert.deepEqual(planHookRegistration(groups, file).groups, [{ matcher: 'Bash', hooks: [other] }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
