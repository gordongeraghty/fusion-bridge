# Contributing to `fusion-bridge`

Thank you for helping make `fusion-bridge` a fast, safe, zero-dependency, cross-platform MCP routing bridge.

---

## Core Design Principles

Before opening a PR, keep these non-negotiable architectural rules in mind:

1. **Zero Runtime Dependencies in Core (`src/`, `bin/`):** Pure Node.js 18+ ESM using built-in modules only. Never add npm runtime dependencies or vendor SDKs to core.
2. **Cross-OS Portability (Windows, macOS, Linux):** Never hardcode platform-specific shells, home directories, or local model paths in core code, skills, agents, or examples.
3. **Layer-1 Safety Is Deterministic:** Secret redaction, privacy airlocks, SSRF checks, budget caps, path-traversal guards, and prompt-injection fencing must always run in deterministic code, never delegate safety decisions to an LLM.
4. **Public Repo Hygiene:** Never commit secrets, personal paths, private repository links, or external personal plugin dependencies.

---

## Local Development & Verification

```bash
# Run the full Node.js built-in test suite
npm test

# Run the offline self-test (no network calls)
npm run doctor:offline

# Run the full live doctor self-test
npm run doctor
```

Make sure all JSON manifests (`package.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `server.json`, `mcp_config.json`) parse cleanly and all tests pass before submitting a PR.

If you change `docs/`, `website/`, `README.md`, `recipes/`, or `assets/dashboard.html`, run the docs checks too:

```bash
npm --prefix website ci
npm --prefix website run build
npm --prefix website run lint:html
npm --prefix website run lint:md
node website/tests/verify-links.mjs

# First time only: install the test browser
npm --prefix website exec --no -- playwright install chromium
npm --prefix website run test:a11y
```

---

## Adding a Community Compute Adapter (`probe` / `route` / `dispatch`)

External compute backends (Modal, RunPod, Colab, Kaggle, Slurm, local media pipelines, etc.) plug into `fusion-bridge` without modifying core.

### Supported Transports

1. **CLI JSON Adapter (`stdin` -> `stdout`):** Any executable (Python, Bash, Go, Rust, Node, etc.). Start from [adapters/examples/cli_adapter_template.py](../adapters/examples/cli_adapter_template.py).
2. **HTTP JSON Adapter (`POST` to configured `url` with `operation` in JSON body; `/probe`, `/route`, `/dispatch` also supported):** Any local loopback or HTTPS service. Start from [adapters/examples/http_adapter_template.mjs](../adapters/examples/http_adapter_template.mjs).

### Required Adapter Contract

Every adapter receives a JSON request envelope (`schema_version: 1`, `request_id`, `operation`, `confidentiality_tier`, `timeout_ms`, `payload`), returns a JSON response envelope (`schema_version: 1`, `ok`, `status`, `result`, `error`, `metadata`), and implements three `operation` values:

- **`probe`**: Return readiness (`available: boolean`), supported `modalities` (e.g., `["compute"]`, `["audio"]`), `locality: "adapter"`, `cost_tier` (`"free" | "low" | "frontier"`), and optional hardware/queue capacity metadata.
- **`route`**: Accept a job specification (`task`, `requirements`, `max_cost_usd`, `constraints`) and return a routing estimate (`eligible`, `estimated_cost_usd`, `estimated_latency_s`, `target`, `reason`) without executing the job.
- **`dispatch`**: Execute or enqueue the job, strictly respecting `dry_run: true` and `max_cost_usd`. Return structured JSON containing `status` (`"completed" | "queued" | "rejected" | "error"`), `job_id`, `output`, `usage`, and `provenance`.

Register adapters in `~/.config/fusion-bridge/config.json` with `active_preset` (such as `"research-multicloud"`), `url` + optional `headers` for HTTP adapters, and `capabilities: { modalities, cost_tier }` (see [adapters/examples/README.md](../adapters/examples/README.md)).

### Adapter Checklist

- [ ] Read full contract details in [adapters/examples/README.md](../adapters/examples/README.md).
- [ ] Emit pure JSON on `stdout` (CLI) or `application/json` (HTTP); send diagnostics to `stderr`.
- [ ] Never hardcode API keys or echo secrets in stdout, stderr, or HTTP responses.
- [ ] Enforce `max_cost_usd`, support `dry_run: true`, and make `probe` safe to run, because `doctor` calls it.
- [ ] Bind example HTTP servers to `127.0.0.1` by default (never expose unauthenticated `0.0.0.0` listeners).
- [ ] Document setup and smoke-test steps in a concise README alongside your adapter.

---

## Adding a Community Recipe or Skill

Workflow recipes live under [recipes/](../recipes/README.md) and reusable host skills live under `skills/<skill-name>/SKILL.md`.

### Recipe / Skill Checklist

- [ ] Works across macOS, Linux, and Windows (no OS-locked shell syntax or hardcoded local model paths).
- [ ] Uses standard `fusion-bridge` MCP tools (`fusion_status`, `fusion_delegate`, `fusion_critique`, `fusion_fanout`, or `fusion_dispatch`) and built-in presets.
- [ ] Reminds host agents to verify provenance (`verification_needed: true`) against workspace files and real test commands.
- [ ] Has zero dependencies on private repositories or external local-only plugins.

---

## Pull Request Checklist

1. Keep PRs focused on one clear change (bug fix, adapter example, recipe, or scoped feature).
2. Include unit tests for any core `src/` or `bin/` change (`npm test`).
3. Verify `npm run doctor:offline` passes cleanly.
4. Describe what changed, what was tested, and what is explicitly out of scope in the PR description.

---

## Asset & Manifest Boundaries

- **`plugin.json` + `mcp_config.json` (repository root):** Antigravity plugin and MCP server manifests (`${PLUGIN_ROOT}/bin/fusion-bridge.mjs`). Keep both at root so Antigravity auto-discovery works. User-facing copy-paste config examples live in `examples/mcp_config.example.json` and `examples/fusion-bridge.env.example`.
- **`.claude-plugin/`:** Claude Code plugin and marketplace manifests (`plugin.json`, `marketplace.json`), version-locked with root `plugin.json` and `package.json`. A version bump must also change `server.json`, `assets/dashboard.html`, `website/package.json`, `website/package-lock.json`, `website/astro.config.mjs`, `CHANGELOG.md`, the fallback in `src/contracts/version.mjs`, and the version check in `test/contracts.test.mjs`.
- **`server.json`, `glama.json`, `Dockerfile`:** Official MCP Registry, Glama, and container manifests.
- **`assets/` (`dashboard.html`, `logo.svg`):** Runtime `ui://fusion-bridge/dashboard.html` MCP App and plugin icon shipped inside the npm tarball.
- **`docs/assets/`:** README and repository documentation graphics. The website uses its own copy in `website/public/assets/`, so change both.
- **`website/`:** Isolated Astro Starlight documentation site deployed to GitHub Pages. Excluded from `package.json` `"files"` and `npm pack` so the published npm package keeps `"dependencies": {}`.

---

## 15-Minute Manual Pre-Release Docs QA Checklist

Run this quick manual pass before tagging a release with documentation changes:

1. **Accessibility Insights FastPass:** Run Accessibility Insights for Web on the local preview (`website/dist/`) in both light and dark modes (`0` automated failures).
2. **Keyboard & Focus Sweep (`1280px` and `320px`):** Tab and Shift+Tab through every link, tablist, radio group, checkbox, `<pre tabindex="0">`, and copy button; confirm `2px` focus rings stay visible (WCAG 2.4.11 Focus Not Obscured).
3. **`400%` Zoom & Text Spacing (`1.4.10` / `1.4.12`):** Zoom to `400%` (or `320x568` viewport) and apply the WCAG text-spacing override; confirm `0` horizontal page scroll or clipped controls.
4. **Contrast & Motion Preferences:** Test Windows High Contrast (`forced-colors: active`) and `prefers-reduced-motion: reduce`.
5. **Screen-Reader Walkthrough:** Spend 3 minutes in NVDA (Windows) or VoiceOver (macOS) verifying landmarks, Host Setup tabs, Preset radio `aria-live` summary, Simulator APG tabs, and copy `role="status"` announcements.
