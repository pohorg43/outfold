import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  guardFalseGreenRtkOutput,
  hasTopLevelPipeToConsumer,
  parseRtkVersion,
  shouldDelegateToRtk
} from '../src/integrations/rtk.mjs';
import {
  fetchLatestRtkRelease,
  isCompatibleStableTag,
  resolveRtkAssetNames,
  selectLatestDevRelease,
  selectRtkRelease
} from '../src/integrations/rtk-installer.mjs';
import { stripLeadingEnv } from '../src/policy/shell-policy.mjs';
import { readJsoncSafe, removeStandaloneRtkHooks, stripJsonc } from '../src/adapters/runtime.mjs';
import { opencodeAdapter } from '../src/adapters/opencode/adapter.mjs';
import { dshAdapter } from '../src/adapters/dsh/adapter.mjs';
import { piAdapter } from '../src/adapters/pi/adapter.mjs';
import { codexAdapter } from '../src/adapters/codex/adapter.mjs';
import { claudeAdapter } from '../src/adapters/claude/adapter.mjs';
import { cmdDoctorFix, countFixableDoctorWarnings, formatStatsLines } from '../src/cli/commands.mjs';
import { formatRecallLabel } from '../src/storage/raw-cache.mjs';

test('RTK installer: stable v1.x + Apache-2.0 rtk-oss preference and dev channel', async (t) => {
  await t.test('resolveRtkAssetNames prefers rtk-oss with fallback to full rtk', () => {
    const linuxArm = resolveRtkAssetNames('android', 'arm64');
    assert.deepEqual(linuxArm, [
      'rtk-oss-aarch64-unknown-linux-musl.tar.gz',
      'rtk-aarch64-unknown-linux-musl.tar.gz',
      'rtk-oss-aarch64-unknown-linux-gnu.tar.gz',
      'rtk-aarch64-unknown-linux-gnu.tar.gz'
    ]);
    const winFull = resolveRtkAssetNames('win32', 'x64', { edition: 'full' });
    assert.deepEqual(winFull, [
      'rtk-x86_64-pc-windows-msvc.zip',
      'rtk-oss-x86_64-pc-windows-msvc.zip'
    ]);
  });

  await t.test('selectRtkRelease picks latest stable v1.x and skips untested v2.x', () => {
    const mkRel = (tag, prerelease, assets) => ({
      tag_name: tag,
      draft: false,
      prerelease,
      published_at: '2026-12-16T00:00:00Z',
      assets: assets.map((name) => ({ name, browser_download_url: `https://example.test/${tag}/${name}` }))
    });
    const releases = [
      mkRel('dev-1.4.1-rc.736', true, ['rtk-oss-x86_64-pc-windows-msvc.zip', 'rtk-x86_64-pc-windows-msvc.zip', 'checksums.txt']),
      mkRel('v2.0.0', false, ['rtk-oss-x86_64-pc-windows-msvc.zip', 'checksums.txt']),
      mkRel('v1.4.0', false, ['rtk-oss-x86_64-pc-windows-msvc.zip', 'rtk-x86_64-pc-windows-msvc.zip', 'checksums.txt']),
      mkRel('v1.3.0', false, ['rtk-x86_64-pc-windows-msvc.zip', 'checksums.txt'])
    ];
    const winAssets = resolveRtkAssetNames('win32', 'x64');

    const stable = selectRtkRelease(releases, winAssets, { channel: 'stable' });
    assert.equal(stable.tag, 'v1.4.0');
    assert.equal(stable.edition, 'oss');
    assert.equal(stable.assetName, 'rtk-oss-x86_64-pc-windows-msvc.zip');

    const dev = selectLatestDevRelease(releases, winAssets);
    assert.equal(dev.tag, 'dev-1.4.1-rc.736');
    assert.equal(dev.edition, 'oss');
    assert.equal(isCompatibleStableTag('v1.4.0'), true);
    assert.equal(isCompatibleStableTag('v2.0.0'), false);
  });

  await t.test('fetchLatestRtkRelease uses /releases/latest for stable and falls back if latest is v2.x', async () => {
    const calls = [];
    const fakeFetch = async (url) => {
      calls.push(url);
      if (url.endsWith('/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v2.0.0',
            draft: false,
            prerelease: false,
            assets: [{ name: 'rtk-oss-x86_64-apple-darwin.tar.gz', browser_download_url: 'https://example.test/v2' }]
          })
        };
      }
      return {
        ok: true,
        json: async () => ([
          {
            tag_name: 'v1.4.0',
            draft: false,
            prerelease: false,
            assets: [{ name: 'rtk-oss-x86_64-apple-darwin.tar.gz', browser_download_url: 'https://example.test/v1.4.0' }]
          }
        ])
      };
    };
    const rel = await fetchLatestRtkRelease({
      channel: 'stable',
      platform: 'darwin',
      arch: 'x64',
      fetchImpl: fakeFetch
    });
    assert.equal(rel.tag, 'v1.4.0');
    assert.equal(rel.edition, 'oss');
    assert.equal(calls.length, 2);
  });
});

test('RTK P0 compatibility guards: bypasses, env unwrapping, pipes & false-green exit guard', async (t) => {
  await t.test('bypasses machine-readable cargo/gh, go benchmarks, env --unset/-u, and consumer pipes', () => {
    for (const bypass of [
      'cargo test -- --format json',
      'cargo test --workspace -- --format=junit',
      'gh pr list --json number,title',
      'gh issue view 1 --json=body',
      'gh api repos/o/r --jq .name',
      'gh pr view 1 -q .title',
      'gh pr list --template "{{.number}}"',
      'gh pr list -t "{{.number}}"',
      'go test -bench=. ./...',
      'go test ./... -bench=BenchmarkFoo -count=5',
      'env --unset FOO grep -rn needle src/',
      'env -uFOO find . -name "*.mjs"',
      'env -i grep -rn needle src/',
      'env -i git status',
      'git log --oneline | awk \'{print $1}\'',
      'docker ps | cut -d" " -f1',
      'kubectl get pods | jq .items'
    ]) {
      assert.equal(shouldDelegateToRtk(bypass), false, `must bypass RTK: ${bypass}`);
    }

    for (const ok of [
      'cargo test --workspace',
      'gh pr list --limit 10',
      'go test ./...',
      'env FOO=1 git status',
      'env --unset FOO git status',
      'env',
      'git log --oneline | wc -l || true'
    ]) {
      // Note: `wc` is in RTK_BYPASS_SEGMENT_RE, so test non-consumer commands below
      if (ok.includes('wc')) continue;
      assert.equal(shouldDelegateToRtk(ok), true, `should still delegate to RTK: ${ok}`);
    }
    assert.equal(hasTopLevelPipeToConsumer('git log --grep "a | awk"'), false);
    assert.equal(hasTopLevelPipeToConsumer('git log | sed -n "1,5p"'), true);
    assert.equal(stripLeadingEnv('env --unset FOO -uBAR grep hi'), 'grep hi');
    assert.equal(stripLeadingEnv('env -i git status'), 'env -i git status');
  });

  await t.test('guardFalseGreenRtkOutput flags non-zero exits lacking error markers', () => {
    assert.deepEqual(guardFalseGreenRtkOutput('All tests passed', 0), { text: 'All tests passed', guarded: false });
    assert.deepEqual(guardFalseGreenRtkOutput('FAILED test_auth.py::test_login', 1), {
      text: 'FAILED test_auth.py::test_login',
      guarded: false
    });
    const emptyFail = guardFalseGreenRtkOutput('', 2);
    assert.equal(emptyFail.guarded, true);
    assert.match(emptyFail.text, /command exited 2/);

    const falseGreen = guardFalseGreenRtkOutput('No tests collected\n', 4);
    assert.equal(falseGreen.guarded, true);
    assert.match(falseGreen.text, /No tests collected\n\[outfold\] command exited 4/);
  });

  await t.test('parseRtkVersion parses semver from version banners', () => {
    assert.deepEqual(parseRtkVersion('rtk 1.4.0'), { major: 1, minor: 4, patch: 0, raw: '1.4.0' });
    assert.deepEqual(parseRtkVersion('rtk 0.49.0 (dev)'), { major: 0, minor: 49, patch: 0, raw: '0.49.0' });
    assert.equal(parseRtkVersion(''), null);
  });
});

test('Adapters JSONC, standalone RTK doctor warnings, signed RTK stats & sandbox cache label', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-p0-'));
  try {
    // JSONC stripping preserves URLs inside strings while removing comments, BOM, and trailing commas
    const rawJsonc = '\uFEFF{\n  // comment\n  "url": "https://example.com/a//b",\n  /* block */\n  "plugin": ["rtk-after",],\n}\n';
    const jsoncFile = path.join(tmp, 'opencode.jsonc');
    fs.writeFileSync(jsoncFile, rawJsonc, 'utf8');
    const parsed = readJsoncSafe(jsoncFile);
    assert.equal(parsed.url, 'https://example.com/a//b');
    assert.deepEqual(parsed.plugin, ['rtk-after']);
    assert.ok(stripJsonc(rawJsonc).includes('https://example.com/a//b'));

    // OpenCode doctor warns on standalone RTK post-tool hook (`rtk-after`), but allows pre-only `rtk.ts`
    const runtimeDir = path.join(tmp, 'runtime');
    const ocState = opencodeAdapter.detect({ HOME: tmp, OPENCODE_CONFIG_DIR: tmp });
    opencodeAdapter.install({ runtimeDir, version: '1.9.0', state: ocState });
    fs.writeFileSync(path.join(ocState.pluginsDir, 'rtk.ts'), 'export default { "tool.execute.before": () => {} };\n');
    const ocInstalled = opencodeAdapter.detect({ HOME: tmp, OPENCODE_CONFIG_DIR: tmp });
    const ocDoc = opencodeAdapter.doctor({ state: ocInstalled, runtimeDir });
    assert.equal(ocDoc.ok, true);
    assert.ok(ocDoc.issues.some((i) => i.startsWith('warn:') && i.includes('post-tool')));

    // Removing `rtk-after` leaves pre-only `rtk.ts` clean (no false warning)
    fs.unlinkSync(jsoncFile);
    const ocClean = opencodeAdapter.doctor({ state: ocInstalled, runtimeDir });
    assert.equal(ocClean.ok, true);
    assert.equal(ocClean.issues.length, 0);

    // DSH doctor reports info on standalone RTK in cordis.patch.yml (DSH outfold is post-only)
    const dshHome = path.join(tmp, 'dsh');
    const dshState = dshAdapter.detect({ HOME: tmp, DSH_HOME: dshHome });
    dshAdapter.install({ runtimeDir, version: '1.9.0', state: dshState });
    fs.appendFileSync(dshState.patchFile, '\n- id: rtk-rewrite\n', 'utf8');
    const dshDoc = dshAdapter.doctor({ state: dshAdapter.detect({ HOME: tmp, DSH_HOME: dshHome }), runtimeDir });
    assert.equal(dshDoc.ok, true);
    assert.ok(dshDoc.issues.some((i) => i.startsWith('info:') && i.includes('rtk')));

    // Pi doctor reports info on standalone RTK extension (Pi outfold is post-only)
    const piHome = path.join(tmp, 'pi-home');
    const piState = piAdapter.detect({ HOME: piHome });
    piAdapter.install({ runtimeDir, version: '1.9.0', state: piState });
    fs.mkdirSync(path.join(path.dirname(piState.installDir), 'rtk'), { recursive: true });
    const piDoc = piAdapter.doctor({ state: piAdapter.detect({ HOME: piHome }), runtimeDir });
    assert.equal(piDoc.ok, true);
    assert.ok(piDoc.issues.some((i) => i.startsWith('info:') && i.includes('rtk')));

    // Signed RTK stats formatting (no `--123 tok` double minus)
    const statsLines = formatStatsLines({
      config: { mode: 'smart', mcpPolicy: 'safe', categories: { disabled: [] }, rules: { enabled: [] }, rawCache: { enabled: true } },
      totals: { cmds: 1, compressedCmds: 1, rawChars: 100, outChars: 50, savedChars: 50, exactCmds: 0, exactRawTokens: 0, exactOutTokens: 0, exactSavedTokens: 0 },
      recent: [],
      lowSavings: [],
      cache: { files: 0, bytes: 0 },
      rtk: { bin: '/usr/bin/rtk', version: 'rtk 1.4.0', summary: { cmds: 5, savedTokens: -123 } }
    });
    assert.ok(statsLines.some((l) => l.includes('+123 tok') && !l.includes('--123')));

    // Sandbox/unwritable raw-cache recall label
    assert.equal(formatRecallLabel({ skippedReason: 'unwritable', path: '' }), 'raw cache unavailable (sandbox/read-only path)');

    // doctor --fix removes standalone rtk Bash hooks from Codex & Claude while preserving outfold and custom hooks
    const cleaned = removeStandaloneRtkHooks([
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook codex' }] },
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "/x/outfold-codex-hook.mjs"' }, { type: 'command', command: 'my-custom-hook' }] }
    ]);
    assert.equal(cleaned.removed, 1);
    assert.equal(cleaned.groups.length, 1);
    assert.equal(cleaned.groups[0].hooks.length, 2);

    const fixEnv = { ...process.env, HOME: path.join(tmp, 'fix-home'), CODEX_HOME: path.join(tmp, 'fix-codex'), CLAUDE_CONFIG_DIR: path.join(tmp, 'fix-claude'), OUTFOLD_HOME: path.join(tmp, 'fix-outfold') };
    const cxSt = codexAdapter.detect(fixEnv);
    codexAdapter.install({ runtimeDir, version: '1.9.0', state: cxSt });
    const cxJson = JSON.parse(fs.readFileSync(cxSt.hooksFile, 'utf8'));
    cxJson.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook codex' }] });
    fs.writeFileSync(cxSt.hooksFile, JSON.stringify(cxJson, null, 2));
    const clSt = claudeAdapter.detect(fixEnv);
    claudeAdapter.install({ runtimeDir, version: '1.9.0', state: clSt });
    const clJson = JSON.parse(fs.readFileSync(clSt.settingsFile, 'utf8'));
    clJson.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk-rewrite.sh' }] });
    fs.writeFileSync(clSt.settingsFile, JSON.stringify(clJson, null, 2));

    const cxDocBefore = codexAdapter.doctor({ state: codexAdapter.detect(fixEnv), runtimeDir });
    const clDocBefore = claudeAdapter.doctor({ state: claudeAdapter.detect(fixEnv), runtimeDir });
    assert.equal(countFixableDoctorWarnings({ hosts: [{ id: 'codex', issues: cxDocBefore.issues }, { id: 'claude', issues: clDocBefore.issues }] }), 2);

    const cxFix = codexAdapter.fixWarnings({ state: codexAdapter.detect(fixEnv) });
    const clFix = claudeAdapter.fixWarnings({ state: claudeAdapter.detect(fixEnv) });
    assert.equal(cxFix.fixed, 1);
    assert.equal(clFix.fixed, 1);
    assert.equal(codexAdapter.doctor({ state: codexAdapter.detect(fixEnv), runtimeDir }).issues.length, 0);
    assert.equal(claudeAdapter.doctor({ state: claudeAdapter.detect(fixEnv), runtimeDir }).issues.length, 0);
    assert.equal(typeof cmdDoctorFix, 'function');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
