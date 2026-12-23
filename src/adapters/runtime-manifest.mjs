import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RUNTIME_PARTS = ['package.json', 'LICENSE', 'bin', 'src', 'assets'];
export const MANIFEST_FILE = 'runtime-manifest.json';
const REQUIRED = [
  'package.json', 'bin/outfold.mjs', 'src/core/engine.mjs', 'src/core/runner.mjs',
  'src/adapters/post-filter.mjs', 'src/core/shells.mjs',
  'src/core/spawn-captured.mjs', 'src/metrics/worker.mjs', 'src/metrics/vendor/gpt-tokenizer/cjs/encoding/cl100k_base.js'
];

export function sameRuntime(root, runtimeDir) {
  if (!path.relative(root, runtimeDir)) return true;
  try {
    return !path.relative(fs.realpathSync(root), fs.realpathSync(runtimeDir));
  } catch {
    return false;
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function buildId(version, files) {
  const entries = Object.keys(files).sort().map((rel) => [rel, files[rel]]);
  return sha256(JSON.stringify([version, entries]));
}

// Discover files from the fixed installation roots only. Manifest keys are never paths to open.
export function runtimeManifest(root) {
  const files = Object.create(null);
  let version = null;
  function visit(rel) {
    const file = path.join(root, rel);
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file).sort()) visit(`${rel}/${name}`);
      } else if (stat.isFile()) {
        const data = fs.readFileSync(file);
        files[rel] = sha256(data);
        if (rel === 'package.json') {
          const pkg = JSON.parse(data.toString('utf8'));
          if (typeof pkg.version === 'string') version = pkg.version;
        }
      } else {
        files[rel] = null; // A link or special file cannot stand in for a shipped file.
      }
    } catch {
      files[rel] = null;
    }
  }
  for (const rel of RUNTIME_PARTS) visit(rel);
  const id = Object.values(files).includes(null) ? null : buildId(version, files);
  return { version, id, files };
}

function validBaseline({ version, files, id }) {
  if (!version || typeof version !== 'string' || !files || typeof files !== 'object' || Array.isArray(files)) return false;
  if (!REQUIRED.every((rel) => Object.hasOwn(files, rel))) return false;
  for (const [rel, hash] of Object.entries(files)) {
    const parts = rel.split('/');
    if (!RUNTIME_PARTS.includes(parts[0]) || parts.some((p) => !p || p === '.' || p === '..' || /[\\:\x00-\x1f]/.test(p))) return false;
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return false;
  }
  return id === buildId(version, files);
}

function readBaseline(runtimeDir) {
  const file = path.join(runtimeDir, MANIFEST_FILE);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { status: 'missing' };
    if (stat.isFile()) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (validBaseline(data)) return { status: 'ok', data };
    }
  } catch {}
  return { status: 'invalid' };
}

const identity = (m) => m ? { version: m.version, id: m.id } : null;
const label = (m) => `v${m.version || '?'}@${m.id?.slice(0, 12) || 'unknown'}`;

export function checkRuntimeDelivery(root, runtimeDir) {
  const self = sameRuntime(root, runtimeDir);
  const saved = readBaseline(runtimeDir);
  const baseline = self ? saved.data : runtimeManifest(root);
  const actual = fs.existsSync(runtimeDir) ? runtimeManifest(runtimeDir) : null;
  const reference = self ? (baseline ? 'manifest' : null) : 'source';
  const manifest = saved.data && saved.data.id !== baseline?.id ? 'mismatch' : saved.status;
  const expected = identity(baseline);
  const installed = identity(actual);
  const wanted = baseline?.files || {};
  const found = actual?.files || {};
  const required = new Set([...REQUIRED, ...Object.keys(wanted)]);
  const missing = [...required].filter((rel) => !Object.hasOwn(found, rel)).sort();
  const changed = Object.keys(wanted).filter((rel) => Object.hasOwn(found, rel) && found[rel] !== wanted[rel]).sort();
  const unexpected = baseline ? Object.keys(found).filter((rel) => !Object.hasOwn(wanted, rel)).sort() : [];
  const ok = Boolean(expected?.id && expected.id === installed?.id && !missing.length && manifest === 'ok');
  const lines = [
    expected ? `expected ${label(expected)} (${reference})` : 'expected unknown (no valid reference)',
    `${installed ? `installed ${label(installed)}` : 'not installed'}; manifest ${manifest}`,
    runtimeDir
  ];
  if (installed) {
    for (const [kind, names] of Object.entries({ missing, changed, unexpected })) {
      if (names.length) lines.push(`${kind}: ${names.join(', ')}`);
    }
  }
  return { name: 'runtime', ok, detail: lines.join('\n     '), reference, manifest, expected, installed, missing, changed, unexpected };
}
