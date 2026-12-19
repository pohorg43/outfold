# Architecture

`outfold` separates pure text transformation from host wiring, storage, and metrics so every layer can be tested and reused independently.

## 1. Layered Design

1. **`src/config/`** — Declarative `schemaVersion: 1` defaults, validation, and deterministic precedence (`OUTFOLD_*` env → project `.outfold.json` → global `~/.config/outfold/config.json` → defaults).
2. **`src/core/`** — Pure, zero-IO 4-phase engine (`createEngine(config, deps)`):
   - **Phase 1 (`classify.mjs`):** Single-pass classification (binary, already-filtered, unified diff, pure JSON, help command).
   - **Phase 2 (`rules/*` reversible):** Lossless formatting, dictionaries (`~`, `$P`, `$U`, `$S`, `$V`), `path-tree`, `grep-group`, `diff-hdr`, compact JSON, log headers, hex/ELF zero runs.
   - **Phase 3 (`rules/*` smart):** TSV tables, build/test/stack/opcode folding, and adaptive context budget with optional raw recall callback.
   - **Phase 4 (`guards.mjs`):** Enforces non-expansion (`out.length < raw.length`), JSON validity (in `lossless`), and byte-identical unified diff hunks.
3. **`src/policy/`** — Shared across all hosts:
   - `tool-policy.mjs`: `mcpPolicy` (`safe` / `opt-in` / `off`), `tools.allow` / `tools.deny`, and hard immutability of file read/edit/write/patch tools.
   - `shell-policy.mjs`: Universal deny-list (skips daemons, streaming commands, bare REPLs, redirects, trivial builtins, already-wrapped commands).
   - `foreign-filters.mjs`: Detects already-filtered or spilled outputs (`outfold`, `tokf`, MCP `Full output saved:`) for safe multi-plugin coexistence.
4. **`src/integrations/`** — Optional RTK rewrite/cascade (`find` explicitly excluded so `path-tree` stays 100% lossless) and SHA-256 verified dev installer.
5. **`src/storage/` & `src/metrics/`** — Bounded raw recall cache, append-only local stats (no raw text persisted), and lazy `cl100k_base` reference tokenizer with detached non-blocking worker for per-command hooks.
6. **`src/adapters/` & `src/cli/`** — Single shared runtime (`~/.outfold/runtime`) + thin 30–60 line delegates for `agy`, `opencode`, `pi`, and `claude` + zero-dependency alternate-screen TUI and scriptable CLI.

## 2. Hard Invariants

Every PR must pass `npm test`, verifying:
- Byte-for-byte determinism (`f(x) === f(x)`).
- Idempotency (`f(f(x)) === f(x)`).
- Binary safety, diff hunk immutability, valid `lossless` JSON, and file-IO tool protection.
- Sub-150ms ReDoS bound on hostile 10k-line inputs.
