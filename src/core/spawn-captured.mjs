import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { sameHandoff, scratchDir } from '../storage/scratch.mjs';
import path from 'node:path';

export async function waitForCapture({ child, cleanup }) {
  try {
    // 'close' follows stdio shutdown; once rejects on 'error' even without 'close'.
    const [code, signal] = await once(child, 'close');
    return { code, signal };
  } catch (err) {
    try { cleanup?.(); } catch {}
    throw err;
  }
}

function captureResult(child, read, release) {
  let consumed = false;
  function cleanup() {
    consumed = true;
    release();
  }
  function readOutput() {
    if (consumed) throw Object.assign(new Error('Capture no longer available'), { code: 'ENOENT' });
    try {
      return read();
    } finally {
      cleanup();
    }
  }
  return { child, readOutput, cleanup };
}

export function spawnCaptured(bin, args, options, allowFile, start = spawn) {
  let child;
  try {
    child = start(bin, args, { ...options, stdio: ['inherit', 'pipe', 'pipe'] });
  } catch (err) {
    // Windows Codex can deny pipe creation. Never retry after spawn returns a child.
    if (!allowFile || err.code !== 'EPERM' || err.syscall !== 'spawn') throw err;
    return captureToFile(bin, args, options, start);
  }
  let chunks = [];
  const collect = (chunk) => chunks?.push(chunk);
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  return captureResult(child, () => Buffer.concat(chunks), () => { chunks = null; });
}

function captureToFile(bin, args, options, start) {
  const file = path.join(scratchDir(options.env), `outfold-capture-${process.pid}-${randomUUID()}.tmp`);
  const fd = fs.openSync(file, 'wx', 0o600);
  let original, input, removed = false;
  function removeFile() {
    if (input !== undefined) {
      try { fs.closeSync(input); } catch {}
      input = undefined;
    }
    if (removed || !original) return;
    try {
      if (sameHandoff(fs.lstatSync(file), original)) fs.unlinkSync(file);
      removed = true;
    } catch (err) {
      // A later cleanup may retry a busy file, never the read or command.
      removed = err?.code === 'ENOENT';
    }
  }

  let child;
  try {
    // Pin the read handle to this capture, even if its name is later replaced.
    original = fs.fstatSync(fd);
    input = fs.openSync(file, 'r');
    if (!sameHandoff(fs.fstatSync(input), original)) throw new Error('Capture file changed');
    child = start(bin, args, { ...options, stdio: ['inherit', fd, fd] });
  } finally {
    // Closing our copy must not mask a spawn failure or lose a running child.
    try { fs.closeSync(fd); } catch {}
    if (!child) removeFile();
  }
  return captureResult(child, () => fs.readFileSync(input), removeFile);
}
