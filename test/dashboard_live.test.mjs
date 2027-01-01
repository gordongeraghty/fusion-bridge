import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { validateConfig } from "../src/contracts/config_schema.mjs";
import { runStatusTool } from "../src/tools/status.mjs";

const html = fs.readFileSync(new URL("../assets/dashboard.html", import.meta.url), "utf8");
const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));

function textOf(node) {
  return (node.textContent || "") + (node.children || []).map(textOf).join(" ");
}

/** Runs the dashboard script against a small fake DOM and a fake MCP host. */
function openDashboard(answerStatus, { refuseMessages = false, messageResult = {} } = {}) {
  const byId = new Map();
  const document = { activeElement: null, hidden: false };
  const makeNode = () => {
    const node = {
      textContent: "",
      dataset: {},
      style: { setProperty() {} },
      children: [],
      handlers: {},
      setAttribute() {},
      getAttribute: (name) => node.dataset[name.replace("data-", "")],
      closest: () => node,
      addEventListener: (name, fn) => {
        node.handlers[name] = fn;
      },
      append: (...items) => {
        node.children.push(...items.map((i) => (typeof i === "string" ? { textContent: i } : i)));
      },
      replaceChildren: (...items) => {
        // As in a browser, removing the focused element drops the focus.
        if (node.children.includes(document.activeElement)) document.activeElement = null;
        node.children = [];
        node.append(...items);
      },
      focus: () => {
        document.activeElement = node;
      },
    };
    return node;
  };
  const el = (id) => {
    if (!byId.has(id)) byId.set(id, makeNode());
    return byId.get(id);
  };
  const documentListeners = {};
  el("scope-select").value = "session";
  el("rate-select").value = "3,15";
  Object.assign(document, {
    documentElement: makeNode(),
    body: makeNode(),
    createElement: makeNode,
    getElementById: el,
    addEventListener: (name, fn) => (documentListeners[name] = fn),
  });

  el("shortcut-toggle").checked = true;

  const listeners = {};
  const timers = [];
  const statusCalls = [];
  const messages = [];
  const reply = (id, body) => listeners.message({ source: host, data: { jsonrpc: "2.0", id, ...body } });
  const host = {
    postMessage(msg) {
      if (msg.method === "ui/initialize") reply(msg.id, { result: {} });
      if (msg.method === "ui/message") {
        messages.push(msg.params);
        reply(msg.id, refuseMessages ? { error: { message: "not supported" } } : { result: messageResult });
      }
      if (msg.method === "tools/call") {
        statusCalls.push(msg.params);
        const answer = answerStatus();
        reply(msg.id, answer ? { result: { structuredContent: answer } } : { error: { message: "host is gone" } });
      }
    },
  };
  vm.runInNewContext(script, {
    document,
    navigator: {},
    window: { parent: host, addEventListener: (name, fn) => (listeners[name] = fn) },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: (id) => {
      if (timers[id - 1]) timers[id - 1].fn = null;
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    document,
    el,
    documentListeners,
    statusCalls,
    messages,
    settle,
    text: (id) => textOf(el(id)),
    /** Fires the pending auto-refresh timer. */
    async poll() {
      const due = timers.filter((t) => t.fn && t.ms === 10000);
      assert.equal(due.length, 1, "exactly one auto-refresh must be pending");
      const { fn } = due[0];
      due[0].fn = null;
      fn();
      await settle();
      await settle();
    },
    async notify(params) {
      listeners.message({ source: host, data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params } });
      await settle();
      await settle();
    },
    async toolResult(structuredContent) {
      listeners.message({
        source: host,
        data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent } },
      });
      await settle();
      await settle();
    },
  };
}

const cloud = (backend_id, extra) => ({ backend_id, model: "m", locality: "cloud", reachable: true, ...extra });
const task = (label) => ({
  tool: "fusion_delegate",
  backend_id: "ollama",
  model: "qwen",
  locality: "local",
  ok: true,
  latency_ms: 10,
  prompt_tokens: 5,
  completion_tokens: 5,
  task_label: label,
});
const payload = (labels = [], extra = {}) => ({
  telemetry: { total_calls: labels.length, local_calls: labels.length, by_model: [], recent_tasks: labels.map(task) },
  ...extra,
});

/** Loads a fresh copy of the hardware module with fake GPU tools and a fake clock, so its real cache is tested. */
let hardwareCopies = 0;
async function openHardware() {
  const state = { now: Date.now(), nvidia: null, rocm: null, starts: 0 };
  const real = { execFile: childProcess.execFile, platform: os.platform, now: Date.now };
  const missing = Object.assign(new Error("not found"), { code: "ENOENT" });
  // The GPU tools are looked up on PATH and started by their full path, so stand-ins are put there.
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), "fb-gpu-tools-"));
  for (const name of ["nvidia-smi", "rocm-smi"]) {
    const file = path.join(tools, process.platform === "win32" ? `${name}.exe` : name);
    fs.writeFileSync(file, "", { mode: 0o755 });
  }
  const oldPath = process.env.PATH;
  process.env.PATH = [tools, oldPath].join(path.delimiter);
  childProcess.execFile = (file, _args, _options, done) => {
    const cmd = path.parse(file).name;
    if (cmd === "rocm-smi" && state.rocm) return done(null, state.rocm);
    if (cmd !== "nvidia-smi") return done(missing);
    state.starts += 1;
    if (state.nvidia instanceof Error) return done(state.nvidia);
    return done(null, state.nvidia);
  };
  // Apple Silicon is read without nvidia-smi, so run as Linux everywhere.
  os.platform = () => "linux";
  Date.now = () => state.now;
  syncBuiltinESMExports();
  const { probeHardware } = await import(`../src/discovery/hardware.mjs?copy=${(hardwareCopies += 1)}`);
  return {
    state,
    missing,
    probeHardware,
    restore() {
      childProcess.execFile = real.execFile;
      process.env.PATH = oldPath;
      fs.rmSync(tools, { recursive: true, force: true });
      os.platform = real.platform;
      Date.now = real.now;
      syncBuiltinESMExports();
    },
  };
}
const GPU_CSV = "Test GPU, 12000, 9000, 5, 50\n";
const HOUR = 60 * 60 * 1000;

test("cached_hardware reuses an old hardware reading, and a normal read does not", async () => {
  const hw = await openHardware();
  try {
    hw.state.nvidia = GPU_CSV;
    const first = await hw.probeHardware();
    assert.ok(Number.isFinite(Date.parse(first.probed_at)));
    assert.equal(first.gpu_count, 1);
    hw.state.now += HOUR;
    assert.equal(await hw.probeHardware({ anyAge: true }), first);
    assert.equal(hw.state.starts, 1);
    assert.notEqual(await hw.probeHardware(), first);
    const current = await hw.probeHardware();
    assert.notEqual(await hw.probeHardware({ anyAge: true, refresh: true }), current);
    assert.equal(hw.state.starts, 3);
  } finally {
    hw.restore();
  }
});

test("cached_hardware tries a failed GPU check again after a minute", async () => {
  const failures = { "timed out": Object.assign(new Error("timed out"), { killed: true, code: null }), "gave no GPU": "" };
  for (const [name, answer] of Object.entries(failures)) {
    const hw = await openHardware();
    try {
      hw.state.nvidia = answer;
      assert.equal((await hw.probeHardware({ anyAge: true })).gpu_count, 0);
      hw.state.nvidia = GPU_CSV;
      hw.state.now += 59_000;
      assert.equal((await hw.probeHardware({ anyAge: true })).gpu_count, 0, `${name}: must not start the tool on every poll`);
      assert.equal(hw.state.starts, 1);
      hw.state.now += 2_000;
      assert.equal((await hw.probeHardware({ anyAge: true })).gpu_count, 1, `${name}: must recover without a manual refresh`);
      hw.state.now += HOUR;
      await hw.probeHardware({ anyAge: true });
      assert.equal(hw.state.starts, 2);
    } finally {
      hw.restore();
    }
  }
});

test("cached_hardware tries again when nvidia-smi fails and only a second GPU was read", async () => {
  const hw = await openHardware();
  try {
    hw.state.nvidia = Object.assign(new Error("timed out"), { killed: true, code: null });
    hw.state.rocm = JSON.stringify({ card0: { "VRAM Total Memory (B)": "536870912", "VRAM Total Used Memory (B)": "0" } });
    assert.equal((await hw.probeHardware({ anyAge: true })).accelerator, "amd");
    hw.state.nvidia = GPU_CSV;
    hw.state.now += 61_000;
    assert.equal((await hw.probeHardware({ anyAge: true })).accelerator, "nvidia");
    // A clock that jumps back must not keep a failed reading.
    hw.state.nvidia = Object.assign(new Error("timed out"), { killed: true, code: null });
    await hw.probeHardware({ refresh: true });
    hw.state.nvidia = GPU_CSV;
    hw.state.now -= HOUR;
    assert.equal((await hw.probeHardware({ anyAge: true })).accelerator, "nvidia");
  } finally {
    hw.restore();
  }
});

test("cached_hardware does not keep looking for a GPU tool that is not installed", async () => {
  const hw = await openHardware();
  try {
    hw.state.nvidia = hw.missing;
    await hw.probeHardware({ anyAge: true });
    hw.state.now += HOUR;
    assert.equal((await hw.probeHardware({ anyAge: true })).gpu_count, 0);
    assert.equal(hw.state.starts, 1);
  } finally {
    hw.restore();
  }
});

test("fusion_status passes cached_hardware on, and lists public_only backends in both views", async () => {
  const provider = (extra) => ({
    enabled: true,
    base_url: "https://api.example.com/v1",
    model: "some-model",
    api_key_env: "EXAMPLE_API_KEY",
    cost_tier: "free",
    ...extra,
  });
  const { config } = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      open: provider({ data_retention: "no_training" }),
      locked: provider({ data_retention: "trains_or_logs" }),
    },
  });
  const seen = [];
  const run = (args) =>
    runStatusTool(args, {
      config,
      env: { EXAMPLE_API_KEY: "test-value" },
      deps: {
        probeHardware: async (options) => {
          seen.push([options.refresh, options.anyAge]);
          return { platform: "linux" };
        },
        probeLocalEndpoints: async () => [],
        checkForUpdates: async () => null,
      },
    });

  for (const args of [{}, { verbose: true, cached_hardware: true }]) {
    const { capabilities } = await run(args);
    const find = (id) => capabilities.find((c) => c.backend_id === id);
    assert.equal(find("locked").public_only, true);
    assert.equal("public_only" in find("open"), false);
  }
  assert.deepEqual(seen, [
    [false, false],
    [false, true],
  ]);
});

test("dashboard auto-refresh reads cached hardware, and only the button probes", async () => {
  const dash = openDashboard(() => payload(["a"]));
  await dash.settle();
  await dash.poll();
  await dash.poll();
  dash.el("refresh-btn").handlers.click();
  await dash.settle();
  assert.deepEqual(
    dash.statusCalls.map((c) => [c.name, c.arguments.refresh, c.arguments.cached_hardware]),
    [
      ["fusion_status", false, true],
      ["fusion_status", false, true],
      ["fusion_status", true, false],
    ]
  );
});

test("dashboard shows backend data policies before any task has run", async () => {
  const capabilities = [
    { backend_id: "ollama", model: "qwen", locality: "local", reachable: false },
    cloud("router", { data_retention: "zdr", enforce_zdr: true }),
    cloud("groq", { data_retention: "no_training", public_only: true }),
    cloud("trial", { data_retention: "trains_or_logs", public_only: true }),
    cloud("paid", { data_retention: "no_training" }),
  ];
  const full = capabilities.map((c) => ({ cost_tier: "free", ...c }));
  const dash = openDashboard(() => payload([], { privacy_mode: "hybrid", capabilities: full }));
  await dash.settle();
  await dash.poll();
  const chips = dash.el("backend-strip").children.map(textOf);
  assert.match(chips[0], /On this PC not ready$/);
  assert.match(chips[1], /Keeps nothing, enforced$/);
  assert.match(chips[2], /Does not train on it\. Public work only$/);
  assert.match(chips[3], /May keep or train on it\. Public work only$/);
  assert.match(chips[4], /Does not train on it$/);
  assert.equal(dash.text("backend-count"), "4 of 5 ready");
  assert.equal(dash.el("filter-bar").children.length, 7);
});

test("dashboard does not guess a policy from a compact reply, and fetches the full one at once", async () => {
  let full = null;
  const dash = openDashboard(() => full);
  await dash.settle();
  await dash.toolResult(payload([], { compact: true, capabilities: [cloud("paid")] }));
  assert.match(dash.text("backend-strip"), / Cloud$/);
  assert.equal(dash.statusCalls.length, 1);

  full = payload([], { capabilities: [cloud("paid", { data_retention: "zdr" })] });
  await dash.toolResult(payload([], { compact: true, capabilities: [cloud("paid")] }));
  assert.equal(dash.statusCalls.length, 2);
  assert.match(dash.text("backend-strip"), /Keeps nothing$/);
});

test("dashboard keeps the opened task and keyboard focus when a refresh brings a new task", async () => {
  let labels = ["second", "first"];
  const dash = openDashboard(() => payload(labels));
  await dash.settle();
  await dash.poll();
  const head = dash.el("task-list").children[1].children[0];
  head.handlers.click();
  head.focus();

  const before = dash.el("task-list").children;
  await dash.poll();
  assert.equal(dash.el("task-list").children, before, "a refresh with no new task must not redraw the list");

  labels = ["third", "second", "first"];
  await dash.poll();
  const rows = dash.el("task-list").children;
  assert.match(textOf(rows[2]), /first/);
  assert.match(rows[2].className, /open/);
  assert.equal(rows[2].children[1].hidden, false);
  assert.equal(dash.document.activeElement, rows[2].children[0]);
});

test("dashboard says when its numbers are stale, and when headroom is low", async () => {
  let answer = payload(["a"], {
    hardware: { platform: "win32", power_source: "ac", probed_at: "2026-12-24T10:00:00.000Z" },
    headroom: { ok: false, reason: "Insufficient free GPU memory." },
  });
  const dash = openDashboard(() => answer);
  await dash.settle();
  assert.equal(dash.text("live-age"), "Connecting...");
  await dash.poll();
  assert.match(dash.text("live-age"), /^Updated 0s ago$/);
  assert.equal(dash.text("hw-status"), "Low headroom");
  assert.match(dash.text("hw-body"), /Insufficient free GPU memory\./);
  assert.match(dash.text("hw-body"), /Last hardware check \d\d:\d\d:\d\d/);

  answer = null;
  await dash.poll();
  assert.match(dash.text("live-age"), /^Stale - \d+s old$/);
  answer = payload(["a"]);
  await dash.poll();
  assert.match(dash.text("live-age"), /^Updated /);
});

test("dashboard shortcuts refresh, stay out of selects, and can be turned off", async () => {
  const dash = openDashboard(() => payload(["a"]));
  await dash.settle();
  const press = async (extra = {}) => {
    dash.documentListeners.keydown({ key: "r", target: { tagName: "BODY" }, ...extra });
    await dash.settle();
    return dash.statusCalls.length;
  };
  assert.equal(await press(), 1);
  assert.equal(dash.statusCalls[0].arguments.refresh, true);
  assert.equal(await press({ target: { tagName: "SELECT" } }), 1);
  assert.equal(await press({ ctrlKey: true }), 1);
  dash.el("shortcut-toggle").checked = false;
  assert.equal(await press(), 1);
});

test("dashboard filters starter prompts, splits calls, and says when it is paused", async () => {
  const dash = openDashboard(() => ({
    telemetry: { total_calls: 5, local_calls: 3, cloud_calls: 1, context_avoided_pct: 90, by_model: [{ model: "qwen", locality: "local", calls: 3 }, { model: "gpt", locality: "cloud", calls: 1 }], recent_tasks: [] },
  }));
  await dash.settle();
  await dash.poll();
  assert.match(dash.text("kpi-local-sub"), /3 local.*1 cloud/);
  assert.equal(dash.text("kpi-local-note"), "1 more did not start.");
  assert.deepEqual(dash.el("split-local").children.map((s) => s.style.flex), ["3 1 0", "1 1 0", "1 1 0"]);

  const all = dash.el("prompt-list").children.length;
  const cache = dash.el("prompt-filter").children.find((b) => b.dataset.flow === "Cache");
  dash.el("prompt-filter").handlers.click({ target: cache });
  assert.ok(all > 1);
  assert.equal(dash.el("prompt-list").children.length, 1);

  dash.document.hidden = true;
  dash.documentListeners.visibilitychange();
  assert.equal(dash.text("live-age"), "Paused");
});

test("dashboard runs a manual refresh after an auto-refresh that is still in progress", async () => {
  const dash = openDashboard(() => payload(["a"]));
  await dash.settle();
  const autoRefresh = dash.toolResult(payload(["a"], { compact: true }));
  dash.el("refresh-btn").handlers.click();
  assert.deepEqual(dash.statusCalls.map((c) => c.arguments.refresh), [false]);
  await autoRefresh;
  await dash.settle();
  assert.deepEqual(dash.statusCalls.map((c) => c.arguments.refresh), [false, true]);
});

const nodes = (node) => [node, ...(node.children || []).flatMap(nodes)];
const buttonIn = (node, label) => nodes(node).find((n) => n.textContent === label && n.handlers?.click);

async function loaded(answer, options) {
  const dash = openDashboard(() => answer, options);
  await dash.settle();
  await dash.poll();
  return dash;
}

test("dashboard falls back to all time when the session is empty", async () => {
  const dash = await loaded({
    telemetry: { total_calls: 0, by_model: [], recent_tasks: [] },
    telemetry_all: { total_calls: 2, total_estimated_savings_usd: 1.5, by_model: [], recent_tasks: [task("older")] },
  });
  assert.equal(dash.text("kpi-saved"), "$1.50");
  assert.match(dash.text("range-text"), /all time/);
  assert.match(dash.text("task-list"), /older/);
});

test("dashboard leaves test-model rows out of the secret count, and says what reached the cloud", async () => {
  const row = (model, locality, secret_calls, redactions_applied) => ({
    backend_id: "b", model, locality, calls: 4, secret_calls, redactions_applied,
  });
  const stats = (by_model, secrets_detected_total, redactions_applied_total) => ({
    telemetry: { total_calls: 8, secrets_detected_total, redactions_applied_total, by_model, recent_tasks: [] },
  });
  const local = await loaded(stats([row("qwen", "local", 2, 0), row("mock-critic-v1", "local", 3, 7)], 5, 7));
  assert.equal(local.text("kpi-safety"), "2");
  assert.match(local.text("kpi-safety-sub"), /None left this PC/);
  assert.match(local.text("receipts"), /Secrets hidden: 0\. Not counted: 3 test calls with a secret, 7 secrets hidden/);

  const cloudUse = await loaded(stats([row("big", "cloud", 2, 4)], 2, 4));
  assert.match(cloudUse.text("kpi-safety-sub"), /4 secrets hidden before leaving this PC/);
  assert.match(cloudUse.text("receipts"), /Secrets hidden: 4\./);
  assert.doesNotMatch(cloudUse.text("receipts"), /None left|test/);
});

test("dashboard names blocked, cancelled and unanswered runs apart", async () => {
  const run = (extra) => ({ ...task("x"), ok: false, ...extra });
  const dash = await loaded({
    telemetry: {
      total_calls: 3,
      by_model: [],
      recent_tasks: [run({ secret_blocked: true }), run({ aborted: true }), run({ error_code: "constructor" })],
    },
  });
  const rows = dash.el("task-list").children.map((r) => textOf(r.children[0]));
  assert.match(rows[0], /Blocked/);
  assert.match(rows[1], /Cancelled/);
  assert.match(rows[2], /No answer/);
});

test("dashboard sends a chat request only after Send, and offers the text to copy when refused", async () => {
  for (const refuseMessages of [false, true]) {
    const dash = await loaded(payload(["a"]), { refuseMessages });
    dash.el("task").value = "Read build.log";
    dash.el("offload-go").handlers.click();
    await dash.settle();
    assert.equal(dash.messages.length, 0);
    buttonIn(dash.el("offload-slot"), "Send to chat").handlers.click();
    await dash.settle();
    await dash.settle();
    assert.equal(dash.messages.length, 1);
    assert.match(dash.messages[0].content[0].text, /local model only.*Read build\.log/);
    if (refuseMessages) {
      assert.ok(buttonIn(dash.el("offload-slot"), "Copy text"));
      assert.match(dash.text("offload-slot"), /Read build\.log/);
    } else {
      assert.match(dash.text("offload-slot"), /Sent to chat\./);
    }
  }
});

test("dashboard reads sensibly with no GPU, no local server and no cloud key", async () => {
  const dash = await loaded(payload([], {
    hardware: { platform: "linux", accelerator: "cpu-only", gpu_count: 0, gpus: [], total_vram_mib: 0, free_vram_mib: 0 },
    headroom: { ok: true, min_free_vram_mib: 4096 },
    capabilities: [],
    local_endpoints: [],
    cloud_keys_present: {},
  }));
  assert.match(dash.text("hw-body"), /No GPU found/);
  assert.match(dash.text("health-card"), /No model is ready.*No GPU found.*Set up a local model server/s);
  for (const id of ["hw-body", "health-card", "status-now", "server-list", "key-list", "model-list", "backend-strip"]) {
    assert.doesNotMatch(dash.text(id), /NaN|undefined|null|GB of GPU/, id);
  }
});

test("dashboard tests a local server with one probe, and shows that server's result", async () => {
  const endpoint = { id: "llama-server", base_url: "http://127.0.0.1:8080/v1", reachable: false, latency_ms: 9, error: "ECONNREFUSED" };
  const dash = await loaded(payload([], { local_endpoints: [endpoint] }));
  const before = dash.statusCalls.length;
  buttonIn(dash.el("server-list"), "Test llama-server").handlers.click();
  await dash.settle();
  await dash.settle();
  assert.deepEqual(dash.statusCalls.slice(before).map((c) => [c.name, c.arguments.refresh]), [["fusion_status", true]]);
  assert.match(dash.text("server-list"), /Not running\. Port 8080 refused the connection\./);
});

const settings = (extra) =>
  payload(["a"], {
    active_preset: "local-only", privacy_mode: "local-only", cloud_spend_opt_in: false, max_cost_usd: 0, allow_adapters: false,
    ...extra,
  });

test("dashboard says when the live settings are looser than the preset, and offers a reset", async () => {
  const dash = await loaded(settings({ privacy_mode: "hybrid", cloud_spend_opt_in: true, max_cost_usd: 0.5 }));
  assert.match(dash.text("preset-list"), /Changed from the preset\. Now: Local and cloud, paid cloud calls allowed, spend limit \$0\.50/);
  assert.doesNotMatch(dash.text("preset-list"), /Nothing leaves this PC/);
  const current = nodes(dash.el("preset-card")).find((n) => n.textContent === "Local only" && n.handlers?.click);
  current.handlers.click();
  assert.match(dash.text("preset-slot"), /Reset Fusion Bridge to the local-only preset/);
  assert.equal(dash.messages.length, 0);

  const stricter = await loaded(settings({ active_preset: "research-multicloud", privacy_mode: "hybrid", allow_adapters: true }));
  assert.doesNotMatch(stricter.text("preset-list"), /Changed from the preset/);
  assert.match(stricter.text("preset-list"), /your own limit is \$0\.00/);
});

test("dashboard counts a cloud model as ready only when the settings allow it", async () => {
  const capabilities = [cloud("gemini", { cost_tier: "low" })];
  const keys = { GEMINI_API_KEY: true };
  const blocked = await loaded(settings({ privacy_mode: "hybrid", capabilities, cloud_keys_present: keys }));
  assert.equal(blocked.text("backend-count"), "0 of 1 ready");
  assert.match(blocked.text("backend-strip"), /Blocked by your settings$/);
  assert.match(blocked.text("key-list"), /Key found, blocked by your settings/);
  assert.doesNotMatch(blocked.text("status-now"), /Cloud models are ready/);

  const paid = await loaded(settings({ privacy_mode: "hybrid", cloud_spend_opt_in: true, max_cost_usd: 1, capabilities, cloud_keys_present: keys }));
  assert.equal(paid.text("backend-count"), "1 of 1 ready");
  assert.match(paid.text("status-now"), /Cloud models are ready/);
  assert.match(paid.text("key-list"), /Key found, in use/);

  const unsaid = await loaded(settings({ privacy_mode: "hybrid", capabilities: [cloud("gemini")], cloud_keys_present: keys }));
  assert.equal(unsaid.text("backend-count"), "");
  assert.doesNotMatch(unsaid.text("status-now") + unsaid.text("key-list"), /are ready|No model is ready|in use|Blocked/);
});

test("dashboard finds a provider's key when its variable has a non-standard name", async () => {
  const rows = (dash) => dash.el("key-list").children.map((row) => nodes(row).map((n) => n.textContent).filter(Boolean).join(" "));
  const show = async (capabilities, cloud_keys_present) =>
    rows(await loaded(settings({ privacy_mode: "hybrid", capabilities, cloud_keys_present }))).join("\n");
  const free = (id) => cloud(id, { cost_tier: "free" });

  // Gemini runs on GEMINI_FREE_API_KEY here, so GEMINI_API_KEY is not set.
  const other = await show([free("gemini")], { GEMINI_API_KEY: false, OPENAI_API_KEY: false });
  assert.match(other, /Gemini.*Key found, in use/);
  assert.match(other, /OpenAI.*No key/);
  assert.match(await show([], { GEMINI_API_KEY: true }), /Gemini.*Key found, not in use/);
  assert.match(await show([free("my-cloud")], {}), /my-cloud.*Key found, in use/);
});

test("dashboard guesses no secret count or unmatched calls from a compact reply", async () => {
  const dash = openDashboard(() => null);
  await dash.settle();
  await dash.toolResult({
    compact: true,
    telemetry: {
      total_calls: 40, local_calls: 30, cloud_calls: 2,
      by_model: [{ backend_id: "b", model: "q", locality: "local", calls: 3 }], recent_tasks: [],
    },
  });
  assert.equal(dash.text("kpi-safety"), "-");
  assert.equal(dash.text("kpi-safety-sub"), "Press Refresh");
  assert.doesNotMatch(dash.text("receipts"), /No secret/);
  assert.match(dash.text("kpi-local-sub"), /30 local, 2 cloud/);
  assert.equal(dash.text("kpi-local-note"), "");
});

test("dashboard keeps the good status when a tool result is an error or empty", async () => {
  const dash = await loaded(payload(["a"]));
  for (const params of [{ isError: true, structuredContent: { telemetry: { total_calls: 0 } } }, { content: [] }]) {
    const before = dash.statusCalls.length;
    await dash.notify(params);
    assert.deepEqual(dash.statusCalls.slice(before).map((c) => c.arguments.refresh), [false]);
    assert.match(dash.text("task-list"), /a/);
    assert.equal(dash.text("runs-title"), "Latest 1 of 1 runs");
  }
});

test("dashboard does not count research jobs elsewhere as run on this PC", async () => {
  const row = (locality, model, calls, secret_calls = 0) => ({ backend_id: "b", model, locality, calls, secret_calls });
  const dash = await loaded({
    telemetry: {
      total_calls: 10, secrets_detected_total: 2, recent_tasks: [],
      by_model: [row("local", "q", 4), row("local", "none", 3), row("adapter", "adapter:cli", 2, 2)],
    },
  });
  assert.match(dash.text("kpi-local-sub"), /4 local, 0 cloud/);
  assert.equal(dash.text("kpi-local-note"), "2 research jobs elsewhere. 4 more did not start.");
  assert.match(dash.text("kpi-safety-sub"), /2 calls with a secret went to research jobs elsewhere/);
  assert.doesNotMatch(dash.text("receipts"), /None left this PC/);
});

test("dashboard names a configured server that is not running", async () => {
  const server = (id, configured) => ({ id, configured, reachable: false });
  const dash = await loaded(settings({ capabilities: [], local_endpoints: [server("vllm", false), server("lm-studio", true)] }));
  assert.match(dash.text("status-now"), /LM Studio is not running.*Start LM Studio/s);
  assert.doesNotMatch(dash.text("status-now"), /Set up a local model server|vLLM/);
});

test("dashboard calls a local model Live only when its server has it", async () => {
  const capabilities = ["qwen", "llama3"].map((model) => ({ backend_id: "ollama", model, locality: "local", reachable: true }));
  const dash = await loaded(settings({ capabilities, local_endpoints: [{ id: "ollama", reachable: true, model_ids: ["llama3:latest"] }] }));
  const rows = dash.el("model-list").children.map((r) => textOf(r.children[0]));
  assert.match(rows.find((r) => r.includes("qwen")), /Not installed in Ollama/);
  assert.match(rows.find((r) => r.includes("llama3")), /Live/);
  assert.equal(dash.text("backend-count"), "1 of 2 ready");
});

test("dashboard says a server that answers with an error is running, and drops an outdated result", async () => {
  let endpoint = { id: "llama-server", reachable: false, error: "HTTP 503" };
  const dash = openDashboard(() => payload([], { local_endpoints: [endpoint] }));
  await dash.settle();
  await dash.poll();
  buttonIn(dash.el("server-list"), "Test llama-server").handlers.click();
  await dash.settle();
  await dash.settle();
  assert.match(dash.text("server-list"), /Running, but it answered with error 503\./);
  endpoint = { id: "llama-server", reachable: true };
  await dash.poll();
  assert.doesNotMatch(dash.text("server-list"), /error 503/);
});

test("dashboard keeps an open review box and its focus when a refresh adds a run", async () => {
  const critique = (label) => ({ ...task(label), tool: "fusion_critique" });
  let tasks = [critique("critique [security]")];
  const dash = openDashboard(() => ({ telemetry: { total_calls: tasks.length, by_model: [], recent_tasks: tasks } }));
  await dash.settle();
  await dash.poll();
  for (const id of ["task-list", "last-card"]) buttonIn(dash.el(id), "Run a critique like this again").handlers.click();
  const send = buttonIn(dash.el("task-list"), "Send to chat");
  send.focus();
  tasks = [task("newer"), ...tasks];
  await dash.poll();
  for (const id of ["task-list", "last-card"]) assert.match(dash.text(id), /Check for: security/, id);
  assert.equal(buttonIn(dash.el("task-list"), "Send to chat"), send);
  assert.equal(dash.document.activeElement, send);
  buttonIn(dash.el("task-list"), "Cancel").handlers.click();
  assert.match(dash.text("task-list"), /newer/);
});

test("dashboard reviews an update request before sending, and does not claim a failed one", async () => {
  const update_check = { update_available: true, current_version: "2.4.1", latest_version: "9.0.0" };
  const dash = await loaded(payload(["a"], { update_check }), { messageResult: { isError: true } });
  const ask = { closest: () => ask, getAttribute: () => "ask", dataset: {}, focus() {} };
  dash.el("update-banner").handlers.click({ target: ask });
  await dash.settle();
  assert.equal(dash.messages.length, 0);
  buttonIn(dash.el("update-slot"), "Send to chat").handlers.click();
  await dash.settle();
  await dash.settle();
  assert.equal(dash.messages.length, 1);
  assert.match(dash.messages[0].content[0].text, /v9\.0\.0/);
  assert.doesNotMatch(dash.text("update-slot"), /Sent to chat/);
  assert.ok(buttonIn(dash.el("update-slot"), "Copy text"));
});

test("dashboard shows research jobs as on only when an enabled adapter is allowed", async () => {
  const job = { backend_id: "personal-research-router", model: "adapter:cli", locality: "adapter", calls: 1 };
  for (const [adapters, allow_adapters, label] of [
    [[{ id: "personal-research-router", enabled: true }], true, /Turned on/],
    [[{ id: "personal-research-router", enabled: true }], false, /Turned off/],
    [[{ id: "personal-research-router", enabled: false }], true, /Turned off/],
    [[], true, /Not set up/],
  ]) {
    const dash = await loaded({ adapters, allow_adapters, telemetry: { total_calls: 1, by_model: [job], recent_tasks: [] } });
    assert.match(dash.text("model-list"), label);
  }
});

test("dashboard never says a blocked secret was sent, or that a model saw it", async () => {
  const secretRow = (locality, extra) => ({ backend_id: "b", model: "m", locality, calls: 1, secret_calls: 1, redactions_applied: 0, ...extra });
  const show = (row, blocked) =>
    loaded({ telemetry: { total_calls: 1, local_calls: 1, secrets_detected_total: 1, secrets_blocked_total: blocked, by_model: [row].filter(Boolean), recent_tasks: [] } });

  const job = await show(secretRow("adapter", { secret_blocked_calls: 1 }), 1);
  assert.doesNotMatch(job.text("receipts") + job.text("kpi-local-note"), /elsewhere|saw the original/);
  assert.match(job.text("receipts"), /None left this PC\./);

  const early = await show(null, 1);
  assert.doesNotMatch(early.text("receipts"), /saw the original/);
  assert.equal(early.text("kpi-local"), "None", "a call that never started did not run on this PC");
  assert.equal(early.text("kpi-local-note"), "1 more did not start.");

  const read = await show(secretRow("local", { secret_blocked_calls: 0 }), 0);
  assert.match(read.text("receipts"), /None left this PC\. Local models saw the original text\./);
  const sent = await show(secretRow("adapter", { secret_blocked_calls: 0 }), 0);
  assert.match(sent.text("receipts"), /went to research jobs elsewhere/);
});

test("dashboard says when a cloud service has no stated data policy, and never calls it safe", async () => {
  const chips = async (extra) => {
    const dash = await loaded(payload([], { privacy_mode: "hybrid", capabilities: [cloud("a", { cost_tier: "free", ...extra })] }));
    return dash.text("backend-strip");
  };
  assert.match(await chips({}), /Data use not stated/);
  assert.match(await chips({ public_only: true }), /Data use not stated\. Public work only/);
  assert.doesNotMatch(await chips({ data_retention: "no_training" }), /not stated/);
});

test("dashboard says how old the GPU reading is when polls reuse it", async () => {
  const at = (minutes) => ({
    hardware: { platform: "win32", total_vram_mib: 12000, free_vram_mib: 9000, probed_at: new Date(Date.now() - minutes * 60000).toISOString() },
  });
  const fresh = await loaded(payload(["a"], at(1)));
  assert.doesNotMatch(fresh.text("health-card"), /last checked/);
  const old = await loaded(payload(["a"], at(14)));
  assert.match(old.text("health-card"), /GPU last checked 14m ago\. Press Refresh\./);
  assert.match(old.text("status-now"), /GPU last checked 14m ago/);
});

test("dashboard closes a review box with its row, so the run list moves again", async () => {
  const critique = (ts) => ({ ...task("critique [security]"), tool: "fusion_critique", ts });
  let runs = [critique("2026-12-24T10:00:00Z")];
  const dash = openDashboard(() => ({ telemetry: { total_calls: runs.length, by_model: [], recent_tasks: runs } }));
  await dash.settle();
  await dash.poll();
  const listed = () => dash.el("task-list").children.length;
  const head = dash.el("task-list").children[0].children[0];
  head.handlers.click();
  buttonIn(dash.el("task-list"), "Run a critique like this again").handlers.click();
  runs = [critique("2026-12-24T11:00:00Z"), ...runs];
  await dash.poll();
  assert.equal(listed(), 1, "nothing moves under an open review box");
  head.handlers.click();
  assert.equal(listed(), 2);
  assert.equal(dash.messages.length, 0);
});

test("dashboard keeps a server's HTTP error while the failure is cached, then lets it go", async () => {
  const server = (extra) => payload([], { local_endpoints: [{ id: "vllm", base_url: "http://127.0.0.1:8000/v1", reachable: false, cached: false, ...extra }] });
  let answer = server({ error: "HTTP 503" });
  const dash = openDashboard(() => answer);
  await dash.settle();
  await dash.poll();
  assert.match(dash.text("server-list"), /Error 503/);
  answer = server({ cached: true, error: "Cached unreachable endpoint." });
  await dash.poll();
  assert.match(dash.text("server-list"), /Error 503/);
  answer = server({ error: "connect ECONNREFUSED" });
  await dash.poll();
  assert.match(dash.text("server-list"), /Offline/);
  assert.doesNotMatch(dash.text("server-list"), /503/);
});
