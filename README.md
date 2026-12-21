# outfold

[![CI](https://github.com/pohorg43/outfold/actions/workflows/ci.yml/badge.svg)](https://github.com/pohorg43/outfold/actions/workflows/ci.yml)

> **Русская версия:** [README.ru.md](./README.ru.md) · **Architecture:** [ARCHITECTURE.md](./ARCHITECTURE.md)

Deterministic, zero-build **tool-output compressor** for AI coding agents (**Antigravity**, **OpenCode 1.x & 2.x**, **Pi**, **Claude Code**, **DeepSeek Harness**, **Codex**, and universal CLI) — pure modular Node.js ESM (`>= 18`), 100% offline runtime, shared runtime + thin 30-line host delegates, unified alternate-screen TUI, and a modular lossless & smart compression pipeline.

## Why outfold? (vs RTK & tokf)

`rtk` and `tokf` rely on **command-specific filters** (Rust handlers or TOML rules). That works well for known CLIs (`git status`, `cargo test`), but falls back to raw output on everything else — custom scripts, adb/system logs, JSON/CSV dumps, disassembly, and MCP responses — or drops signal when a template is too aggressive.

**`outfold` compresses output by structure, not by command name — and pairs with RTK instead of replacing it:**

| Capability | `outfold` | `rtk` | `tokf` |
| :--- | :---: | :---: | :---: |
| Arbitrary CLIs, scripts & raw logs (no per-command templates) | **Yes** | Fallback / raw | Needs TOML filter |
| MCP tool outputs (safe policy, file-IO immutable) | **Yes** | No | No |
| Strict reversible `lossless` mode (`richness = 1.0`) | **Yes** | No | No |
| CI-enforced invariants (determinism, idempotency, buried errors, diff/JSON safety) | **Yes** | Partial | Per-filter |
| Built-in cascade with RTK (auto-bypasses lossy RTK rewrites like `find`/`diff`/`grep`) | **Yes** | — | Manual |
| Multi-agent out of the box (Antigravity, OpenCode, Pi, Claude Code, DeepSeek Harness, Codex, CLI) | **Yes** | Mostly Claude/CLI | Mostly Claude/CLI |
| Zero-build pure Node.js ESM (no Rust binary / native deps) | **Yes** | Rust binary | Rust binary |

> **Already using RTK?** Keep it. `outfold` runs an optional `rtk → outfold` cascade: RTK handles the commands it compresses cleanly (`git status`, `docker ps`, `kubectl`), while `outfold` takes over commands where RTK drops detail (`find`, `grep`/`rg`, `git diff`, `ls -la`, `cat`, `curl`) and folds everything RTK doesn't cover.

## Quick Start

```bash
# Interactive TUI Control Center (install, modes, categories, MCP, RTK, stats, doctor)
./install.sh          # Linux / macOS / Termux / WSL  (or `install.bat` on Windows)
# or via npm
npx outfold
```

Scriptable non-interactive CLI:
```bash
outfold init --yes --dry-run          # preview all file changes before touching disk
outfold init --yes                    # install shared runtime + thin delegates for detected agents
outfold run -- cargo test             # wrap any command preserving exact exit code
cat build.log | outfold filter        # filter stdin -> stdout
outfold stats [--json]                # exact cl100k_base savings, cache & RTK summary
outfold doctor [--json]               # verify runtime, hooks & foreign-plugin compatibility
outfold rtk install                   # optional: install SHA-256 verified RTK dev build
outfold uninstall --yes               # remove all host delegates & shared runtime
```

## Modes & Guarantees

| Mode | Behavior |
| :--- | :--- |
| **`smart`** *(default)* | All enabled categories: TSV tables, build/log/stack/opcode folding + adaptive context budget with bounded raw recall cache. |
| **`lossless`** | Reversible / format-preserving passes only (`richness = 1.0`, zero middle-folding, zero lossy cuts). |
| **`off`** | Exact byte-for-byte passthrough (wrapper bypassed). |

**Engine Invariants (CI-enforced in `npm test`):**
- **Deterministic & Idempotent:** `f(x) === f(x)` and `f(f(x)) === f(x)` byte-for-byte.
- **Fail-open & Non-expanding:** never blocks commands, preserves exact process exit codes, passes binary buffers untouched, and reverts if output grows or breaks JSON / unified diff hunks.
- **File-IO Immutable:** never filters `read`, `read_file`, `read_slices`, `edit`, `write`, `patch`, or `apply_edits` (built-in or MCP); preserves whole JSON byte-for-byte in OpenCode Code Mode.
- **100% Offline Runtime:** zero HTTP telemetry; raw output text is never persisted to stats files.

<!-- outfold:categories:start -->
## Compression Categories (8 Categories · 67 Default + 3 Opt-in)

| # | Category | Rules | Tier | Coverage |
| :-: | :--- | :-: | :-: | :--- |
| 1 | `terminal` | 8+1 | `lossless` + `smart` | ANSI/OSC, \r progress, trailing spaces, dividers, column padding, dot leaders & blank lines (lossless) + ls -l hoisting/compaction (lossless/smart) (+ opt-in `hidden-unicode`) |
| 2 | `paths_dicts` | 12 | `lossless` + `smart` | $HOME -> ~, $P..$P4 paths, path-tree, $U..$U3 URLs, $S1..$S8 symbols, $V1..$V4 literals, CSV/TSV $C1..$C8, prefix-group, grep/diff headers (lossless) + search result compaction (smart) |
| 3 | `structured_data` | 8 | `lossless` + `smart` | JSON compaction, Struct(k=v) & web/Markdown cleanup (lossless) + JSON/NDJSON/XML/ASCII tables to TSV (smart) |
| 4 | `builds_tests` | 11 | `smart` | Gradle, .NET/MSBuild, Docker BuildKit, pytest/cargo/go/jest, rustc/clippy/gcc, winget, pip, apt, Maven |
| 5 | `logs_errors` | 11+2 | `lossless` + `smart` | logcat/ISO/syslog/access-log headers, git-log & line repeats (lossless) + log dedup, fs error floods & usage walls (smart) (+ opt-in experimental `numeric-template`, `cross-output-dedup`) |
| 6 | `stacks_processes` | 4 | `smart` | Python/Node/JVM vendor frame folding, ps wrapper cleanup, ps -Af column hoisting, and --add-opens bursts |
| 7 | `binary_re` | 7 | `lossless` + `smart` | All-00/FF hexdump, ELF64 zeros, <.+0x..>, nop sleds (lossless) + raw disasm opcodes & javap -v (smart) |
| 8 | `budgets` | 6 | `smart` | Adaptive middle-folding, oversized diff budget (stat + hunks + raw-cache), >4KB single-line/blob trimming, and homogeneous array RLE |
<!-- outfold:categories:end -->

## Configuration (`schemaVersion: 1`)

Precedence: **`OUTFOLD_*` env** (`OUTFOLD_DISABLED=1` always wins) → **`.outfold.json`** (project) → **`~/.config/outfold/config.json`** (Windows: `%APPDATA%\outfold\config.json`) → **defaults**.

```json
{
  "schemaVersion": 1,
  "mode": "smart",
  "mcpPolicy": "safe",
  "categories": { "disabled": [] },
  "rules": { "disabled": [], "enabled": [] },
  "tools": { "allow": [], "deny": [] },
  "budgets": { "maxChars": 24000, "maxLines": 400 },
  "rawCache": { "enabled": true, "maxFiles": 30, "maxMb": 50, "singleMaxMb": 25, "ttlHours": 24, "dir": "" },
  "integrations": { "rtk": { "enabled": true, "rewrite": true } }
}
```

## Metrics & License

`outfold stats` measures changed outputs (up to 1M chars) using a vendored minimal subset of `gpt-tokenizer` (`cl100k_base`, MIT) — in-process for OpenCode/Pi and via a non-blocking detached worker (0 ms hot-path overhead) for CLI hooks. This is a reference encoding, not provider billing tokens.

[MIT](./LICENSE)
