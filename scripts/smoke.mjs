import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexAdapter } from '../src/adapters/codex/adapter.mjs';

const source = fileURLToPath(new URL('../bin/outfold.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold smoke-'));
const local = (...parts) => path.join(dir, ...parts);

// Keep only OS essentials. Hide installed host binaries during init and doctor.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|ComSpec|PATHEXT|LD_LIBRARY_PATH|LD_PRELOAD|PREFIX)$/i.test(key))),
  PATH: dir,
  HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
  APPDATA: local('roaming'), LOCALAPPDATA: local('local'), XDG_CONFIG_HOME: local('xdg'),
  OPENCODE_CONFIG_DIR: local('opencode'), PI_CODING_AGENT_DIR: local('pi'),
  CLAUDE_CONFIG_DIR: local('claude'), DSH_HOME: local('dsh'), CODEX_HOME: local('codex'),
  OUTFOLD_HOME: local('outfold'), OUTFOLD_CONFIG_DIR: local('config'),
  OUTFOLD_CONFIG: local('config', 'config.json'), OUTFOLD_NO_PROJECT_CONFIG: '1',
  OUTFOLD_RAW_CACHE: '0', OUTFOLD_SYNC_TOKENIZER: '1',
  OUTFOLD_RTK: '0', RTK_BIN: local('no-rtk')
};

function run(bin, args, { input, code = 0 } = {}) {
  const result = spawnSync(bin, args, { cwd: dir, env, input, timeout: 30000 });
  if (result.error) throw result.error;
  assert.equal(result.status, code, `${bin} ${args.join(' ')}: ${result.signal || result.status}\n${result.stderr}${result.stdout}`);
  return result.stdout;
}

try {
  run(process.execPath, [source, 'init', '--yes', '--host', 'codex', '--no-rtk']);
  const cli = path.join(env.OUTFOLD_HOME, 'runtime', 'bin', 'outfold.mjs');
  const doctor = JSON.parse(run(process.execPath, [cli, 'doctor', '--json']));
  assert.ok(doctor.ok && doctor.hosts.some(h => h.id === 'codex' && h.installed));
  const { hookFile } = codexAdapter.detect(env);

  for (const input of [Buffer.from('repeated line  \r\n'.repeat(8)), Buffer.from([0, 255, 128, 13, 10])]) {
    assert.deepEqual(run(process.execPath, [cli, 'filter', '--mode', 'off'], { input }), input);
  }

  env.PATH = [path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  run(process.execPath, [cli, 'run', '--', 'exit 7'], { code: 7 });

  const command = `node -e "require('node:fs').appendFileSync('calls','x'); console.log('wrapped')"`;
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
  const { hookSpecificOutput } = JSON.parse(run(process.execPath, [hookFile], { input }));
  assert.equal(hookSpecificOutput.permissionDecision, 'allow');
  const wrapped = hookSpecificOutput.updatedInput.command;
  assert.match(wrapped, /\b_exec-job\b/);
  const output = process.platform === 'win32'
    ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wrapped])
    : run(fs.existsSync('/bin/sh') ? '/bin/sh' : 'sh', ['-c', wrapped]);
  assert.equal(output.toString().trim(), 'wrapped');
  assert.equal(fs.readFileSync(local('calls'), 'utf8'), 'x');
  console.log(`Outfold smoke OK: ${process.platform}/${process.arch} ${process.version}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
