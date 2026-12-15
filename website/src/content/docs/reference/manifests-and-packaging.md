---
title: Manifests & Packaging
description: Repository manifest boundaries for npm, Antigravity, Claude Code, Official MCP Registry, Glama, and GitHub Pages.
---

Fusion Bridge keeps core runtime dependencies empty (`"dependencies": {}` in `package.json`) while supporting multiple MCP host and registry ecosystems:

| File / Directory | Ecosystem | Purpose |
| :--- | :--- | :--- |
| `package.json` | npm (`fusion-bridge`) | Zero-dependency ESM package definition (`bin/fusion-bridge.mjs`). |
| `plugin.json` + `mcp_config.json` | Antigravity | Root Antigravity plugin and `${PLUGIN_ROOT}` MCP server manifests. |
| `.claude-plugin/` | Claude Code | `plugin.json` and `marketplace.json` plugin manifests, version-locked with root `plugin.json`. |
| `server.json` | Official MCP Registry | `io.github.gordongeraghty/fusion-bridge` registry metadata. |
| `glama.json` + `Dockerfile` | Glama & Containers | Glama server metadata and containerized MCP build. |
| `assets/` | Runtime MCP App | `dashboard.html` (`ui://fusion-bridge/dashboard.html`) and `logo.svg`. |
| `website/` | GitHub Pages | Isolated Astro Starlight docs site (excluded from `npm pack`). |
| `.github/` | GitHub Community & CI | `CONTRIBUTING.md`, `SECURITY.md`, and CI/release/docs-quality workflows. |
