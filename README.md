# outfold

[![CI](https://github.com/pohorg43/outfold/actions/workflows/ci.yml/badge.svg)](https://github.com/pohorg43/outfold/actions/workflows/ci.yml)

> **Русская версия:** [README.ru.md](./README.ru.md) · **Architecture:** [ARCHITECTURE.md](./ARCHITECTURE.md)

Deterministic, zero-build **tool-output compressor** for AI coding agents (**Antigravity**, **OpenCode 1.x & 2.x**, **Pi**, **Claude Code**, **DeepSeek Harness**, **Codex**, **Hermes Agent**, and universal CLI) — pure modular Node.js ESM (`>= 24`), 100% offline runtime, shared runtime + thin host delegates, unified alternate-screen TUI, and a modular lossless & smart compression pipeline.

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
| Multi-agent out of the box (Antigravity, OpenCode, Pi, Claude Code, DeepSeek Harness, Codex, Hermes Agent, CLI) | **Yes** | Mostly Claude/CLI | Mostly Claude/CLI |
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
outfold run -- cargo test             # run the executable with its arguments
cat build.log | outfold filter        # filter stdin -> stdout
outfold stats [--json]                # exact cl100k_base savings, cache & RTK summary
outfold config limits [--json]        # effective limits and sources for the CLI and six hosts
outfold doctor [--json] [--export [file]]  # verify runtime, hooks, conflicts & export offline diagnostics
outfold diag [file] [--json] [--no-share]  # export anonymized offline diagnostics (.zip/.json; Android share)
outfold logs [on|off|status|clear]         # optional local anonymized decision log (off by default)
outfold rtk install [--dev]           # optional: install SHA-256 verified RTK v1.x (Apache-2.0 rtk-oss; or --dev)
outfold uninstall --yes               # remove all host delegates & shared runtime
```

### Running commands

- `outfold run -- node -e 'console.log(42)'` passes multiple arguments **directly** to the executable. Empty arguments, spaces and flags after `--` are data. Put outfold options before `--`. For a single executable path with spaces, use `outfold run --argv -- "/path/to/my tool"`.
- **Migration:** pass pipelines, shell builtins and expansions as **one** string, e.g. `outfold run -- 'git status | head'`. A single string still runs in `/bin/sh` on POSIX or the selected Windows shell (`hosts.<id>.windowsShell`). Without `--` the legacy shell form remains. On Windows use a shell string for `.cmd`/`.bat` launchers; direct execution never retries through a shell.
- Hooks skip known live streams, file redirects and unsupported dialects. Direct `run` lets recognised live commands inherit the terminal. Otherwise capture buffers and combines stdout/stderr until the child closes; the output budget is not a memory limit or a guarantee of cross-stream order.
- `outfold doctor --json` compares the installed runtime to the source or, when run from the installation, its saved `runtime-manifest.json`. A missing reference is reported, not silently recreated. Reinstall from a trusted distribution to update both runtime and delegates.

### Limits and storage

`outfold config limits` shows the active values and their sources for the CLI and each host. Use `--json` for `{ value, source }` entries, also available in `doctor --json` as `effectiveLimits`. An explicit file value is reported as such even if it equals a default. `ignored` names rejected inputs without printing their contents.

For each budget key, project settings override global settings **within the same scope**. Host budgets, including built-in presets, then override shared budgets. Accepted `OUTFOLD_MAX_CHARS` and `OUTFOLD_MAX_LINES` values win last. For example, `{"budgets":{"maxLines":75}}` sets the CLI to 75; agy stays at 220. To change agy, set `{"hosts":{"agy":{"budgets":{"maxLines":75}}}}`. This release does not change precedence or validation.

Raw recall stores at most `fileCapMb = min(singleMaxMb, maxMb)` MiB per entry, stopping at a whole UTF-8 character. A `partial raw` link gives saved/total bytes, not a complete original. Publication is atomic and the file is checked after pruning; later writes, expiry or clearing the cache may still remove it. `ttlHours: 0` disables age-based eviction, not the size or count limits.

Local stats separate recent history (`stats.jsonl`, rotated above 512 KiB) from lifetime totals. Writers queue command metadata before starting tokenization. A later read or write can finish an interrupted commit from `stats-checkpoint.json` or count a dead worker's command without token counts. `totals.json` is a public copy, not the only state file. No raw or filtered output is stored in these records.

During normal use, outfold checks up to 64 names at a time for abandoned temporary files in its own directories. It skips recent files (under a day), active or unverifiable owners, and links. This is best-effort cleanup, not a guarantee that all files are immediately removed.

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
## Compression Categories (9 Categories · 69 Default + 5 Opt-in)

| # | Category | Rules | Tier | Coverage |
| :-: | :--- | :-: | :-: | :--- |
| 1 | `terminal` | 8+1 | `lossless` + `smart` | ANSI/OSC, \r progress, trailing spaces, dividers, column padding, dot leaders & blank lines (lossless) + ls -l hoisting/compaction (lossless/smart) (+ opt-in `hidden-unicode`) |
| 2 | `paths_dicts` | 12 | `lossless` + `smart` | $HOME -> ~, $P..$P4 paths, path-tree, $U..$U3 URLs, $S1..$S8 symbols, $V1..$V4 literals, CSV/TSV $C1..$C8, prefix-group, grep/diff headers (lossless) + search result compaction (smart) |
| 3 | `structured_data` | 8 | `lossless` + `smart` | JSON compaction, Struct(k=v), whitespace CLI tables (kubectl/top/df) & web/Markdown cleanup (lossless) + JSON/NDJSON/XML/ASCII tables to TSV (smart) |
| 4 | `builds_tests` | 11 | `smart` | Gradle, Maven, .NET/MSBuild, Docker BuildKit, Vite/Next, pytest/cargo/go/jest, rustc/clippy/gcc/eslint/ruff/tsc, pip/uv/poetry/bun/npm/yarn, apt, winget |
| 5 | `logs_errors` | 11+2 | `lossless` + `smart` | logcat/ISO/CI-tab/syslog/access-log headers, git-log & line repeats (lossless) + log dedup, fs error floods & usage walls (smart) (+ opt-in experimental `numeric-template`, `cross-output-dedup`) |
| 6 | `stacks_processes` | 4 | `smart` | Python/Node/JVM vendor frame folding, ps wrapper cleanup, ps -Af column hoisting, and --add-opens bursts |
| 7 | `binary_re` | 7 | `lossless` + `smart` | All-00/FF hexdump, ELF64 zeros, <.+0x..>, nop sleds (lossless) + raw disasm opcodes & javap -v (smart) |
| 8 | `budgets` | 7 | `smart` | Adaptive middle-folding, hybrid baseline novelty anomalies, oversized diff budget (stat + hunks + raw-cache), >4KB single-line/blob trimming, and homogeneous array RLE |
| 9 | `privacy` | 1+2 | `lossless` + `smart` | Stdout-curated SHA-safe secret redaction (skips file read/edit tools) (+ opt-in `cred-file-redact`, `prompt-injection-warn`) |
<!-- outfold:categories:end -->

## Configuration (`schemaVersion: 1`)

Precedence for the same key and scope (see [Limits and storage](#limits-and-storage) for host presets): **`OUTFOLD_*` env** (`OUTFOLD_DISABLED=1` always wins) → **`.outfold.json`** (project) → **`~/.config/outfold/config.json`** (Windows: `%APPDATA%\outfold\config.json`) → **defaults**.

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

In `smart`, `maxChars` (UTF-16 code units) and `maxLines` are **soft targets** for the final text, including omission markers and the raw link. An intact record, diagnostic, patch or protected input can exceed them. In that case `engine.process()` returns `budgetExceeded: { chars, lines, reason }` with the excess, without slicing the text. Counts in the middle marker refer to the omitted range, not the whole log.

A `non-applicable preview` is not a patch. It may contain whole hunks and quoted fragments with body-relative line ranges. Use the original for patching. Lossy sections share one raw snapshot when available. Short Git IDs are disambiguated within the output, not across a repository.

## Metrics & License

`outfold stats` measures changed outputs using a vendored minimal subset of `gpt-tokenizer` (`cl100k_base`, MIT) — up to 10M chars via a detached worker for CLI hooks and large post-tool outputs (and up to 1M chars synchronously in-process for OpenCode/Pi/DeepSeek Harness/Hermes Agent). This is a reference encoding, not provider billing tokens.

[MIT](./LICENSE)
