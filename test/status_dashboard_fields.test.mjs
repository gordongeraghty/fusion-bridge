import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { validateConfig } from "../src/contracts/config_schema.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { runStatusTool } from "../src/tools/status.mjs";

function withLedger(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-dashboard-fields-"));
    try {
      await fn(createLedger({ configDir: dir }), dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const call = (extra) => ({
  tool: "fusion_critique",
  backend_id: "llama-server",
  model: "gemma",
  locality: "local",
  ok: true,
  prompt_tokens: 1000,
  completion_tokens: 100,
  ...extra,
});

test(
  "daily stats cover each local day once, keep empty days, and use the same totals as the session view",
  withLedger((ledger) => {
    const now = new Date(2026, 11, 24, 15, 0).getTime();
    const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
    ledger.recordEvent(call({ timestampMs: at(24, 0) })); // first moment of today
    ledger.recordEvent(call({ timestampMs: at(23, 23, 59) })); // last minute of yesterday
    ledger.recordEvent(call({ timestampMs: at(21, 12), ok: false }));
    ledger.recordEvent(call({ timestampMs: at(20, 23, 59) })); // one minute too old

    const daily = ledger.getDailyStats({ days: 4, now });
    assert.deepEqual(
      daily.map((d) => [d.date, d.calls]),
      [
        ["2026-12-21", 1],
        ["2026-12-22", 0],
        ["2026-12-23", 1],
        ["2026-12-24", 1],
      ]
    );
    assert.equal(daily[0].estimated_savings_usd, 0, "a failed call saves nothing");
    const [one] = ledger.getSessionStats().by_model;
    assert.equal(daily[3].estimated_savings_usd, one.estimated_savings_usd / one.succeeded_calls);
    assert.equal(daily[3].context_tokens_avoided, 1100);
  })
);

test("a clock change at midnight does not move calls to another day", () => {
  // Cairo skips from 00:00 to 01:00 on 24 April 2026, so that day has no midnight.
  const script = `
    import { createLedger } from ${JSON.stringify(new URL("../src/observability/ledger.mjs", import.meta.url).href)};
    const lines = [];
    const ledger = createLedger({ configDir: "unused", fs: {
      mkdirSync() {}, existsSync: () => true, appendFileSync: (_p, line) => lines.push(line), readFileSync: () => lines.join(""),
    } });
    for (const day of [22, 24]) {
      ledger.recordEvent({ ok: true, timestampMs: new Date(2026, 3, day, day === 24 ? 1 : 0, 30).getTime() });
    }
    const rows = ledger.getDailyStats({ days: 5, now: new Date(2026, 3, 24, 12).getTime() });
    console.log(JSON.stringify([new Date(2026, 3, 24).getHours(), ...rows.map((r) => [r.date, r.calls])]));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TZ: "Africa/Cairo" },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out), [
    1, // proves the zone applied: midnight became 01:00
    ["2026-04-20", 0],
    ["2026-04-21", 0],
    ["2026-04-22", 1],
    ["2026-04-23", 0],
    ["2026-04-24", 1],
  ]);
});

test(
  "model rows count secret calls, and recent tasks say when a call was cancelled",
  withLedger((ledger) => {
    ledger.recordEvent(call({ secret_detected: true }));
    ledger.recordEvent(call({ model: "adapter:http", ok: false, secret_detected: true, secret_blocked: true }));
    ledger.recordEvent(call({ model: "mock-critic-v1", secret_detected: true, redactions_applied: 3 }));
    ledger.recordEvent(call({ ok: false, aborted: true }));
    const stats = ledger.getSessionStats();
    const find = (model) => stats.by_model.find((m) => m.model === model);
    assert.deepEqual([find("gemma").secret_calls, find("gemma").redactions_applied], [1, 0]);
    assert.deepEqual([find("mock-critic-v1").secret_calls, find("mock-critic-v1").redactions_applied], [1, 3]);
    assert.deepEqual([find("gemma").secret_blocked_calls, find("adapter:http").secret_blocked_calls], [0, 1]);
    assert.deepEqual(stats.recent_tasks.map((t) => t.aborted), [true, false, false, false]);
  })
);

test("status repeats only the data policy the config declares", async () => {
  const provider = (base_url, extra) => ({ enabled: true, base_url, model: "m", api_key_env: "EXAMPLE_API_KEY", cost_tier: "low", ...extra });
  const { config } = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      unmarked: provider("https://api.example.com/v1"),
      marked: provider("https://api.example.com/v1", { data_retention: "trains_or_logs", enforce_zdr: true }),
      openrouter: provider("https://openrouter.ai/api/v1", { data_retention: "zdr" }),
    },
  });
  const { capabilities } = await runStatusTool(
    { verbose: true },
    {
      config,
      env: { EXAMPLE_API_KEY: "test-value" },
      deps: { probeHardware: async () => ({ platform: "linux" }), probeLocalEndpoints: async () => [], checkForUpdates: async () => null },
    }
  );
  const policy = (id) => {
    const { data_retention, enforce_zdr } = capabilities.find((c) => c.backend_id === id);
    return [data_retention, enforce_zdr];
  };
  assert.deepEqual(policy("unmarked"), [undefined, undefined]);
  assert.deepEqual(policy("marked"), ["trains_or_logs", undefined], "only OpenRouter requests carry the zero-retention rule");
  assert.deepEqual(policy("openrouter"), ["zdr", true]);
});

test(
  "the full status reply has the dashboard fields and no ledger path, and the compact reply has neither",
  withLedger(async (ledger, dir) => {
    ledger.recordEvent(call());
    const { config } = validateConfig({
      min_free_vram_mib: 6500,
      local_backends: [
        { id: "lm-studio", backend: "lm-studio", base_url: "http://127.0.0.1:1234/v1", enabled: true },
        { id: "vllm", backend: "vllm", base_url: "http://127.0.0.1:8000/v1", enabled: false },
      ],
    });
    const run = (args) =>
      runStatusTool(args, {
        config,
        ledger,
        env: {},
        deps: {
          probeHardware: async () => ({ platform: "win32", accelerator: "nvidia", gpu_count: 1, free_vram_mib: 3000 }),
          probeLocalEndpoints: async () => ["lm-studio", "vllm", "llama-server"].map((id) => ({ id, reachable: false })),
          checkForUpdates: async () => null,
        },
      });
    const full = await run({ verbose: true });
    assert.equal(full.telemetry_daily.length, 14);
    assert.equal(full.telemetry_daily.at(-1).calls, 1);
    assert.equal(full.headroom.min_free_vram_mib, 6500);
    assert.equal(full.headroom.ok, false);
    assert.equal(full.scorecard.total_calls, 1);
    assert.deepEqual(full.local_endpoints.map((e) => e.configured), [true, false, false]);

    const compact = await run({});
    assert.equal("telemetry_daily" in compact, false);
    assert.equal("configured" in compact.local_endpoints[0], false);
    assert.equal("min_free_vram_mib" in compact.headroom, false);
    for (const reply of [full, compact]) {
      assert.equal(JSON.stringify(reply).includes(path.basename(dir)), false, "no local path may reach the reply");
    }
  })
);
