# Community Compute Adapter Examples (`probe` / `route` / `dispatch`)

`fusion-bridge` core never imports cloud GPU SDKs, Python packages, or vendor-specific libraries. Instead, external compute routers and specialized pipelines (Colab, Kaggle, Modal, RunPod, Slurm, Whisper/FFmpeg workers, custom scripts) plug in via **`~/.config/fusion-bridge/config.json`** using a simple, language-agnostic **CLI JSON** or **HTTP JSON** contract.

Once at least one compute adapter is configured, `fusion-bridge` automatically registers the **`fusion_dispatch`** MCP tool in `tools/list`.

---

## Included Starter Templates

| File | Transport | Runtime | Best For |
| :--- | :--- | :--- | :--- |
| [`cli_adapter_template.py`](cli_adapter_template.py) | CLI JSON (`stdin` -> `stdout`) | Python 3 stdlib (zero deps) | Batch CLI tools, Slurm wrappers, Kaggle/Colab/Modal Python scripts, local media tools |
| [`http_adapter_template.mjs`](http_adapter_template.mjs) | HTTP JSON (`POST /` with `operation`, plus `/probe`, `/route`, `/dispatch`) | Node.js 18+ ESM (zero deps) | Persistent daemons, multi-host schedulers, containerized compute gateways |

---

## The Three-Operation Contract

Both CLI and HTTP adapters implement the exact same three `operation` values (`probe`, `route`, `dispatch`):

### 1. `probe`
Checks live availability, capabilities, and headroom without spending money or launching jobs.

**Request envelope (`stdin` for CLI / `POST <adapter.url>` for HTTP):**
```json
{
  "schema_version": 1,
  "request_id": "req-001",
  "operation": "probe",
  "confidentiality_tier": "internal",
  "timeout_ms": 30000,
  "payload": {}
}
```

**Response:**
```json
{
  "schema_version": 1,
  "ok": true,
  "status": "ok",
  "result": {
    "adapter": "example-cli-adapter",
    "available": true,
    "locality": "adapter",
    "tier": "compute",
    "cost_tier": "free",
    "modalities": ["compute"],
    "capabilities": {
      "async_jobs": true,
      "dry_run": true
    },
    "health": "ok"
  },
  "error": null,
  "metadata": {
    "adapter": "example-cli-adapter",
    "operation": "probe",
    "request_id": "req-001"
  }
}
```

### 2. `route`
Evaluates whether this adapter should handle a proposed workload and estimates cost/latency without launching anything.

**Request envelope (`stdin` for CLI / `POST <adapter.url>` for HTTP):**
```json
{
  "schema_version": 1,
  "request_id": "req-002",
  "operation": "route",
  "confidentiality_tier": "internal",
  "timeout_ms": 30000,
  "payload": {
    "task": "Run fine-tuning evaluation sweep on 2x GPU",
    "modality": "compute",
    "max_cost_usd": 0.5,
    "requirements": {
      "gpu": true,
      "min_vram_gb": 16
    }
  }
}
```

**Response:**
```json
{
  "schema_version": 1,
  "ok": true,
  "status": "ok",
  "result": {
    "eligible": true,
    "score": 0.85,
    "estimated_cost_usd": 0.12,
    "estimated_latency_s": 45,
    "target": "example-gpu-queue",
    "reason": "GPU capacity available within budget cap"
  },
  "error": null,
  "metadata": {
    "adapter": "example-cli-adapter",
    "operation": "route",
    "request_id": "req-002"
  }
}
```

### 3. `dispatch`
Executes or enqueues the workload while strictly honoring `dry_run` and `max_cost_usd`.

**Request envelope (`stdin` for CLI / `POST <adapter.url>` for HTTP):**
```json
{
  "schema_version": 1,
  "request_id": "req-003",
  "operation": "dispatch",
  "confidentiality_tier": "internal",
  "timeout_ms": 60000,
  "payload": {
    "task": "Run evaluation script",
    "entrypoint": "eval.py",
    "args": ["--limit", "100"],
    "max_cost_usd": 0.5,
    "dry_run": true,
    "timeout_ms": 60000
  }
}
```

**Response:**
```json
{
  "schema_version": 1,
  "ok": true,
  "status": "ok",
  "result": {
    "status": "completed",
    "job_id": "job-9f8e7d6c",
    "dry_run": true,
    "output": "Dry-run accepted; no external compute launched.",
    "usage": {
      "estimated_cost_usd": 0.0,
      "duration_ms": 2
    },
    "provenance": {
      "adapter": "example-cli-adapter",
      "verification_needed": true
    }
  },
  "error": null,
  "metadata": {
    "adapter": "example-cli-adapter",
    "operation": "dispatch",
    "request_id": "req-003"
  }
}
```

---

## Registering Adapters in `~/.config/fusion-bridge/config.json`

Run `npx fusion-bridge init --preset research-multicloud`, then add an `adapters` array. Check that `allow_adapters` is `true` and `privacy_mode` is `"hybrid"` in the file. An adapter with a `cost_tier` other than `"free"` also needs `cloud_spend_opt_in: true` and a `max_cost_usd` above `0`. Fields already in the file win over the preset, so changing only `active_preset` is not enough. A minimal file looks like this:

```json
{
  "schema_version": 1,
  "active_preset": "research-multicloud",
  "adapters": [
    {
      "id": "my-cli-compute",
      "type": "cli",
      "enabled": true,
      "command": "python3",
      "args": ["/path/to/my_compute_adapter.py"],
      "timeout_ms": 15000,
      "capabilities": {
        "modalities": ["compute"],
        "locality": "adapter",
        "cost_tier": "low",
        "tier": "compute"
      }
    },
    {
      "id": "my-http-compute",
      "type": "http",
      "enabled": true,
      "url": "http://127.0.0.1:8787/",
      "headers": {
        "X-Adapter-Client": "fusion-bridge"
      },
      "timeout_ms": 15000,
      "capabilities": {
        "modalities": ["compute"],
        "locality": "adapter",
        "cost_tier": "low",
        "tier": "compute"
      }
    }
  ]
}
```

Optional fields:

- **CLI adapters:** `cwd` sets the working folder, and `env` adds environment variables. The adapter also gets every environment variable that Fusion Bridge has, so keep API keys in your shell and not in `env`.
- **HTTP adapters:** `headers` are sent with each request exactly as written. If you start the HTTP template with `FUSION_ADAPTER_TOKEN` set, it rejects requests without that token. Add `"Authorization": "Bearer <token>"` to `headers`. This token is stored as plain text in `config.json`, so use one made only for this adapter.

---

## Smoke-Testing the Templates Locally

### CLI Adapter Template (Python 3)

```bash
echo '{"schema_version":1,"operation":"probe","request_id":"smoke-1","confidentiality_tier":"internal","timeout_ms":30000,"payload":{}}' | python3 adapters/examples/cli_adapter_template.py
```

### HTTP Adapter Template (Node.js 18+)

Terminal 1:
```bash
node adapters/examples/http_adapter_template.mjs
```

Terminal 2:
```bash
curl -sS -X POST http://127.0.0.1:8787/ \
  -H "Content-Type: application/json" \
  -d '{"schema_version":1,"operation":"probe","request_id":"smoke-2","confidentiality_tier":"internal","timeout_ms":30000,"payload":{}}'
```

---

## Security & Reliability Rules

1. **Loopback or HTTPS Only:** `fusion-bridge` Layer 1 enforces SSRF validation and `redirect: "error"` on every HTTP adapter call. Non-loopback HTTP adapters must use `https://`.
2. **Pure JSON Output:** CLI adapters must write only valid JSON to `stdout` and send any logs or stack traces to `stderr`.
3. **Never Echo Secrets:** Read provider credentials from environment variables inside your adapter; never return API keys or tokens in responses or logs.
4. **Always Support `probe` and `dry_run: true`:** `npx fusion-bridge doctor` and `fusion_status` with `refresh: true` call `probe`, so it must not start a job or cost money. Your agent sends `dry_run: true` in the `dispatch` payload to test a job before the real run.
