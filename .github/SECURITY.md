# Security policy

## Layer-1 deterministic safety guarantees

Fusion Bridge enforces all trust and spend boundaries in deterministic Node.js code before any request leaves your machine:

1. **Secret redaction (`src/safety/redact.mjs`)**: strips `.env*` diff hunks, private keys, database connection URIs, JWTs, Stripe, Slack, Hugging Face, OpenAI, Anthropic, GitHub, AWS, Google, NVIDIA (`nvapi-`), Groq (`gsk_`), and Bearer tokens. This applies to requests that leave your machine. Set `redact_always: true` to apply it to local models too.
2. **Privacy airlock (`src/safety/airlock.mjs`)**: blocks cloud egress outright when a secret is found (`block_cloud_on_secret: true` by default) or `local_only` / `confidential` markers are present.
3. **Hard budget cap**: defaults to `max_cost_usd: 0.0` in `local-only` mode so paid cloud providers never run without explicit consent.
4. **SSRF and redirect guard (`src/safety/ssrf.mjs`)**: requires HTTPS for non-loopback URLs, blocks cloud metadata and private IP ranges, and enforces `redirect: "error"` on every `fetch()` call.
5. **Two-way prompt-injection fencing (`src/safety/fence.mjs`)**: wraps untrusted payloads in randomized boundary tags and sanitizes external model responses and HTTP error bodies.
6. **Path-traversal guard (`src/safety/path_guard.mjs`)**: confines local file and image reads to approved workspace boundaries and verifies image magic bytes.
7. **Zero remote telemetry**: the Savings and Health Ledger writes append-only JSONL strictly to your local config directory.

## Supported versions

Security fixes are released on the latest `2.x` package on npm (`fusion-bridge@latest`).

## Reporting a vulnerability

Do not open a public GitHub issue for security vulnerabilities.

1. Use GitHub Private Vulnerability Reporting on [gordongeraghty/fusion-bridge/security](https://github.com/gordongeraghty/fusion-bridge/security).
2. Include reproduction steps, the affected file or tool, and any observed `doctor` output (redact all real tokens or paths).

We will acknowledge reports within 48 hours and publish a patched npm release with Sigstore provenance once verified.
