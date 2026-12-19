#!/usr/bin/env node
/**
 * Zero-dependency cross-platform release packager for outfold.
 * Uses Node.js built-in zlib (DEFLATE) to build a deterministic ZIP archive
 * with top-level `outfold-<version>/` folder, Unix file modes, and CRLF `.bat` files.
 *
 * Usage:
 *   node scripts/pack.mjs [--out <dir>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseOutDir(argv) {
  let out = path.join(ROOT, 'dist-release');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      out = path.resolve(argv[++i]);
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/pack.mjs [--out <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildDeflateZip(entries) {
  const DOS_TIME = 0;
  const DOS_DATE = 0x21; // 1980-01-01
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data, mode } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? compressed : data;
    const extAttr = ((0o100000 | mode) << 16) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(extAttr, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([Buffer.concat(locals), centralBuf, end]);
}

function collectFiles(topFiles, dirs) {
  const rels = [];
  for (const rel of topFiles) {
    if (fs.existsSync(path.join(ROOT, rel))) rels.push(rel);
  }
  const walk = (dirRel) => {
    const abs = path.join(ROOT, dirRel);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store') continue;
      const childRel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile() && !entry.name.endsWith('.zip')) rels.push(childRel);
    }
  };
  for (const d of dirs) walk(d);
  return rels.sort();
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const name = pkg.name;
const version = pkg.version;
const prefix = `${name}-${version}`;
const outDir = parseOutDir(process.argv.slice(2));

const files = collectFiles(
  ['LICENSE', 'README.md', 'README.ru.md', 'ARCHITECTURE.md', 'CONTRIBUTING.md', 'package.json', 'install.sh', 'install.bat', 'stats.sh', 'stats.bat'],
  ['assets', 'bin', 'src', 'test', 'scripts']
);

const entries = files.map((rel) => {
  let data = fs.readFileSync(path.join(ROOT, rel));
  if (rel.endsWith('.bat')) {
    data = Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
  }
  const isExec = rel.endsWith('.sh') || rel === 'bin/outfold.mjs' || rel.startsWith('scripts/');
  return { name: `${prefix}/${rel}`, data, mode: isExec ? 0o755 : 0o644 };
});

fs.mkdirSync(outDir, { recursive: true });
const zipName = `${prefix}.zip`;
const zipPath = path.join(outDir, zipName);
const zipBuf = buildDeflateZip(entries);
fs.writeFileSync(zipPath, zipBuf);

const digest = sha256(zipBuf);
fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), `${digest}  ${zipName}\n`, 'utf8');
console.log(`packed ${zipPath} (${entries.length} files, ${zipBuf.length} B, sha256=${digest})`);
