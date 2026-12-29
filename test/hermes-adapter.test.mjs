import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findExecutable } from '../src/adapters/runtime.mjs';
import {
  hermesAdapter,
  isHermesPluginEnabled,
  removeHermesPluginEnabled,
  upsertHermesPluginEnabled
} from '../src/adapters/hermes/adapter.mjs';
import { processBridgeRequest } from '../src/adapters/hermes/bridge.mjs';
import { cmdDoctor, cmdInit, cmdUninstall } from '../src/cli/commands.mjs';
import { readTotals } from '../src/storage/stats-store.mjs';

test('Hermes config.yaml YAML patcher handles all plugins.enabled / plugins.disabled forms safely', () => {
  // 1. Empty file
  const fromEmpty = upsertHermesPluginEnabled('');
  assert.equal(isHermesPluginEnabled(fromEmpty), true);
  assert.match(fromEmpty, /^plugins:\n  enabled:\n    - outfold\n$/);

  // 2. Existing config without plugins block (preserves comments & keys)
  const noPlugins = '# user config\nmodel:\n  default: claude-sonnet\n';
  const addedBlock = upsertHermesPluginEnabled(noPlugins);
  assert.ok(addedBlock.includes('# user config'));
  assert.ok(addedBlock.includes('default: claude-sonnet'));
  assert.equal(isHermesPluginEnabled(addedBlock), true);

  // 3. Existing plugins block list + idempotency + clean removal keeping siblings
  const withList = [
    'model: gpt-5',
    'plugins:',
    '  hook_callback_timeout: 30',
    '  enabled:',
    '    - security-guidance',
    '    - disk-cleanup',
    'terminal:',
    '  backend: docker',
    ''
  ].join('\n');
  const patched = upsertHermesPluginEnabled(withList);
  assert.equal(isHermesPluginEnabled(patched), true);
  assert.equal(upsertHermesPluginEnabled(patched), patched, 'upsert must be idempotent');
  assert.ok(patched.includes('backend: docker'));

  const removed = removeHermesPluginEnabled(patched);
  assert.equal(removed.changed, true);
  assert.equal(isHermesPluginEnabled(removed.text), false);
  assert.ok(removed.text.includes('- security-guidance'));
  assert.ok(removed.text.includes('- disk-cleanup'));
  assert.ok(removed.text.includes('backend: docker'));

  // 4. Inline lists (`enabled: []`, `enabled: [foo]`) & `plugins: {}`
  const inlineEmpty = upsertHermesPluginEnabled('plugins:\n  enabled: []\n');
  assert.equal(isHermesPluginEnabled(inlineEmpty), true);
  assert.equal(inlineEmpty, 'plugins:\n  enabled: [outfold]\n');
  assert.equal(removeHermesPluginEnabled(inlineEmpty).text, 'plugins:\n  enabled: []\n');

  const inlineExisting = upsertHermesPluginEnabled('plugins:\n  enabled: [security-guidance]\n');
  assert.equal(inlineExisting, 'plugins:\n  enabled: [security-guidance, outfold]\n');
  assert.equal(removeHermesPluginEnabled(inlineExisting).text, 'plugins:\n  enabled: [security-guidance]\n');

  const emptyObj = upsertHermesPluginEnabled('plugins: {}\n');
  assert.equal(isHermesPluginEnabled(emptyObj), true);

  // 5. Listed in plugins.disabled -> upsert removes from disabled and adds to enabled
  const wasDisabled = 'plugins:\n  disabled:\n    - outfold\n  enabled:\n    - security-guidance\n';
  assert.equal(isHermesPluginEnabled(wasDisabled), false);
  const reenabled = upsertHermesPluginEnabled(wasDisabled);
  assert.equal(isHermesPluginEnabled(reenabled), true);
  assert.ok(reenabled.includes('disabled: []'));
  assert.ok(reenabled.includes('    - outfold'));
});

test('Hermes adapter lifecycle: detect, init, doctor (stale/disabled/rtk), bridge, and uninstall', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-hermes-'));
  try {
    const hermesHome = path.join(tmp, 'hermes-home');
    fs.mkdirSync(hermesHome, { recursive: true });
    fs.writeFileSync(
      path.join(hermesHome, 'config.yaml'),
      'model: claude\nplugins:\n  enabled:\n    - security-guidance\n',
      'utf8'
    );

    const env = {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      HERMES_HOME: hermesHome,
      OUTFOLD_HOME: path.join(tmp, 'outfold-home'),
      OUTFOLD_CONFIG_DIR: path.join(tmp, 'outfold-cfg'),
      XDG_CONFIG_HOME: path.join(tmp, 'xdg'),
      PATH: path.dirname(process.execPath)
    };

    const before = hermesAdapter.detect(env);
    assert.equal(before.detected, true);
    assert.equal(before.installed, false);

    // Install via cmdInit
    const initRes = cmdInit({ hostsFilter: ['hermes'], env });
    assert.deepEqual(initRes.hosts, ['hermes']);
    const after = hermesAdapter.detect(env);
    assert.equal(after.installed, true);
    assert.ok(fs.existsSync(after.manifestFile));
    assert.ok(fs.existsSync(after.entryFile));
    assert.match(fs.readFileSync(after.manifestFile, 'utf8'), /transform_terminal_output/);
    assert.match(fs.readFileSync(after.manifestFile, 'utf8'), /transform_tool_result/);

    // Doctor OK
    const docOk = cmdDoctor(env);
    const hDoc = docOk.hosts.find((h) => h.id === 'hermes');
    assert.equal(hDoc.installed, true);
    assert.equal(hDoc.ok, true, JSON.stringify(hDoc.issues));
    assert.deepEqual(hDoc.issues, []);

    // Doctor detects stale runtime path
    const staleDoc = hermesAdapter.doctor({ state: after, runtimeDir: path.join(tmp, 'other-runtime') });
    assert.equal(staleDoc.ok, false);
    assert.ok(staleDoc.issues.some((i) => i.includes('stale runtime')));

    // Doctor emits info when standalone rtk plugin/hook exists
    fs.mkdirSync(path.join(hermesHome, 'plugins', 'rtk-rewrite'), { recursive: true });
    const rtkDoc = hermesAdapter.doctor({ state: after, runtimeDir: path.join(env.OUTFOLD_HOME, 'runtime') });
    assert.equal(rtkDoc.ok, true);
    assert.ok(rtkDoc.issues.some((i) => i.startsWith('info:') && i.includes('rtk')));
    fs.rmSync(path.join(hermesHome, 'plugins', 'rtk-rewrite'), { recursive: true, force: true });

    // Direct bridge API check
    const rawTerm = 'compiling step ok\n'.repeat(12);
    const outTerm = processBridgeRequest({
      phase: 'terminal-output',
      command: 'cargo build',
      output: rawTerm,
      exitCode: 0,
      envType: 'docker'
    }, env);
    assert.ok(outTerm && outTerm.includes('×11 more identical lines'));

    // End-to-end live Python delegate test (if python3 or python is available)
    const pyBin = findExecutable(['python3', 'python'], [], process.env);
    if (pyBin) {
      const pyDriver = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("outfold_hermes_plugin", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

hooks = {}
unloads = []
class Ctx:
    def register_hook(self, name, fn): hooks[name] = fn
    def on_unload(self, fn): unloads.append(fn)

mod.register(Ctx())
assert "transform_terminal_output" in hooks and "transform_tool_result" in hooks
assert len(unloads) == 1

raw_log = "build step completed\\n" * 10
secret_log = "export OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnopqrstuvwx\\n" + raw_log
t1 = hooks["transform_terminal_output"](command="npm test", output=secret_log, returncode=0, env_type="docker")
assert t1 is not None and "sk-proj-12345" not in t1 and "more identical lines" in t1

# Replay idempotency
assert hooks["transform_terminal_output"](command="npm test", output=t1, returncode=0) is None

# Tool result: search_files & MCP filtered; terminal, read_file, patch, error JSON skipped
s1 = hooks["transform_tool_result"](tool_name="search_files", args={"pattern": "foo"}, result=raw_log)
assert s1 is not None and "more identical lines" in s1
m1 = hooks["transform_tool_result"](tool_name="mcp__github__list_issues", args={}, result=raw_log)
assert m1 is not None and "more identical lines" in m1
assert hooks["transform_tool_result"](tool_name="terminal", args={"command": "ls"}, result=raw_log) is None
assert hooks["transform_tool_result"](tool_name="read_file", args={"path": "a.py"}, result=raw_log) is None
assert hooks["transform_tool_result"](tool_name="patch", args={"path": "a.py"}, result=raw_log) is None
assert hooks["transform_tool_result"](tool_name="web_extract", args={}, result='{"error": "timeout fetching page 1234567890"}') is None

# Clean worker shutdown
for fn in unloads: fn()
print("HERMES_PY_OK")
`;
      const pyRes = spawnSync(pyBin, ['-c', pyDriver, after.entryFile], {
        env: { ...env, PATH: process.env.PATH },
        encoding: 'utf8',
        timeout: 15000
      });
      assert.equal(pyRes.status, 0, pyRes.stderr || pyRes.stdout);
      assert.match(pyRes.stdout, /HERMES_PY_OK/);

      const totals = readTotals(env);
      assert.ok(totals.byHost.hermes?.cmds >= 3);
      assert.ok(totals.byHost.hermes?.tokenized >= 3);
    }

    // Symlink regression check (mirrors macOS /var -> /private/var path mismatch in ESM main guard)
    if (process.platform !== 'win32') {
      const linkDir = path.join(tmp, 'symlink-home');
      fs.symlinkSync(env.OUTFOLD_HOME, linkDir);
      const linkedBridge = path.join(linkDir, 'runtime', 'src', 'adapters', 'hermes', 'bridge.mjs');
      const symRes = spawnSync(process.execPath, [linkedBridge, '--stdio'], {
        env,
        input: JSON.stringify({ phase: 'terminal-output', command: 'cargo build', output: rawTerm, exitCode: 0 }) + '\n',
        encoding: 'utf8',
        timeout: 15000
      });
      assert.equal(symRes.status, 0, symRes.stderr || symRes.stdout);
      const symParsed = JSON.parse(symRes.stdout.trim());
      assert.ok(symParsed.text && symParsed.text.includes('more identical lines'), symRes.stdout);
    }

    // Uninstall removes plugin dir and removes outfold from config.yaml while keeping siblings
    cmdUninstall({ hostsFilter: ['hermes'], env });
    assert.equal(fs.existsSync(after.pluginDir), false);
    const finalCfg = fs.readFileSync(after.configFile, 'utf8');
    assert.equal(isHermesPluginEnabled(finalCfg), false);
    assert.ok(finalCfg.includes('- security-guidance'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
