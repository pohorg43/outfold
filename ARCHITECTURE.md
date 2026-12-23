# Architecture

`outfold` separates pure text transformation from host wiring, storage, and metrics so every layer can be tested and reused independently.

## 1. Layered Design

1. **`src/config/`** — Declarative `schemaVersion: 1` defaults, validation, and deterministic precedence. Project `.outfold.json` overrides global `~/.config/outfold/config.json` per key. Host-specific budgets (including presets) override shared ones; accepted environment overrides apply last. `loadConfigReport` attributes limits from a single snapshot for `config limits` and `doctor`.
2. **`src/core/`** — Pure, zero-IO 4-phase engine (`createEngine(config, deps)`):
   - **Phase 1 (`classify.mjs`):** Single-pass classification (binary, already-filtered, unified diff, pure JSON, help command).
   - **Phase 2 (`rules/*` reversible):** Lossless formatting, dictionaries (`~`, `$P`, `$U`, `$S`, `$V`), `path-tree`, `grep-group`, `diff-hdr`, compact JSON, log headers, hex/ELF zero runs.
   - **Phase 3 (`rules/*` smart):** TSV tables, build/test/stack/opcode folding, and adaptive context budget with optional raw recall callback.
   - **Phase 4 (`guards.mjs`):** Enforces non-expansion (`out.length < raw.length`), JSON validity (in `lossless`), and byte-identical unified diff hunks.
   - **Execution (outside the pure engine):** `runner.mjs` keeps argv separate from shell strings; `shells.mjs` separates the job shell from the outer invocation. `spawn-captured.mjs` owns capture resources. A returned child is never retried.
3. **`src/policy/`** — Shared across all hosts:
   - `tool-policy.mjs`: `mcpPolicy` (`safe` / `opt-in` / `off`), `tools.allow` / `tools.deny`, and hard immutability of file read/edit/write/patch tools.
   - `shell-policy.mjs`: Universal deny-list (skips daemons, streaming commands, bare REPLs, redirects, trivial builtins, already-wrapped commands).
   - `foreign-filters.mjs`: Detects already-filtered or spilled outputs (`outfold`, `tokf`, MCP `Full output saved:`) for safe multi-plugin coexistence.
4. **`src/integrations/`** — Optional RTK rewrite/cascade (`find` explicitly excluded so `path-tree` stays 100% lossless) and SHA-256 verified dev installer.
5. **`src/storage/` & `src/metrics/`** — Raw cache writes are staged and published under a per-directory lock shared with eviction and clear. The engine rechecks a storage-provided handle before returning a recall link.
   - `stats-journal.mjs`: metadata-only pending rows, one drainer per state directory. The checkpoint commits lifetime counters and the pending append position before JSONL append. `totals.json` mirrors the commit; a later operation retries interrupted work. Rotation keeps the last half of recent rows, never the lifetime baseline. This is recovery from process exit, not a power-loss or multi-machine transaction protocol.
   - `worker.mjs`: the detached `cl100k_base` tokenizer receives output via an inherited file descriptor unlinked before the first payload byte. Only metrics return to the queue. The previous hook's file handoff is claimed once for compatibility.
   - `scratch.mjs` and `dir-lock.mjs`: opportunistic cleanup of stale private handoffs, staging files and abandoned lock candidates. A live process is never timed out of its lock.
6. **`src/adapters/` & `src/cli/`** — Single shared runtime (`~/.outfold/runtime`) + thin delegates for `agy`, `opencode`, `pi`, `claude`, `codex`, and `dsh` + zero-dependency alternate-screen TUI and scriptable CLI. `doctor` compares shipped file hashes to the source or the install-time manifest, not just the package version.

## 2. Hard Invariants

Every PR must pass `npm test`, verifying:
- Byte-for-byte determinism (`f(x) === f(x)`).
- Idempotency (`f(f(x)) === f(x)`).
- Binary safety, diff hunk immutability, valid `lossless` JSON, and file-IO tool protection.
- Sub-150ms ReDoS bound on hostile 10k-line inputs.
