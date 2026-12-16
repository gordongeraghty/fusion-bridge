# Changelog

All notable changes to `fusion-bridge` are documented in this file.

## [2.1.5] - 2026-12-16

### Changed
- Negotiate MCP `protocolVersion` across `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05` in `src/mcp/server.mjs` and capture `clientInfo` on `initialize` (with stateless `_meta["modelcontextprotocol/clientInfo"]` fallback on `tools/call`).
- Emit compact single-line JSON in `content[0].text` and omit `structuredContent` when `isError` is `true`.
- Make `fusion_status` compact by default (`compact: true`, `by_model` and `recent_tasks` capped at 5, `tuning_hints` omitted unless `include_hints: true`, target payload `<= 4 KB`), with `verbose: true` restoring full history for CLI and dashboard refresh.
- Centralize `readPackageVersion()` in `src/contracts/version.mjs` across server, status, CLI, doctor, and update check.
- Tighten `outputSchema` definitions across all 5 MCP tools with concrete types, `items` schemas, and synced provenance fields.

### Fixed
- Eliminate continuation-handle leak in `fusion_fanout` by passing `continuationStore: null` to child item runtimes.
- Stop echoing raw `accept` and `constraints` text in `fusion_delegate` responses and omit null optional fields (`refusal_reason`, `context_floor_reason`, `error`, `scorecard`).
- Resolve documentation contradictions across benchmark tables, `readOnlyHint` annotations, preset `max_cost_usd` values, Windows config path, and localized docs links; add `test/docs_sync.test.mjs`.

## [2.1.4] - 2026-12-15

### Added
- Root `Dockerfile`, `server.json` MCP Registry manifest, and automated release publishing via GitHub OIDC.
- Isolated Astro Starlight 6-locale documentation site (`website/`) with WCAG 2.2 AA Playwright and `html-validate` gates.
- RTX 5070 Laptop GPU empirical benchmark and KV-cache token-floor calculation in `src/observability/ledger.mjs`.

### Fixed
- Windows Optimus GPU `D3cold` wakeup timeout in `src/discovery/hardware.mjs` and `llama-server` `timings` token parsing in `src/providers/llm_client.mjs`.
- Dependabot `website/` overrides and 13 code-scanning security hardening fixes.

## [2.1.3] - 2026-12-15

### Added
- SEO metadata, social preview card, and Official MCP Registry `server.json` publishing support.

## [2.1.2] - 2026-12-15

### Fixed
- macOS `path_guard` canonicalization, `@latest` update notice formatting, and dashboard update banner rendering.

## [2.1.1] - 2026-12-15

### Changed
- Plain-English ASD-STE100 documentation across GitHub README, npm docs, and tool descriptions.

## [2.1.0] - 2026-12-15

### Added
- Interactive `ui://fusion-bridge/dashboard.html` MCP App resource and `fusion-bridge stats` terminal CLI.
- Multi-turn `continuation_id` session handles with confidentiality ratcheting and `file_paths` Smart Pack.

## [2.0.1] - 2026-12-15

### Fixed
- Initial post-launch packaging and CLI polish.

## [2.0.0] - 2026-12-15

### Added
- Zero-dependency Node.js 18+ `stdio` MCP router with Layer-1 secret redaction, privacy airlock, SSRF guard, hardware headroom checks, and cross-family `fusion_critique` arbitration.
