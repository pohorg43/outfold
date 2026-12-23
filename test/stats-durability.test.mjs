import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { recordStat, readTotals } from '../src/storage/stats-store.mjs';
import { enqueueStat } from '../src/storage/stats-journal.mjs';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const lines = log => fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(s => JSON.parse(s));
const stat = { rawChars: 11, outChars: 5, savedChars: 6, skipTokenizer: true };
function isolated(title, run) {
  test(title, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-commit-'));
    const env = { ...process.env, OUTFOLD_HOME: home };
    const state = path.join(home, 'state');
    const put = cmd => recordStat({ ...stat, cmd }, env);
    try {
      put('a');
      run({ env, state, put, dir: path.join(state, 'stats-pending'), log: path.join(state, 'stats.jsonl'),
        mirror: path.join(state, 'totals.json'), check: path.join(state, 'stats-checkpoint.json') });
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
}

// Legacy writers read, increment and overwrite totals, unaware of checkpoints.
function legacy(log, mirror, cmd) {
  const totals = read(mirror);
  delete totals._commit;
  fs.appendFileSync(log, JSON.stringify({ ...lines(log)[0], cmd }) + '\n');
  totals.cmds++;
  totals.rawChars += 11;
  totals.savedChars += 6;
  fs.writeFileSync(mirror, JSON.stringify(totals));
}

isolated('a newer legacy mirror survives the next write', ({ put, log, mirror }) => {
  legacy(log, mirror, 'b');
  put('c');
  assert.deepEqual(lines(log).map(r => r.cmd), ['a', 'b', 'c']);
  assert.equal(read(mirror).cmds, 3);
  assert.equal(read(mirror).rawChars, 33);
});

for (const cmd of ['b', 'different length']) {
  isolated(`replay checks bytes, not just append length: ${cmd}`, ({ put, env, log, mirror }) => {
    const append = fs.appendFileSync;
    let stopped;
    try {
      fs.appendFileSync = (file, line) => { stopped = line; throw new Error('interrupted'); };
      put('x');
    } finally { fs.appendFileSync = append; }
    assert.equal(JSON.parse(stopped).cmd, 'x');
    const start = fs.statSync(log).size;
    legacy(log, mirror, cmd);
    assert.equal(fs.statSync(log).size - start === Buffer.byteLength(stopped), cmd === 'b');
    assert.equal(readTotals(env).cmds, 3);
    assert.deepEqual(lines(log).map(r => r.cmd), ['a', cmd, 'x']);
    assert.equal(read(mirror).savedChars, 18);
    put('d');
    assert.equal(read(mirror).cmds, 4);
  });
}

isolated('after mirror publication a damaged checkpoint cannot duplicate the pending commit', ({ put, log, env, dir, check, mirror }) => {
  const unlink = fs.unlinkSync;
  try {
    fs.unlinkSync = file => {
      if (path.dirname(file) === dir && file.endsWith('.json')) throw new Error('interrupted');
      unlink(file);
    };
    put('b');
  } finally { fs.unlinkSync = unlink; }
  assert.equal(read(mirror).cmds, 2);
  assert.ok(fs.readdirSync(dir).some(name => name.endsWith('.json')));
  fs.writeFileSync(check, '{');
  const totals = readTotals(env);
  assert.equal(totals.cmds, 2);
  assert.ok(!Object.hasOwn(totals, '_commit'));
  assert.deepEqual(lines(log).map(row => row.cmd), ['a', 'b']);
  put('c');
  assert.equal(read(mirror).cmds, 3);
});

isolated('bad published rows are isolated; healthy rows continue', ({ dir, put, log, mirror }) => {
  for (const data of ['{', 'null', '{"ts":1,"rules":{}}']) {
    fs.writeFileSync(path.join(dir, `1-${randomUUID()}.0.json`), data, { mode: 0o600 });
  }
  put('b');
  put('c');
  assert.deepEqual(lines(log).map(r => r.cmd), ['a', 'b', 'c']);
  assert.equal(read(mirror).cmds, 3);
});

isolated('one busy owner marker cannot stall subsequent writers', ({ dir, put, mirror }) => {
  const rmdir = fs.rmdirSync;
  let injected = false;
  try {
    fs.rmdirSync = file => {
      if (!injected && path.dirname(file) === path.join(dir, 'lock')) {
        injected = true;
        throw Object.assign(new Error('retry'), { code: 'EBUSY' });
      }
      rmdir(file);
    };
    syncBuiltinESMExports();
    put('b');
    put('c');
  } finally { fs.rmdirSync = rmdir; syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.equal(read(mirror).cmds, 3);
});

isolated('a peer arriving at the budget boundary is drained without an API read', ({ put, mirror, log }) => {
  const append = fs.appendFileSync;
  const clock = Object.getOwnPropertyDescriptor(performance, 'now');
  let elapsed = 0;
  try {
    Object.defineProperty(performance, 'now', { configurable: true, value: () => elapsed });
    fs.appendFileSync = (...args) => {
      fs.appendFileSync = append;
      put('peer');
      elapsed = 1000;
      append(...args);
    };
    put('owner');
  } finally {
    fs.appendFileSync = append;
    if (clock) Object.defineProperty(performance, 'now', clock);
    else delete performance.now;
  }
  assert.equal(read(mirror).cmds, 3);
  assert.deepEqual(lines(log).map(r => r.cmd), ['a', 'owner', 'peer']);
});

isolated('worker startup already has a recoverable row; a failed launch is skipped once', ({ state, dir, env, log }) => {
  let published;
  const row = { ts: Date.now(), rawChars: 11, cmd: 'pending', tokenStatus: 'skipped' };
  enqueueStat({ stateDir: state }, row, id => {
    const file = fs.readdirSync(dir).find(name => name.startsWith(id) && name.endsWith('.json'));
    if (file) published = read(path.join(dir, file));
    return 0;
  });
  assert.deepEqual(published, row);
  assert.equal(readTotals(env).cmds, 2);
  assert.deepEqual(lines(log).map(r => r.cmd), ['a', 'pending']);
});

isolated('a sweep removes only expired private stages, abandoned lock candidates and orphan token results', ({ dir, put }) => {
  const dead = process.pid === 900001 ? 900002 : 900001;
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  const write = name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '{}', { mode: 0o600 });
    fs.utimesSync(file, old, old);
    return file;
  };
  const owner = `${dead}-${randomUUID()}`;
  const candidate = path.join(dir, `lock.${owner}`);
  fs.mkdirSync(path.join(candidate, owner), { recursive: true, mode: 0o700 });
  fs.utimesSync(candidate, old, old);
  const fresh = write(`stage-${dead}-${randomUUID()}.tmp`);
  fs.utimesSync(fresh, new Date(), new Date());
  const pending = `2-${randomUUID()}`;
  const remove = [candidate, write(`stage-${dead}-${randomUUID()}.tmp`), write(`1-${randomUUID()}.${dead}.tokens`)];
  const keep = [fresh, write(`stage-${process.pid}-${randomUUID()}.tmp`), write('notes.tmp'),
    write(`${pending}.${process.pid}.starting.json`), write(`${pending}.${dead}.tokens`)];
  const kill = process.kill, homedir = os.homedir;
  try {
    process.kill = pid => {
      if (pid === dead) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    };
    os.homedir = () => path.dirname(dir);
    put('b');
    for (const file of remove) assert.equal(fs.existsSync(file), false, file);
    for (const file of keep) assert.equal(fs.existsSync(file), true, file);
  } finally { process.kill = kill; os.homedir = homedir; }
});

isolated('a worker can publish exact counts and exit after the directory was listed', ({ env, state, dir, log }) => {
  const dead = process.pid === 900001 ? 900002 : 900001;
  const row = { ts: Date.now(), rawChars: 11, cmd: 'worker', tokenStatus: 'skipped' };
  let id, published = false;
  enqueueStat({ stateDir: state }, row, key => { id = key; return dead; });
  const kill = process.kill;
  try {
    process.kill = (pid, sig) => {
      if (pid !== dead || sig !== 0) return true;
      if (!published) {
        fs.writeFileSync(path.join(dir, `${id}.${dead}.tokens`), JSON.stringify({
          tokenStatus: 'exact', tokenizer: 'cl100k_base', rawTokens: 2, outTokens: 1, savedTokens: 1
        }));
        published = true;
      }
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    };
    assert.equal(readTotals(env).tokenizedRows, 1);
  } finally { process.kill = kill; }
  assert.ok(published);
  assert.deepEqual(lines(log).map(r => r.tokenStatus), ['skipped', 'exact']);
  assert.deepEqual(fs.readdirSync(dir), []);
});

isolated('one busy worker-PID rename does not stall a long-lived parent', ({ state, env, dir, log }) => {
  const rename = fs.renameSync;
  let injected = false;
  try {
    fs.renameSync = (from, to) => {
      if (!injected && from.endsWith('.starting.json')) {
        injected = true;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      rename(from, to);
    };
    enqueueStat({ stateDir: state }, { ts: Date.now(), rawChars: 5, cmd: 'retry' }, () => 0);
  } finally { fs.renameSync = rename; }
  assert.ok(injected);
  assert.equal(readTotals(env).cmds, 2);
  assert.deepEqual(lines(log).map(r => r.cmd), ['a', 'retry']);
  assert.deepEqual(fs.readdirSync(dir), []);
});

isolated('a marker that stays busy can be retired without unlocking a successor', ({ dir, put, mirror }) => {
  const rmdir = fs.rmdirSync;
  let failures = 0;
  try {
    fs.rmdirSync = file => {
      if (path.dirname(file) === path.join(dir, 'lock')) {
        failures++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      rmdir(file);
    };
    syncBuiltinESMExports();
    put('b');
  } finally { fs.rmdirSync = rmdir; syncBuiltinESMExports(); }
  assert.ok(failures);
  put('c');
  assert.equal(read(mirror).cmds, 3);
});

isolated('a redirected pending directory is not a queue', ({ state, dir, put, env, log }) => {
  fs.rmdirSync(dir);
  const other = path.join(state, 'other');
  fs.mkdirSync(other);
  const file = path.join(other, `1-${randomUUID()}.0.json`);
  fs.writeFileSync(file, JSON.stringify({ ts: 1, rawChars: 1, cmd: 'unrelated' }));
  fs.symlinkSync(other, dir, process.platform === 'win32' ? 'junction' : 'dir');
  put('not published');
  assert.equal(readTotals(env).cmds, 1);
  assert.deepEqual(lines(log).map(r => r.cmd), ['a']);
  assert.deepEqual(fs.readdirSync(other), [path.basename(file)]);
  assert.equal(read(file).cmd, 'unrelated');
});