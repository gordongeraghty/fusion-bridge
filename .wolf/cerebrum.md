---
title: Fusion Bridge Tactical Memory
updated: 2026-12-15
repo: fusion-bridge
---

# Fusion Bridge Tactical Memory

- **Zero-Dependency Root:** `package.json` keeps `"dependencies": {}` and zero `"devDependencies"`. All docs tooling lives in `website/` and must never appear in `npm pack --dry-run` (`test/pack_install.test.mjs`).
- **Manifest & Release Lockstep:** `package.json`, `server.json`, `plugin.json`, `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json` must share the exact semver before pushing a `v*` tag. `.github/workflows/release.yml` publishes to npm and the Official MCP Registry via GitHub OIDC.
- **KV-Cache Token Floor (`ledger.mjs`):** On `ok && offloadedFileBytes > 0`, `recordEvent` and `getSessionStats` use `Math.max(promptTokens, Math.ceil(offloadedFileBytes / 4))` so local KV-cache delta counts do not undercount savings.
- **Windows GPU Probe (`hardware.mjs`):** Default `probeHardware` timeout is `4500ms` (`probePowerState` capped at `2000ms`) so Windows Optimus dGPUs wake from D3cold cleanly.
- **Starlight Docs & CI:** Any Starlight page importing `.astro` components must use `.mdx`. `expressiveCode.defaultProps.wrap = true` prevents unfocusable scrollable `<pre>` violations. Offline link checks run `node website/tests/verify-links.mjs`. `.vale.ini` declares `Packages = Google, Readability, alex`. GitHub Pages uses `build_type=workflow`.
