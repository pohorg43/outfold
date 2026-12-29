import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { buildWrappedCommand, formatWrappedInvocation } from '../src/core/runner.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';
import { detectAlreadyFiltered, isAlreadyWrappedCommand } from '../src/policy/foreign-filters.mjs';
import { classifyShellCommand, hasTopLevelFileRedirect, isStreamingCommand } from '../src/policy/shell-policy.mjs';
import { shouldDelegateToRtk } from '../src/integrations/rtk.mjs';

const footer = '... [Full output saved: /demo/output.txt (9.2 KB); inspect with read_file(StartLine, EndLine) or batch_search]';
const padded = Array.from({ length: 5 }, (_, i) => `Line ${i}        output`).join('\n');

test('agy-fast spill compresses preview body in smart mode while keeping footer verbatim and never creating raw recall', () => {
  const engine = createEngine(normalizeConfig({}, 'agy'));
  const spill = `${padded}\n${footer}`;
  const winFooter = footer.replace('/demo/output.txt', 'C:\\Demo [1]\\my output.txt');
  const winSpill = `${padded}\r\n${winFooter}\r\n`;
  assert.deepEqual(engine.process(padded).rules, ['col-padding']);

  // Trailing bracketed agy-fast footers: smart mode folds the preview body only, preserves footer & creates no raw cache.
  for (const [text, expectedFooter] of [[spill, footer], [winSpill, winFooter]]) {
    assert.equal(detectAlreadyFiltered(text), 'foreign-spill');
    const smart = engine.process(text, { mode: 'smart', cmd: 'call_mcp_tool:fast_batch_search' });
    assert.equal(smart.changed, true);
    assert.deepEqual(smart.rules, ['col-padding']);
    assert.equal(smart.rawPath, '');
    assert.ok(smart.text.includes(expectedFooter));
    // Replay is idempotent.
    const replay = engine.process(smart.text, { mode: 'smart', cmd: 'call_mcp_tool:fast_batch_search' });
    assert.equal(replay.changed, false);
    assert.equal(replay.text, smart.text);

    // Lossless mode stays verbatim.
    const loss = engine.process(text, { mode: 'lossless', cmd: 'call_mcp_tool:fast_batch_search' });
    assert.equal(loss.changed, false);
    assert.equal(loss.text, text);
    assert.deepEqual(loss.rules, []);
    assert.equal(loss.rawPath, '');
  }

  // Non-bracketed / non-trailing spill markers bypass in both smart and lossless.
  for (const text of [
    spill.replace('... [Full', 'Full'),
    `Full output saved: log.txt\n${padded}`
  ]) {
    assert.equal(detectAlreadyFiltered(text), 'foreign-spill');
    for (const mode of ['smart', 'lossless']) {
      const r = engine.process(text, { mode, cmd: 'call_mcp_tool:fast_batch_search' });
      assert.equal(r.text, text);
      assert.equal(r.changed, false);
      assert.deepEqual(r.rules, []);
      assert.equal(r.rawPath, '');
    }
  }
  assert.ok(engine.process(spill, { allowRefold: true }).rules.includes('col-padding'));
});

test('documentation, malformed footers and prose do not disable folding', () => {
  for (const line of [
    `Example: ${footer}`, `\`${footer}\``, `${footer} is a marker`,
    'Full output saved: describes the following field',
    '... [Full output saved: /demo/output.txt]', footer.replace('9.2 KB', 'some size'),
    footer.replace('or batch_search]', 'or batch_search'), footer.replace('output.txt', 'out\nput.txt')
  ]) assert.equal(detectAlreadyFiltered(`${padded}\n${line}`), null, line);
});

const job = "'/bin/node' '/home/dev/.outfold/runtime/bin/outfold.mjs' _exec-job '/tmp-j/j.json'";

function expectReason(cmd, reason) {
  assert.deepEqual(classifyShellCommand(cmd), { wrap: reason === 'eligible', reason }, cmd);
}

test('formatter output passes through a repeated pre-hook before any RTK lookup', () => {
  const config = { mode: 'smart', integrations: { rtk: { enabled: true, rewrite: true } } };
  const env = { get RTK_BIN() { throw new Error('unexpected RTK lookup'); } };
  for (const outerShell of ['sh', 'powershell', 'cmd', 'bash']) {
    const isWin = outerShell !== 'sh';
    const root = isWin ? "C:\\User's $Dir" : "/home/user's dir";
    const cmd = formatWrappedInvocation({
      nodeBin: `${root}/bin/${isWin ? 'node.exe' : 'node'}`, binScript: `${root}/runtime/bin/outfold.mjs`,
      jobFile: `${root}/outfold-jobs/j-1.json`, outerShell, isWin, nodeOnPath: false
    });
    assert.ok(cmd, outerShell);
    assert.deepEqual(buildWrappedCommand(cmd, { config, env, outerShell }), {
      rewritten: null, mode: 'passthrough', method: 'already-wrapped'
    });
  }
});

test('another pre-hook recognizes jobs in executable position across shell quoting styles', () => {
  for (const cmd of [
    formatWrappedInvocation({ nodeBin: '/bin/node', binScript: '/home/dev/.outfold/runtime/bin/outfold.mjs', jobFile: '/tmp-j/j.json', host: 'agy', isWin: false }),
    job, `git status && ${job}`, `git status || (${job})`, `cd src; ${job} | cat`, `echo x\n${job}`,
    String.raw`'/opt/Dan'\''s tools/node' '/opt/Dan'\''s tools/bin/outfold.mjs' _exec-job '/tmp/a b.json'`,
    String.raw`& 'C:\path''s\node.exe' 'C:\My Home\bin\outfold.mjs' _exec-job 'C:\tmp\j.json'`,
    String.raw`node "C:\Users\dev\outfold\runtime\bin\outfold.mjs" _exec-job "C:\tmp\j.json"`,
    '"C:/Program Files/node.exe" "D:/data/bin/outfold.mjs" _exec-job "D:/jobs/a b.json"',
    `& "C:/Program Files/node.exe" "C:/data/bin/outfold.mjs" _exec-job "C:/tmp/j.json"`,
    String.raw`cmd.exe /d /s /c "node "D:\Program Files\bin\outfold.mjs" _exec-job "D:\tmp\job.json""`,
    String.raw`cmd.exe /d /s /c ""C:\Program Files\node.exe" "D:\bin\outfold.mjs" _exec-job "D:\tmp\job.json""`,
    `bash -c "${job}" arg0`, `pwsh -Command "& 'C:/node.exe' 'D:/bin/outfold.mjs' _exec-job 'D:/tmp/j.json'"`,
    `env A=1 ${job}`, 'sudo /usr/local/bin/outfold run -- ls', 'tokf run git status',
    'command token-saver run -- pytest', 'git status; claude-codex-token-saver run -- ls'
  ]) {
    assert.equal(isAlreadyWrappedCommand(cmd), true, cmd);
    expectReason(cmd, 'already-wrapped');
  }
});

test('mentions of wrappers, job arguments and lookalike executables are data', () => {
  for (const cmd of [
    `rg ${job}`, `rg "git status; ${job}" README`, 'rg "outfold run" README',
    'node -e "console.log(\'tokf run git status\')"', 'grep token-saver run',
    'outfold-helper run', 'rtk git diff', 'git status # outfold run -- ls',
    'node /tools/bin/outfold.mjs _exec-job', 'node /tools/bin/outfold.mjs _exec-job-extra job',
    'node /tools/bin/outfold.mjs.bak _exec-job job', 'node helper.mjs /bin/outfold.mjs _exec-job job'
  ]) {
    assert.equal(isAlreadyWrappedCommand(cmd), false, cmd);
    expectReason(cmd, 'eligible');
  }
});

test('direct argv recognizes live readers and bare REPLs, never shell text inside data', () => {
  for (const argv of [
    ['/usr/bin/tail', '--follow=name', 'app.log'], ['tail', '-F', 'app.log'], ['tail', '-qf', 'x'],
    ['Get-Content', 'a b.log', '-Wait'], ['get-content', '-wait', '-Path', 'a.log'],
    ['journalctl', '-fu', 'service'], ['sudo', 'journalctl', '--follow'],
    ['docker', 'compose', 'logs', '-f'], ['kubectl', '-n', 'prod', 'logs', '--follow=true', 'pod'],
    ['adb', '-s', 'serial', 'logcat', '-T', '5'], ['adb', '-d', 'logcat'],
    ['C:\\Program Files\\node.exe'], ['python3'], ['watch', 'date'], ['less', 'report.txt'], ['node', '-i'],
    ['sh', '-c', 'tail -f "$1"', 'sh', 'path with spaces'], ['pwsh', '-Command', 'Get-Content', 'file', '-Wait']
  ]) assert.equal(isStreamingCommand(argv), true, JSON.stringify(argv));
  for (const argv of [
    [], ['node', '-e', 'tail -f a; Get-Content -Wait > out'], ['node', 'x', '>', 'file'],
    ['sh', '-c', 'echo "$1"', 'sh', 'tail -f log'], ['pwsh', '-File', 'x.ps1', '-Command', 'tail -f log'],
    ['node', '-e', 'console.log(process.argv)', '-i'], ['vim', '--version'],
    ['rg', 'tail', '-f', 'pattern'], ['tail', 'file -f'], ['tail', '--', '-f'], ['tail', '-n', '5'],
    ['Get-Content', 'app.log -Wait'], ['Get-Content', 'file', '-Wait:$false'], ['Get-Content', 'file'],
    ['docker', 'compose', '-f', 'compose.yml', 'logs'], ['docker', 'run', 'echo', 'logs', '-f'],
    ['kubectl', 'logs', '--follow=false'], ['adb', 'logcat', '-t', '5'], ['adb', 'logcat', '--dump']
  ]) assert.equal(isStreamingCommand(argv), false, JSON.stringify(argv));
});

test('a follower in a live segment prevents capture of the entire shell command', () => {
  for (const cmd of [
    'tail -f mylog', 'Get-Content app.log -Wait', 'Get-Content -Wait "my app.log" | Select-String ok',
    'git status && env A=1 tail --follow=descriptor app.log', 'git status & tail -f app.log',
    'git status\r\n(journalctl -f)', 'set -e; docker logs --follow api',
    'pwsh -NoProfile -Command "Get-Content app.log -Wait"', "bash -lc 'tail --follow=name app.log'"
  ]) expectReason(cmd, 'interactive-or-streaming');
  for (const cmd of [
    'node -e "console.log(\'tail -f | Get-Content -Wait\')"', 'rg "Get-Content -Wait"',
    'git status # tail -f app.log', 'tail -n 10 app.log', 'adb logcat -d', 'findstr /n err file'
  ]) expectReason(cmd, 'eligible');
});

test('redirect checks cross LF and CRLF but respect quotes, escapes, comments and fd duplication', () => {
  for (const cmd of [
    'node x > out.txt', 'echo x\nnode x > out.txt',
    'echo x\nnode x &> "a b"', 'node x 2>&1\nnode y >|out', 'node x > file 2>&1',
    'git diff > patch.diff && rm -f tmp'
  ]) {
    assert.equal(hasTopLevelFileRedirect(cmd), true, cmd);
    expectReason(cmd, 'file-redirect');
  }
  // Intermediate redirects followed by a non-trivial producer wrap safely while staying excluded from RTK.
  for (const cmd of [
    'node x 2>>err.log\r\ngit status',
    `TMPF=$(mktemp) && (unset LD_PRELOAD; su -c 'cat /odm/firmware/tfa98xx.cnt') > "$TMPF" && python3 - "$TMPF" <<'EOF'\nprint(1)\nEOF`,
    'TMPF=$(mktemp) && cmd1 > "$TMPF" && python3 "$TMPF" && rm -f "$TMPF"'
  ]) {
    assert.equal(hasTopLevelFileRedirect(cmd), true, cmd);
    assert.equal(shouldDelegateToRtk(cmd), false, cmd);
    expectReason(cmd, 'eligible');
  }
  for (const cmd of [
    'set -e\ncd /tmp\nnpm test', 'echo x\nnode x 2>&1 | head', 'node x 2>&-\ngit status',
    "node -e 'console.log(1 > 0)'\nrg 'a->b' 2>/dev/null", 'git status # > file\nnode x',
    'rg "line 1\n> line 2" file', 'rg x\\>y', 'node x |& head', 'rg "<<EOF" file'
  ]) {
    assert.equal(hasTopLevelFileRedirect(cmd), false, cmd);
    expectReason(cmd, 'eligible');
  }
  expectReason('nohup node srv.js &', 'background');
});

test('opaque heredocs cannot supply a wrapper, redirect, or RTK candidate to policy', () => {
  // Closed POSIX heredocs are safe to wrap in sh/bash, while bodies stay opaque to policy and RTK.
  for (const cmd of [
    `cat <<'EOF'\n${job}\nnode x > file\ntail -f log\nEOF`,
    `git status && cat <<-END\r\n\t${job}\r\n\tEND`
  ]) {
    assert.equal(isAlreadyWrappedCommand(cmd), false, cmd);
    assert.equal(hasTopLevelFileRedirect(cmd), false, cmd);
    assert.equal(shouldDelegateToRtk(cmd), false, cmd);
    expectReason(cmd, 'eligible');
  }
  // Unclosed heredocs, bash here-strings (<<<), and PowerShell here-strings remain passthrough.
  for (const cmd of [
    `cat <<END\n${job}`,
    'grep foo <<< "bar"',
    `$message = @"\n${job}\nnode > out\n"@`
  ]) {
    assert.equal(isAlreadyWrappedCommand(cmd), false, cmd);
    assert.equal(hasTopLevelFileRedirect(cmd), false, cmd);
    expectReason(cmd, 'heredoc');
  }
  // Redirects on the heredoc header line and streaming commands after the closing delimiter are still caught.
  expectReason("cat > out.java <<'JAVA'\nclass A {}\nJAVA", 'file-redirect');
  expectReason("cat <<'JAVA' > out.java\nclass A {}\nJAVA", 'file-redirect');
  expectReason("python3 - <<'PY'\nprint(1)\nPY\ntail -f app.log", 'interactive-or-streaming');
});
