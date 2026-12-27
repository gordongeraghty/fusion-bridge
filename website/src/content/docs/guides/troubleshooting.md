---
title: Troubleshooting
description: Fix missing fusion_dispatch tools, airlock blocks, SSRF errors, local port discovery, and VRAM limits.
---

## Common issues and fixes

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `fusion_dispatch` is missing from `tools/list` | No compute adapter is enabled in `config.json` | Add a CLI or HTTP adapter in `~/.config/fusion-bridge/config.json` and restart your MCP host |
| `AIRLOCK_SECRET_DETECTED` from `fusion_delegate` or `fusion_critique` | The input contains a secret, so Layer-1 blocked every cloud backend, and no local backend could take the job | Remove the secret from the prompt, diff, or files. Or start a local model server and remove any cloud `backend_id` or `target: "cloud"` from the call |
| `SECRET_EGRESS_BLOCKED` from `fusion_dispatch` | The adapter payload contains a secret | Remove the secret from `payload` |
| Local backend shows `reachable: false` | `llama-server`, Ollama, LM Studio, or vLLM is not listening | Start the local server (`ollama serve` or `llama-server --port 8080`) and run `npx -y fusion-bridge@latest status --json` |
| Cold `npx` fails inside a sandboxed host | Host blocks npm registry access | Install globally once (`npm install -g fusion-bridge`) and set `"command": "fusion-bridge"` |
| `Refusing non-HTTPS remote URL` or `Blocked metadata or private network address` in a task error | A model backend uses remote `http://`, or a private network IP such as `192.168.x.x`. In `local-only` mode the error for such a backend is `External egress blocked by privacy_mode="local-only"`. `doctor` does not check these model URLs, so it can still pass | Use `https://` for non-loopback endpoints; keep local endpoints on `127.0.0.1` or `localhost` |
| `NO_ELIGIBLE_CANDIDATE` | Every backend was ruled out before the call. The error text gives the reason for each one | Fix the setting named for the backend you want. For `Insufficient free GPU/unified memory`, close unused GPU processes or tune `min_free_vram_mib` in `config.json` |
| `ECONNREFUSED` or `All N routed attempt(s) failed: connect ECONNREFUSED` | The local model server is not running | Start the server, then call `fusion_status` with `refresh: true` |
| Live `doctor` shows `FAIL` on `Local Endpoint & Configured Adapter Probe` | No local model server is reachable or set to start on demand, and no enabled cloud provider has a key. Or an adapter probe failed | Start a local server or enable a cloud provider. `doctor --offline` skips this check |
| LM Studio or vLLM is reachable but gets no tasks | Only `llama-server` and Ollama are on by default | Run `npx -y fusion-bridge@latest services enable lm-studio` (or `vllm`) |
| `ADAPTERS_POLICY_DISABLED` | An adapter is configured, but `allow_adapters` is `false` | Set `allow_adapters` to `true` and `privacy_mode` to `"hybrid"` in `config.json` |
| `PATH_GUARD_BLOCKED` | A path is outside the folder your MCP host starts Fusion Bridge in, does not exist, is a folder, or is a sensitive file such as `.env` | Use a text file inside that folder, or start your host in the project folder |
| `FILE_OFFLOAD_LIMIT_EXCEEDED` | A file is over 512 KB, or the files are over 2 MB in total | Send fewer or smaller files. One call accepts up to 32 files |
| `LLM_TIMEOUT` | The model did not finish within `timeout_ms` | Send less text or raise `timeout_ms` in `config.json` |
| `CONTINUATION_NOT_FOUND` | The `continuation_id` was not used for 30 minutes, or the server restarted | Call again without `continuation_id` |
| The dashboard does not open | Your host or its version does not support MCP Apps | Run `npx -y fusion-bridge@latest stats --session` in a terminal |
| The dashboard says `Not connected` | The page was opened outside an MCP host, or the host did not answer | Open it from your host, not as a file in a browser |
| The dashboard says `Stale` | The last refresh failed | Select **Refresh**. If that fails, restart the MCP server in your host |
| The dashboard says `Could not send it` | Your host did not accept the chat message | Select **Copy text** and paste it into the chat |
| The dashboard keeps saying `Short summary` | It has only the short `fusion_status` reply | Select **Refresh** |

## Safe diagnostics

```bash
npx -y fusion-bridge@latest doctor --offline
npx -y fusion-bridge@latest status --json
```
