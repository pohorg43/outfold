# Contributing to `outfold`

## Engineering Rules

1. **Zero npm runtime dependencies & zero build step:** Keep `src/` pure Node.js ESM (`>= 18`).
2. **Keep `src/core/` and `src/rules/` pure (zero IO):** Never import `fs`, `child_process`, or `process.env` inside rule modules — inject dependencies via `createEngine(config, deps)`.
3. **No personal or niche hardcodes:** Every rule must apply broadly across ecosystems and never censor legitimate diagnostics (`V/D/I` logs, warnings, hex error codes, latency spikes).
4. **Tests are mandatory:** Add deterministic + idempotent test cases under `test/` and run `npm test` before submitting.

## Adding a Rule or Host Adapter

- **New rule:** Place it in the matching `src/rules/<category>.mjs`, register its ID in `src/core/registry.mjs`, wire it in `src/core/engine.mjs`, and add determinism/idempotency assertions in `test/rules.test.mjs`.
- **New host adapter:** Implement `{ id, label, detect, install, uninstall, doctor }` under `src/adapters/<id>/adapter.mjs` deploying only a thin delegate pointing to the shared runtime, then register it in `src/adapters/index.mjs`.

## Commit Style

Use Conventional Commits: `feat(rules): ...`, `fix(policy): ...`, `refactor(core): ...`, `test(invariants): ...`, `docs: ...`.
