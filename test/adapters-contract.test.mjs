import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { cmdInit } from '../src/cli/commands.mjs';
import { detectAllHosts } from '../src/adapters/index.mjs';

const RAW = 'build step completed\n'.repeat(9);
const FOLDED = 'build step completed\n  ... (×8 more identical lines)\n';
const OTHER = 'another step pending\n'.repeat(4);
const SHORT = '\x1b[32mready\x1b[0m';
const snapshot = value => JSON.parse(JSON.stringify(value));

// The first block becomes the longest after a successful fold. A second
// registration must not move on to that unrelated (also compressible) block.
function blocks(text = RAW) {
  return [
    { type: 'text', text: OTHER, id: 'pending' },
    { type: 'image', mimeType: 'image/png', data: 'A'.repeat(256) },
    { type: 'text', text, id: 'completed', annotations: { priority: 1 } },
    { type: 'text', text: 'end' }
  ];
}

async function loadPlugin(entryFile) {
  try {
    return (await import(pathToFileURL(entryFile).href)).default;
  } catch (err) {
    if (err.code !== 'ERR_UNKNOWN_FILE_EXTENSION') throw err;
  }
  // Node without a TS loader: erase only the annotations in the two templates.
  // Run the installed delegate with its original imports, in the same sandbox.
  const js = fs.readFileSync(entryFile, 'utf8')
    .replaceAll(' as Record<string, unknown>', '')
    .replace(/: (?:string \| undefined|unknown|any|string)\b(?=[, )\r\n])/g, '')
    .replaceAll(': Record<string, unknown>', '');
  const copy = `${entryFile}.mjs`;
  fs.writeFileSync(copy, js);
  return (await import(pathToFileURL(copy).href)).default;
}

async function listener(name, register) {
  const hooks = [];
  await register((event, fn) => { hooks.push({ event, fn }); });
  assert.deepEqual(hooks.map(h => h.event), [name]);
  return hooks[0].fn;
}

async function checkPre(t, host, invoke, tmp) {
  const agy = host === 'agy';
  const field = agy ? 'CommandLine' : 'command';
  const args = agy
    ? { Cwd: tmp, WaitMsBeforeAsync: 750, SafeToAutoRun: false }
    : { description: 'check docs', timeout: 750, run_in_background: false };
  const pre = input => agy
    ? invoke({ toolCall: { name: 'run_command', args: input } }, 'pre-tool')
    : invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: input });
  const original = { ...args, [field]: 'rg --fixed-strings "_exec-job" "docs and notes"' };
  const first = JSON.parse(pre(original));
  const updated = agy ? first.overwrite : first.hookSpecificOutput.updatedInput;
  // An argument mentioning the marker above is not itself a wrapped command.
  assert.match(updated[field], /\s_exec-job\s/);

  await t.test('only the command field changes', () => {
    const expected = { ...original, [field]: updated[field] };
    assert.deepEqual(first, agy ? { decision: 'allow', overwrite: expected } : {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: expected }
    });
  });

  for (const [label, input] of [
    ['replaying the emitted invocation', updated],
    ['redirecting output to a file', { ...args, [field]: 'node build.mjs > build.log' }]
  ]) {
    await t.test(`${label} passes through without another job`, () => {
      const jobs = () => fs.readdirSync(path.join(tmp, 'outfold-jobs')).sort();
      const before = jobs();
      const stdout = pre(input);
      if (agy) assert.deepEqual(JSON.parse(stdout), { decision: 'allow' });
      else assert.equal(stdout, '');
      assert.deepEqual(jobs(), before);
    });
  }
}

async function checkAgyPost(t, invoke, tmp) {
  const mcp = { name: 'call_mcp_tool', args: { ToolName: 'run_checks' } };
  const post = (toolCall, result = RAW, error) => JSON.parse(invoke({ toolCall, result, error }, 'post-tool'));
  await t.test('ordinary MCP output is folded once; shell, errors and short results pass through', () => {
    const first = post(mcp);
    assert.deepEqual(first, { overwriteResult: FOLDED });
    assert.deepEqual(post(mcp, first.overwriteResult), {});
    assert.deepEqual(post({ name: 'run_command', args: { CommandLine: 'rg build' } }), {});
    assert.deepEqual(post(mcp, RAW, 'tool failed'), {});
    assert.deepEqual(post(mcp, SHORT), {});
  });
  await t.test('inner MCP read and edit are immutable with either argument spelling', () => {
    assert.deepEqual(post({ ...mcp, args: { ToolName: 'read_slices' } }), {});
    assert.deepEqual(post({ ...mcp, args: { toolName: 'apply_edits' } }), {});
  });
  await t.test('a bracketed agy-fast spill footer compresses its body once and preserves the footer verbatim', () => {
    const direct = { name: 'mcp_agy-fast_fast_run_checks', args: {} };
    const file = path.join(tmp, 'spill-1234567890123-run_checks-123456789abc.txt');
    const footer = `... [Full output saved: ${file} (9.0 KB); inspect with read_file(StartLine, EndLine) or batch_search]`;
    assert.deepEqual(post(direct), { overwriteResult: FOLDED });
    const first = post(direct, RAW + footer);
    assert.deepEqual(first, { overwriteResult: FOLDED + footer });
    assert.deepEqual(post(direct, first.overwriteResult), {});
  });
}

async function checkOpenCode(t, entryFile) {
  const plugin = await loadPlugin(entryFile);
  const after = await listener('execute.after', hook => plugin.setup({ tool: { hook } }));
  const legacy = (await plugin.server())['tool.execute.after'];
  const event = (result, extra = {}) => ({
    tool: 'call_mcp_tool', status: 'completed', input: { server: 'build' },
    result: { ...result, metadata: { log: RAW } }, ...extra
  });

  await t.test('V2 prefers the longest text over a different output, even on replay', async () => {
    const make = text => event({ content: blocks(text), output: OTHER });
    const e = make(RAW);
    await after(e);
    assert.deepEqual(e, make(FOLDED));
    await after(e);
    assert.deepEqual(e, make(FOLDED));
  });
  await t.test('V2 updates equal string mirrors together; legacy does not refold them', async () => {
    const make = text => event({ content: text, output: text });
    const e = make(RAW);
    await after(e);
    assert.deepEqual(e, make(FOLDED));
    await legacy({ tool: e.tool, args: e.input }, e.result);
    assert.deepEqual(e, make(FOLDED));
  });
  await t.test('Code Mode prefers nested output and never falls through to unrelated content', async () => {
    const make = output => event({ content: RAW, output: { output, exitCode: 0, stderr: OTHER } }, { codemode: true });
    const e = make(OTHER);
    await after(e);
    assert.deepEqual(e, make('another step pending\n  ... (×3 more identical lines)\n'));
    const json = '{\n    "id": 9007199254740993,\n    "state": "ok"\n}';
    const protectedEvent = make(json);
    await after(protectedEvent);
    assert.deepEqual(protectedEvent, make(json));
  });
  await t.test('V2 skips short primary content, unfinished, failed and file-edit events', async () => {
    const short = event({ content: SHORT, output: RAW });
    await after(short);
    assert.deepEqual(short, event({ content: SHORT, output: RAW }));
    for (const extra of [{ status: 'running' }, { status: 'error' },
      { input: { ToolName: 'fast_read_slices' } }, { tool: 'mcp_agy-fast_fast_apply_edits' }]) {
      const e = event({ content: blocks(), output: RAW }, extra);
      const before = snapshot(e);
      await after(e);
      assert.deepEqual(e, before);
    }
  });
  await t.test('legacy changes only plain output and leaves protected tools alone', async () => {
    const input = { tool: 'bash', args: { command: 'build' } };
    const response = output => ({ output, title: 'build', content: RAW, metadata: { log: RAW } });
    const out = response(RAW);
    await legacy(input, out);
    assert.deepEqual(out, response(FOLDED));
    for (const [tool, output] of [['bash', { output: RAW }], ['bash', SHORT], ['read_file', RAW], ['edit', RAW]]) {
      const untouched = response(output);
      const before = snapshot(untouched);
      await legacy({ ...input, tool }, untouched);
      assert.deepEqual(untouched, before);
    }
  });
}

async function checkPi(t, entryFile) {
  const plugin = await loadPlugin(entryFile);
  const after = await listener('tool_result', on => plugin({ on }));
  const event = () => ({
    toolName: 'call_mcp_tool', input: {}, isError: false, content: blocks(),
    structuredContent: { log: RAW, status: 'completed' }, details: { log: RAW }
  });
  await t.test('only the primary text is patched, even when a second extension sees the patch', async () => {
    const e = event();
    const patch = await after(e);
    assert.deepEqual(e, event());
    assert.deepEqual(patch, { content: blocks(FOLDED), structuredContent: event().structuredContent });
    const replay = { ...e, ...patch };
    const before = snapshot(replay);
    assert.equal(await after(replay), undefined);
    assert.deepEqual(replay, before);
  });
  await t.test('errors, edits, non-text and short content return no patch', async () => {
    for (const extra of [
      { isError: true }, { input: { toolName: 'fast_apply_edits' } }, { toolName: 'mcp_agy-fast_fast_apply_edits' },
      { content: [{ type: 'image', data: RAW }] }, { content: [{ type: 'text', text: SHORT }] }
    ]) {
      const e = { ...event(), ...extra };
      const before = snapshot(e);
      assert.equal(await after(e), undefined);
      assert.deepEqual(e, before);
    }
  });
}

async function checkDsh(t, pluginFile) {
  const plugin = await import(pathToFileURL(pluginFile).href);
  const after = await listener('tools/post-execute', on => plugin.apply({ on }));
  const accept = () => ({ kind: 'accept', additionalContexts: [{ role: 'user', content: blocks() }] });
  async function post(decision, execFields = {}, resultFields = {}) {
    const exec = { name: 'call_mcp_tool', arguments: {}, ...execFields };
    const result = { content: blocks(), isError: false, ...resultFields };
    const before = snapshot([exec, result, decision]);
    let calls = 0;
    const out = await after(exec, result, async () => { calls++; return decision; });
    assert.equal(calls, 1);
    assert.deepEqual([exec, result, decision], before);
    return out;
  }
  await t.test('decision content wins over result content; sibling fields survive', async () => {
    const decision = { ...accept(), content: blocks(), metadata: { trace: 'upstream' } };
    const out = await post(decision, {}, { content: [{ type: 'text', text: OTHER }] });
    assert.deepEqual(out, { ...decision, content: blocks(FOLDED) });
  });
  await t.test('result content is a fallback only; replay leaves the next decision intact', async () => {
    const first = await post(accept());
    assert.deepEqual(first, { ...accept(), content: blocks(FOLDED) });
    assert.equal(await post(first), first);
  });
  await t.test('parent, error, rejection, value and empty content each await next exactly once', async () => {
    const d = { ...accept(), content: blocks() };
    for (const [decision, exec, result] of [
      [d, { parent: { name: 'outer' } }], [d, {}, { isError: true }], [d, { name: 'mcp_fs_edit_file' }],
      [d, { arguments: { tool_name: 'read_file' } }],
      [{ ...d, kind: 'reject' }], [{ ...d, value: 0 }], [{ ...d, content: [] }],
      [{ ...d, content: [{ type: 'image', data: RAW }, { type: 'text', text: SHORT }] }]
    ]) assert.equal(await post(decision, exec, result), decision);
  });
  await t.test('a failing next propagates its original error without retrying', async () => {
    const failure = new Error('downstream');
    let calls = 0, thrown;
    try {
      await after({ name: 'bash' }, { content: blocks() }, async () => { calls++; throw failure; });
    } catch (err) { thrown = err; }
    assert.equal(calls, 1);
    assert.equal(thrown, failure);
  });
}

test('installed host delegate contracts', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-contracts-'));
  const previous = process.env;
  try {
    // No client discovery on the real PATH: agy installation can invoke the client.
    // Imported delegates resolve their configuration and storage via process.env.
    const env = {
      ...Object.fromEntries(Object.entries(previous).filter(([key]) => /^(SystemRoot|windir|LD_LIBRARY_PATH|LD_PRELOAD)$/i.test(key))),
      HOME: tmp, USERPROFILE: tmp, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PATH: tmp,
      OUTFOLD_HOME: path.join(tmp, 'app data'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'config'),
      OUTFOLD_NO_PROJECT_CONFIG: '1', OUTFOLD_RTK: '0', OUTFOLD_RAW_CACHE: '0', OUTFOLD_SYNC_TOKENIZER: '1'
    };
    process.env = env;
    cmdInit({ yes: true, hostsFilter: ['agy', 'claude', 'codex', 'opencode', 'pi', 'dsh'], env });
    const states = Object.fromEntries(detectAllHosts(env).map(({ state }) => [state.id, state]));
    // Only the fixture hooks run from here on. Give them the same Node and
    // shell search path as the test runner, after the isolated installer ran.
    env.PATH = [path.dirname(process.execPath), previous.PATH || previous.Path].filter(Boolean).join(path.delimiter);
    const hook = file => (payload, ...args) => {
      const run = spawnSync(process.execPath, [file, ...args], {
        cwd: tmp, env, input: JSON.stringify(payload), encoding: 'utf8'
      });
      assert.equal(run.status, 0, run.error?.message || run.stderr);
      return run.stdout;
    };
    const agy = hook(path.join(states.agy.installDir, 'scripts', 'hook.mjs'));
    for (const host of ['agy', 'claude', 'codex']) {
      const invoke = host === 'agy' ? agy : hook(states[host].hookFile);
      await t.test(`${host} pre`, t => checkPre(t, host, invoke, tmp));
    }
    await t.test('agy post', t => checkAgyPost(t, agy, tmp));
    await t.test('OpenCode', t => checkOpenCode(t, states.opencode.entryFile));
    await t.test('Pi', t => checkPi(t, states.pi.entryFile));
    await t.test('DSH', t => checkDsh(t, states.dsh.pluginFile));
    await t.test('a missing runtime must not prevent loading the post-only delegates', async () => {
      const broken = file => {
        const name = file + '.missing' + path.extname(file);
        const src = fs.readFileSync(file, 'utf8');
        const absent = src.replaceAll('/post-filter.mjs', '/not-installed.mjs');
        assert.notEqual(absent, src);
        fs.writeFileSync(name, absent);
        return name;
      };
      const oc = await loadPlugin(broken(states.opencode.entryFile));
      const after = await listener('execute.after', hook => oc.setup({ tool: { hook } }));
      const e = { tool: 'bash', status: 'completed', result: { content: RAW } };
      await after(e);
      assert.equal(e.result.content, RAW);
      const pi = await loadPlugin(broken(states.pi.entryFile));
      const post = await listener('tool_result', on => pi({ on }));
      assert.equal(await post({ toolName: 'bash', content: blocks() }), undefined);
      const dsh = await import(pathToFileURL(broken(states.dsh.pluginFile)).href);
      const middleware = await listener('tools/post-execute', on => dsh.apply({ on }));
      const decision = { kind: 'accept', content: blocks() };
      assert.equal(await middleware({ name: 'bash' }, {}, async () => decision), decision);
    });
  } finally {
    process.env = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
