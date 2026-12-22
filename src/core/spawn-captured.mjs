import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function spawnCaptured(bin, args, options, allowFile, start = spawn) {
  let child;
  try {
    child = start(bin, args, { ...options, stdio: ['inherit', 'pipe', 'pipe'] });
  } catch (err) {
    // Windows Codex can deny pipe creation. Never retry after spawn returns a child.
    if (!allowFile || err.code !== 'EPERM' || err.syscall !== 'spawn') throw err;
    return captureToFile(bin, args, options, start);
  }
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stderr.on('data', (chunk) => chunks.push(chunk));
  return { child, readOutput: () => Buffer.concat(chunks) };
}

function captureToFile(bin, args, options, start) {
  const file = path.join(os.tmpdir(), `outfold-capture-${randomUUID()}.tmp`);
  const fd = fs.openSync(file, 'wx', 0o600);
  let child;
  try {
    child = start(bin, args, { ...options, stdio: ['inherit', fd, fd] });
  } finally {
    fs.closeSync(fd);
    if (!child) fs.unlinkSync(file);
  }
  return {
    child,
    readOutput() {
      try {
        return fs.readFileSync(file);
      } finally {
        fs.unlinkSync(file);
      }
    }
  };
}
