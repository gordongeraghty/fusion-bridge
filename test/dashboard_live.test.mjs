import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { validateConfig } from "../src/contracts/config_schema.mjs";
import { clearHardwareCache, probeHardware } from "../src/discovery/hardware.mjs";
import { runStatusTool } from "../src/tools/status.mjs";

const html = fs.readFileSync(new URL("../assets/dashboard.html", import.meta.url), "utf8");
const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));

function textOf(node) {
  return (node.textContent || "") + (node.children || []).map(textOf).join(" ");
}

/** Runs the dashboard script against a small fake DOM and a fake MCP host. */
function openDashboard(answerStatus) {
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
  const reply = (id, body) => listeners.message({ source: host, data: { jsonrpc: "2.0", id, ...body } });
  const host = {
    postMessage(msg) {
      if (msg.method === "ui/initialize") reply(msg.id, { result: {} });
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

test("cached_hardware reuses an old hardware reading, and a normal read does not", async () => {
  const realNow = Date.now;
  clearHardwareCache();
  try {
    const first = await probeHardware();
    assert.ok(Number.isFinite(Date.parse(first.probed_at)));
    Date.now = () => realNow() + 60 * 60 * 1000;
    assert.equal(await probeHardware({ anyAge: true }), first);
    assert.notEqual(await probeHardware(), first);
    const current = await probeHardware();
    assert.notEqual(await probeHardware({ anyAge: true, refresh: true }), current);
  } finally {
    Date.now = realNow;
    clearHardwareCache();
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
  const dash = openDashboard(() => payload([], { capabilities }));
  await dash.settle();
  await dash.poll();
  const chips = dash.el("backend-strip").children.map(textOf);
  assert.match(chips[0], /local not ready$/);
  assert.match(chips[1], /ZDR enforced$/);
  assert.match(chips[2], /no training · public only$/);
  assert.match(chips[3], /may train or log · public only$/);
  assert.match(chips[4], /no training$/);
  assert.equal(dash.text("backend-count"), "4/5 ready");
  assert.equal(dash.el("filter-bar").children.length, 5);
});

test("dashboard does not guess a policy from a compact reply, and fetches the full one at once", async () => {
  let full = null;
  const dash = openDashboard(() => full);
  await dash.settle();
  await dash.toolResult(payload([], { compact: true, capabilities: [cloud("paid")] }));
  assert.match(dash.text("backend-strip"), / cloud$/);
  assert.equal(dash.statusCalls.length, 1);

  full = payload([], { capabilities: [cloud("paid", { data_retention: "zdr" })] });
  await dash.toolResult(payload([], { compact: true, capabilities: [cloud("paid")] }));
  assert.equal(dash.statusCalls.length, 2);
  assert.match(dash.text("backend-strip"), /ZDR$/);
});

test("dashboard keeps the selected task and keyboard focus when a refresh brings a new task", async () => {
  let labels = ["second", "first"];
  const dash = openDashboard(() => payload(labels));
  await dash.settle();
  await dash.poll();
  const button = dash.el("task-list").children[1];
  dash.el("task-list").handlers.click({ target: button });
  dash.el("task-list").children[1].focus();

  const before = dash.el("task-list").children;
  await dash.poll();
  assert.equal(dash.el("task-list").children, before, "a refresh with no new task must not redraw the list");

  labels = ["third", "second", "first"];
  await dash.poll();
  const rows = dash.el("task-list").children;
  assert.match(textOf(rows[2]), /first/);
  assert.match(rows[2].className, /selected/);
  assert.equal(dash.document.activeElement, rows[2]);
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
  assert.match(dash.text("live-age"), /^Live · updated 0s ago$/);
  assert.equal(dash.text("hw-status"), "Low Headroom");
  assert.match(dash.text("hw-body"), /Insufficient free GPU memory\./);
  assert.match(dash.text("hw-body"), /Last Hardware Check \d\d:\d\d:\d\d/);

  answer = null;
  await dash.poll();
  assert.match(dash.text("live-age"), /^Stale · updated /);
  answer = payload(["a"]);
  await dash.poll();
  assert.match(dash.text("live-age"), /^Live · updated /);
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
    telemetry: { total_calls: 5, local_calls: 3, cloud_calls: 1, context_avoided_pct: 90, by_model: [], recent_tasks: [] },
  }));
  await dash.settle();
  await dash.poll();
  assert.match(dash.text("kpi-local-sub"), /3 local.*1 cloud.*1 other/);
  assert.deepEqual(dash.el("split-local").children.map((s) => s.style.flex), ["3 1 0", "1 1 0", "1 1 0"]);

  const all = dash.el("prompt-list").children.length;
  const cache = dash.el("prompt-filter").children.find((b) => b.dataset.flow === "Cache");
  dash.el("prompt-filter").handlers.click({ target: cache });
  assert.ok(all > 1);
  assert.equal(dash.el("prompt-list").children.length, 1);

  dash.document.hidden = true;
  dash.documentListeners.visibilitychange();
  assert.equal(dash.text("live-age"), "Paused while hidden");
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
