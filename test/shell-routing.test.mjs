import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envValue, IS_WIN } from '../src/config/paths.mjs';
import { findExecutable } from '../src/adapters/runtime.mjs';
import { findRtkBin } from '../src/integrations/rtk.mjs';
import { canWrapShell, commandSpec, findWindowsBash, formatWrappedInvocation } from '../src/core/shells.mjs';
import { buildWrappedCommand } from '../src/core/runner.mjs';
import { classifyShellCommand } from '../src/policy/shell-policy.mjs';

const win = { isWin: true, env: { Path: '', ComSpec: 'C:\\OS Files\\cmd.exe' } };
const psText = spec => {
  assert.equal(spec.args.at(-2), '-EncodedCommand');
  return Buffer.from(spec.args.at(-1), 'base64').toString('utf16le');
};

test('PATH lookup is case insensitive for Windows snapshots only', () => {
  const mixed = { Path: path.dirname(process.execPath) };
  assert.equal(envValue(mixed, 'PATH', true), mixed.Path);
  assert.equal(envValue(mixed, 'PATH', false), undefined);
  assert.equal(envValue({ ...mixed, PATH: '' }, 'PATH', true), '');
  assert.equal(Boolean(findExecutable(['node'], [], mixed)), IS_WIN);
  assert.equal(findRtkBin({ PATH: mixed.Path, RTK_BIN: '' }), null);
  if (IS_WIN) assert.equal(findRtkBin({ Rtk_Bin: process.execPath }), process.execPath);
});

test('an explicit job shell wins, otherwise inherit the host config; argv is never a script', () => {
  const opts = { ...win, config: { windowsShell: 'cmd' } };
  const cmd = commandSpec('echo ok', opts);
  assert.equal(cmd.bin, win.env.ComSpec);
  assert.equal(cmd.verbatim, true);
  assert.deepEqual(cmd.args, ['/d', '/s', '/c', '"echo ok"']);
  assert.match(psText(commandSpec('Write-Output ok', { ...opts, windowsShell: 'powershell' })), /Write-Output ok/);
  assert.deepEqual(commandSpec(['C:\\Program Files\\node.exe', '-e', 'console.log(42)'], opts), {
    bin: 'C:\\Program Files\\node.exe', args: ['-e', 'console.log(42)']
  });
});

test('PowerShell syntax beats ambiguous cmd builtins, and a successful cmdlet beats stale LASTEXITCODE', () => {
  const script = 'type README.md | Select-Object -First 1';
  const text = psText(commandSpec(script, win));
  assert.ok(text.includes(script));
  assert.match(text, /\$__of_ok = \$\?[\s\S]+if \(\$__of_ok\) \{ exit 0 \}[\s\S]+exit \[int\]\$__of_ec/);
  assert.equal(commandSpec('dir /b', win).bin, win.env.ComSpec);
  assert.equal(commandSpec('echo %USERPROFILE%', win).bin, win.env.ComSpec);
  assert.equal(canWrapShell('Get-Item . && Get-Date', { ...win, outerShell: 'powershell' }), false);
});

test('an unknown host shell never translates dialect-specific expressions', () => {
  for (const cmd of ['[[ -e f ]] && git status', 'shopt -s nullglob; ls', 'set -gx X 1; ls',
    'source .env; git status', 'grep needle /dev/null &>/dev/null', 'print -l **/*.mjs', 'echo x |& grep y']) {
    assert.equal(canWrapShell(cmd, { isWin: false }), false, cmd);
  }
  for (const cmd of ['where node', 'Get-ChildItem . | Format-Table', 'echo %PATH%', 'dir /b', 'a && b']) {
    assert.equal(canWrapShell(cmd, win), false, cmd);
  }
  for (const isWin of [false, true]) assert.equal(canWrapShell('git status --short', { isWin }), true);
  assert.equal(buildWrappedCommand('[[ -d src ]] && git status', { config: { mode: 'smart' } }).rewritten, null);

  // Quoted strings and closed heredoc bodies must not trigger false posix-dialect-syntax rejections.
  for (const cmd of [
    `python3 -c 'import glob; print(glob.glob("**/*.h"))'`,
    `sed -i 's/a/((b))/g' file.java`,
    `git commit -m "track vendor.audio.{fluence,dynamic_ecns}.enable"`,
    `python3 - <<'PY'\nimport glob\nglob.glob('**/*.h')\nx = ((1, 2))\nsource = 1\nPY`
  ]) {
    assert.equal(canWrapShell(cmd, { isWin: false }), true, cmd);
  }
  // Real bash/zsh syntax and expansions remain rejected.
  for (const cmd of [
    'comm -12 <(git diff --name-only | sort) <(ls | sort)',
    'echo "${!arr[@]}"',
    'echo "$BASH_VERSION"',
    "echo $'a\\nb'"
  ]) {
    assert.equal(canWrapShell(cmd, { isWin: false }), false, cmd);
  }
  // Windows rejects POSIX heredocs under PowerShell/cmd.
  const heredocCmd = "python3 - <<'PY'\nprint(1)\nPY";
  assert.equal(canWrapShell(heredocCmd, { ...win, outerShell: 'powershell' }), false);
  assert.equal(canWrapShell(heredocCmd, { ...win, outerShell: 'cmd' }), false);
});

const paths = {
  nodeBin: 'C:\\Program Files\\node.exe', binScript: "C:\\Users\\O'Brien $Dev\\bin\\outfold.mjs",
  jobFile: 'C:\\tmp & jobs\\j-1.json', isWin: true, nodeOnPath: false
};

test('outer invocation syntax follows the shell, never the host when explicitly supplied', () => {
  const wrap = (outerShell, options) => formatWrappedInvocation({ ...paths, host: 'claude', outerShell, ...options });
  const ps = wrap('powershell');
  assert.ok(ps.startsWith('& "C:/Program Files/node.exe" '));
  assert.ok(ps.includes("'C:/Users/O''Brien $Dev/bin/outfold.mjs'"));
  assert.ok(wrap('bash').includes("'C:/Users/O'\\''Brien $Dev/bin/outfold.mjs'"));
  assert.ok(wrap('cmd').startsWith('"C:/Program Files/node.exe" '));
  for (const shell of ['bash', 'cmd', 'powershell']) {
    assert.equal(classifyShellCommand(wrap(shell)).reason, 'already-wrapped');
  }
  assert.equal(wrap(''), null);
  assert.equal(wrap('', { nodeOnPath: true }), null);
  for (const jobFile of ['C:\\tmp\\%temp%\\job.json', 'C:\\tmp\\!name!\\job.json']) {
    assert.equal(wrap('cmd', { jobFile }), null);
    assert.ok(wrap('powershell', { jobFile }));
  }
  for (const jobFile of ['\\\\server\\share\\job.json', '\\\\?\\C:\\long\\job.json']) {
    assert.ok(wrap('powershell', { jobFile }).includes(jobFile));
    assert.ok(wrap('cmd', { jobFile }).includes(jobFile));
    assert.equal(wrap('bash', { jobFile }), null);
  }
});

// These checks execute real installed interpreters, not just generated strings.
const shells = IS_WIN ? ['powershell', 'pwsh', 'cmd', 'bash'] : ['sh', 'bash', 'zsh', 'fish'];
for (const shell of shells) {
  const shellBin = shell === 'sh' ? '/bin/sh'
    : IS_WIN && shell === 'bash' ? findWindowsBash() : findExecutable([shell]);
  const required = shell === 'sh' || (IS_WIN && ['cmd', 'powershell'].includes(shell));
  test(`native ${shell}: quoted job paths reach node unchanged without node on PATH`, {
    skip: !shellBin && !required && `${shell} not installed`
  }, () => {
    assert.ok(shellBin);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "job $dir & O'Brien "));
    try {
      const binScript = path.join(tmp, 'outfold.mjs');
      const jobFile = path.join(tmp, 'test file.json');
      fs.writeFileSync(binScript, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
      const outerShell = shell === 'pwsh' ? 'powershell' : shell;
      const cmd = formatWrappedInvocation({ nodeBin: process.execPath, binScript, jobFile, outerShell, nodeOnPath: false });
      assert.ok(cmd);
      const args = outerShell === 'powershell' ? ['-NoProfile', '-NonInteractive', '-Command', cmd]
        : shell === 'cmd' ? ['/d', '/s', '/c', `"${cmd}"`] : ['-c', cmd];
      const env = { ...process.env, PATH: tmp };
      const r = spawnSync(shellBin, args, { env, windowsVerbatimArguments: shell === 'cmd', encoding: 'utf8', timeout: 15000 });
      assert.equal(r.status, 0, r.error?.message || r.stderr);
      const [op, job] = JSON.parse(r.stdout);
      assert.equal(op, '_exec-job');
      assert.equal(path.normalize(job), jobFile);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  if (IS_WIN && ['powershell', 'pwsh'].includes(shell) && shellBin) {
    test(`native ${shell}: last successful cmdlet clears stale native exit, last native failure keeps 7`, () => {
      for (const [code, cmd] of [[0, 'cmd /d /c exit 7; Write-Output ok'], [7, 'cmd /d /c exit 7']]) {
        const spec = commandSpec(cmd, { windowsShell: 'powershell' });
        const r = spawnSync(shellBin, spec.args, { encoding: 'utf8', timeout: 15000 });
        assert.equal(r.status, code, r.error?.message || r.stderr);
      }
    });
  }
}
