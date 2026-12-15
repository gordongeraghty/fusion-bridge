# Troubleshooting

## Common issues and fixes

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `fusion_dispatch` is missing from `tools/list` | No compute adapter is enabled in `config.json` | Add a CLI or HTTP adapter in `~/.config/fusion-bridge/config.json` and restart your MCP host (see [Provider cookbook](providers.md)) |
| `SECRET_EGRESS_BLOCKED` error on cloud call | Unredacted secret or `local_only` confidentiality detected by Layer-1 | Remove secrets from the prompt/diff or set `confidentiality: "local_only"` to route locally |
| Local backend shows `reachable: false` | `llama-server`, Ollama, LM Studio, or vLLM is not listening on its default port | Start the local server (`ollama serve` or `llama-server --port 8080`) and run `npx -y fusion-bridge@latest status --json` |
| Cold `npx` fails inside a sandboxed or offline host | Host blocks npm registry access on startup | Install globally once (`npm install -g fusion-bridge`) and set `"command": "fusion-bridge"` in your MCP config |
| `doctor` fails on SSRF or URL validation | Remote backend uses `http://` instead of `https://`, or points to a private/metadata IP | Use `https://` for all non-loopback endpoints; keep local endpoints on `127.0.0.1` or `localhost` |
| Local dispatch skipped due to VRAM guard | Free GPU VRAM is below `min_free_vram_mib` or external GPU load is high | Close unused GPU processes or adjust `min_free_vram_mib` in `config.json` |

## Collecting diagnostics safely

Run the offline and live diagnostics:

```bash
npx -y fusion-bridge@latest doctor --offline
npx -y fusion-bridge@latest status --json
```

`status --json` reports API key presence as booleans (`true`/`false`) only, never key values. Still inspect output before sharing in a public issue.
