import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';
import { countTokensMetrics } from '../src/metrics/tokenizer.mjs';

/**
 * Compression regression ratchet (inspired by token-saver).
 * Locks in minimum cl100k_base token-saving floors across key output classes
 * so future rule changes never silently regress compression efficiency.
 */
const RATCHET_CASES = [
  {
    name: 'cargo nextest 80 passing tests',
    minPct: 75,
    expectedRule: 'test-runners',
    input: [
      '    Finished `test` profile [unoptimized + debuginfo] target(s) in 1.12s',
      '────────',
      '    Starting 80 tests across 6 binaries',
      ...Array.from({ length: 80 }, (_, i) => `        PASS [  0.015s] (${String(i + 1).padStart(2)}/80) engine::module_${i % 5}::tests::handles_case_${i}`),
      '────────',
      '     Summary [  1.420s] 80 tests run: 80 passed, 0 skipped'
    ].join('\n') + '\n'
  },
  {
    name: 'oversized minified nested JSON array (gh pr list shape, ~38KB)',
    minPct: 65,
    expectedRule: 'json-table',
    input: JSON.stringify(
      Array.from({ length: 30 }, (_, i) => ({
        number: 1000 + i,
        title: `fix(core): handle edge case #${i} in scheduler`,
        state: 'OPEN',
        additions: 10 + i * 3,
        deletions: i,
        author: { login: `dev_${i % 6}`, id: `U_kgDO${i}`, is_bot: false },
        labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'core', color: '0075ca' }],
        milestone: null,
        body: `Detailed PR description for #${1000 + i}.\n\nIncludes regression tests, docs updates, and benchmark notes.\n`.repeat(12)
      }))
    ) + '\n'
  },
  {
    name: 'oversized wrapped JSON diagnostics (biome shape, ~48KB, all rows kept)',
    minPct: 45,
    expectedRule: 'json-table',
    input: JSON.stringify({
      command: 'check',
      summary: { errors: 2, warnings: 220, infos: 10 },
      diagnostics: Array.from({ length: 220 }, (_, i) => ({
        severity: i < 2 ? 'error' : 'warning',
        category: i < 2 ? 'lint/correctness/noUnusedImports' : 'lint/style/useTemplate',
        message: 'Template literals are preferred over string concatenation in hot paths.',
        location: { path: `packages/app/src/components/Comp${i}.ts`, start: { line: 10 + i, column: 4 } },
        advices: []
      }))
    }) + '\n'
  },
  {
    name: 'huge wrapped JSON diagnostics (biome shape, ~110KB, middle folded)',
    minPct: 75,
    expectedRule: 'json-table',
    input: JSON.stringify({
      command: 'check',
      summary: { errors: 2, warnings: 500, infos: 10 },
      diagnostics: Array.from({ length: 500 }, (_, i) => ({
        severity: i < 2 ? 'error' : 'warning',
        category: i < 2 ? 'lint/correctness/noUnusedImports' : 'lint/style/useTemplate',
        message: 'Template literals are preferred over string concatenation in hot paths.',
        location: { path: `packages/app/src/components/Comp${i}.ts`, start: { line: 10 + i, column: 4 } },
        advices: []
      }))
    }) + '\n'
  },
  {
    name: 'gradle 40 UP-TO-DATE tasks',
    minPct: 60,
    expectedRule: 'gradle-tasks',
    input: [
      ...Array.from({ length: 40 }, (_, i) => `> Task :module-${i}:compileKotlin UP-TO-DATE`),
      'BUILD SUCCESSFUL in 4s'
    ].join('\n') + '\n'
  },
  {
    name: 'syslog 60 repeated timestamped heartbeats',
    minPct: 80,
    expectedRule: 'log-dedup',
    input: Array.from(
      { length: 60 },
      (_, i) => `Dec 18 15:00:${String(i).padStart(2, '0')} srv-01 app[901]: INFO sync completed batch=42 ok=true`
    ).join('\n') + '\n'
  },
  {
    name: 'hexdump 32 all-zero rows',
    minPct: 70,
    expectedRule: 'zero-hex',
    input: [
      '00000000: 7f45 4c46 0201 0100 0000 0000 0000 0000  .ELF............',
      ...Array.from({ length: 32 }, (_, i) => `${((i + 1) * 16).toString(16).padStart(8, '0')}: 0000 0000 0000 0000 0000 0000 0000 0000  ................`),
      '00000210: cafe babe 0001 0002 0003 0004 0005 0006  ................'
    ].join('\n') + '\n'
  },
  {
    name: 'fast_batch_search repeated Compose hits & imports',
    minPct: 28,
    expectedRule: 'search-compact',
    input: [
      '## Query 1 [regex] HardwareBentoTile|diag_af_|AudioFlinger|AudioEffects|routeLabel|outputRoute|motionScheme (in app/src/main/java/com/nlsound/app)',
      ...Array.from({ length: 6 }, (_, i) => [
        `app/src/main/java/com/nlsound/app/ui/screens/Screen${i}.kt`,
        `  12:                         import com.nlsound.core.audio.AudioPipelineSnapshot`,
        `  312:                         HardwareBentoTile(`,
        `  317:                         HardwareBentoTile(`,
        `  330:                         HardwareBentoTile(`,
        `  336:                         HardwareBentoTile(`
      ].join('\n'))
    ].join('\n') + '\n'
  },
  {
    name: 'heterogeneous JSON array with constant fields + sparse nested meta',
    minPct: 80,
    expectedRule: 'json-table',
    input: JSON.stringify(
      Array.from({ length: 30 }, (_, i) =>
        i % 8 === 3
          ? { id: i + 1, org: 'https://api.github.com/repos/acme/platform', env: 'production-eu-west-1', latencyMs: 12 + (i % 7), ok: true, meta: { retry: 2 } }
          : { id: i + 1, org: 'https://api.github.com/repos/acme/platform', env: 'production-eu-west-1', latencyMs: 12 + (i % 7), ok: true }
      )
    ) + '\n'
  },
  {
    name: 'nested wrapper JSON array (depth 2)',
    minPct: 55,
    expectedRule: 'json-table',
    input: JSON.stringify({
      apiVersion: 'v2',
      data: {
        items: Array.from({ length: 20 }, (_, i) => ({
          id: i + 100,
          project: 'com.acme.platform.core.runtime',
          status: i === 5 ? 'degraded' : 'healthy',
          ms: 10 + i
        }))
      }
    }) + '\n'
  }
];

test('Compression ratchet: minimum cl100k_base savings hold and lossless JSON stays valid', () => {
  const smart = createEngine(normalizeConfig({ mode: 'smart', rawCache: { enabled: false } }), { homeDir: '/home/tester' });
  const lossless = createEngine(normalizeConfig({ mode: 'lossless', rawCache: { enabled: false } }), { homeDir: '/home/tester' });

  for (const rc of RATCHET_CASES) {
    const r = smart.process(rc.input, { allowRefold: true });
    const r2 = smart.process(r.text, { allowRefold: true });
    assert.equal(r2.text, r.text, `ratchet case non-idempotent: ${rc.name}`);
    assert.ok(r.rules.includes(rc.expectedRule), `expected rule "${rc.expectedRule}" on "${rc.name}", got [${r.rules.join(', ')}]`);

    const tok = countTokensMetrics(rc.input, r.text);
    assert.equal(tok.tokenStatus, 'exact', `tokenizer unavailable on ${rc.name}`);
    const savedPct = (tok.savedTokens / tok.rawTokens) * 100;
    assert.ok(
      savedPct >= rc.minPct,
      `ratchet regression on "${rc.name}": saved ${savedPct.toFixed(1)}% < floor ${rc.minPct}% (${tok.rawTokens} -> ${tok.outTokens} tok)`
    );
  }

  // Lossless guard: oversized JSON must remain 100% valid JSON and idempotent even when already compact
  const bigPrettyJson = JSON.stringify(
    Array.from({ length: 40 }, (_, i) => ({
      id: i,
      url: `https://api.example.com/v1/repos/acme/project/issues/${i}`,
      body: 'Long text line '.repeat(40)
    })),
    null,
    2
  ) + '\n';
  const l1 = lossless.process(bigPrettyJson, { allowRefold: true });
  const l2 = lossless.process(l1.text, { allowRefold: true });
  assert.deepEqual(JSON.parse(l1.text), JSON.parse(bigPrettyJson), 'lossless broke JSON validity');
  assert.equal(l2.text, l1.text, 'lossless JSON non-idempotent on 2nd pass');
});
