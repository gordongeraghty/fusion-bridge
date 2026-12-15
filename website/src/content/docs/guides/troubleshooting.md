---
title: Troubleshooting
description: Fix missing fusion_dispatch tools, airlock blocks, SSRF errors, local port discovery, and VRAM limits.
---

## Common issues and fixes

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `fusion_dispatch` is missing from `tools/list` | No compute adapter is enabled in `config.json` | Add a CLI or HTTP adapter in `~/.config/fusion-bridge/config.json` and restart your MCP host |
| `AIRLOCK_SECRET_DETECTED` or `SECRET_EGRESS_BLOCKED` | Secret or `local_only` marker blocked cloud egress | Remove secrets from the prompt/diff or route locally (`confidentiality: "local_only"`) |
| Local backend shows `reachable: false` | `llama-server`, Ollama, LM Studio, or vLLM is not listening | Start the local server (`ollama serve` or `llama-server --port 8080`) and run `npx -y fusion-bridge@latest status --json` |
| Cold `npx` fails inside a sandboxed host | Host blocks npm registry access | Install globally once (`npm install -g fusion-bridge`) and set `"command": "fusion-bridge"` |
| `doctor` fails on SSRF or URL validation | Remote backend uses `http://` or private IP | Use `https://` for non-loopback endpoints; keep local endpoints on `127.0.0.1` or `localhost` |
| Local dispatch skipped by VRAM guard | Free GPU VRAM is below `min_free_vram_mib` | Close unused GPU processes or tune `min_free_vram_mib` in `config.json` |

## Safe diagnostics

```bash
npx -y fusion-bridge@latest doctor --offline
npx -y fusion-bridge@latest status --json
```
