---
title: Fusion Bridge Tactical Memory
updated: 2026-12-26
repo: fusion-bridge
---

# Fusion Bridge Tactical Memory

- **Zero-Dependency Root:** `package.json` keeps `"dependencies": {}` and zero `"devDependencies"`. All docs tooling lives in `website/` and must never appear in `npm pack --dry-run` (`test/pack_install.test.mjs`).
- **Manifest & Release Lockstep:** `package.json`, `server.json`, `plugin.json`, `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json` must share the exact semver before pushing a `v*` tag. `.github/workflows/release.yml` publishes to npm and the Official MCP Registry via GitHub OIDC.
- **KV-Cache Token Floor (`ledger.mjs`):** On `ok && offloadedFileBytes > 0`, `recordEvent` and `getSessionStats` use `Math.max(promptTokens, Math.ceil(offloadedFileBytes / 4))` so local KV-cache delta counts do not undercount savings.
- **Windows GPU Probe (`hardware.mjs`):** Default `probeHardware` timeout is `4500ms` (`probePowerState` capped at `2000ms`) so Windows Optimus dGPUs wake from D3cold cleanly.
- **Starlight Docs & CI:** Any Starlight page importing `.astro` components must use `.mdx`. `expressiveCode.defaultProps.wrap = true` prevents unfocusable scrollable `<pre>` violations. Offline link checks run `node website/tests/verify-links.mjs`. `.vale.ini` declares `Packages = Google, Readability, alex`. GitHub Pages uses `build_type=workflow`.
- **Dashboard Polling (PR #36):** Auto-refresh must send `cached_hardware: true` with `refresh: false`. `probeHardware` caches for only `7500ms`, so the 10 s default refresh would otherwise start `nvidia-smi` and PowerShell each time. Compact `fusion_status` omits `data_retention`; never infer a provider policy from a missing field (`test/dashboard_live.test.mjs`).
- **Local Site Checks:** `website/playwright.config.mjs` reuses any server on port `4321`. If another program holds that port, the suite tests the wrong site, so check the port first. MDX drops `{}` in JSX text, so write such text without braces.
- **OpenCode v2.5.1 Host Emitter (`src/cli/hosts.mjs`):** Merged in PR #6 (`e49df74`) and PR #7 (`fed04bc`); defaults to v2 `mcp.servers["fusion-bridge"]` (`disabled: false`) with legacy v1 flat `mcp.<id>` (`enabled: true`) compatibility, inline comment preservation, and mirrored `docs/` + `website/` + `.vale/styles/config/vocabularies/FusionBridge/accept.txt` parity.
- **GPU 0 Lease (`gpu0.lease.lock`, PR #46):** Written only when opt-in `magnitude` (`http://127.0.0.1:10100/inference/v1`, `30K` cap) is enabled (`lease_guard !== false`); `drainMagnitudeVram` mitigates `#578` before returning GPU 0 to `llama-server`.
- **Llama.cpp `b13580+` INI Rules:** `#35854` requires `load-mode`/`lazy-mode` (never removed `mmap`/`no-mmap`/`mlock`/`direct-io`/`tensor-read-lazy`) and `common/arg.cpp:3721` native `reasoning`/`reasoning-budget`/`reasoning-preserve` instead of deprecated `chat-template-kwargs`.
- **32 GB PLE & WDDM Limits:** `cache-ram = 0` is mandatory on 32 GB RAM for `Qwen4-35B-A3B` (`11.52 GB` PLE mmap shard, `#34315`). On `~10.2 GiB` WDDM, `Muse Glimmer 1.5` uses `IQ2_S` (`8.49 GiB` GPU) for `64K-128K` or `IQ3_XXS` (`9.26 GiB` GPU) capped at `ctx-size = 32768` + `ubatch-size = 256` (`-ub 256`).
- **`v2.5.0` Routing Invariants:** Zone T/U (`[0.0, 0.45]` clamp, `0.35` TS bias), `file_paths`-only block sorting (caller `content` order preserved verbatim), `config.json` `no_qwen`, Anthropic mandatory `max_tokens: 4096`, Qwen 3.8/4 `reasoning_effort` (`low|medium|high` ahead of `tier === "fast"`), and `local_runaway_token_ceilings` (`16384` for `cascade-3`, `nemotron-labs-cascade-3`, `inkling-2`) are enforced in deterministic code.
- **`path_guard` Probe Order (`path_guard.mjs`):** `mustExist` is checked before `withinApprovedRoot`, so nonexistent paths give false root hits; probe with an existing non-text file (`assets/logo.svg`).
- **Installed Plugin Parity:** Always sync repo releases/fixes to `C:\Users\gordo\.gemini\config\plugins\fusion-bridge` and verify `fusion_status` `server_version` + `mmproj`-backed `vision` flag in the host session.
- **Lychee & Packaging (`v2.3.0+`):** Nightly `lychee` v2 requires `--root-dir ${{ github.workspace }}` + `--scheme https --scheme http` for Starlight root-relative links, and `package.json` `files` must include `config/` so `routing_policy.v1.json` ships in npm tarballs.
