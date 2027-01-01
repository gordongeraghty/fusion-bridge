import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDoctor } from "../src/cli/doctor.mjs";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import { createMcpServer } from "../src/mcp/server.mjs";

const RULES = { local_only: ["acme-secret"], no_qwen: ["lab-notes"] };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fb-scope-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, name, data) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function config(extra = {}) {
  const res = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 1.0,
    allow_cloud_images: true,
    local_backends: [],
    project_rules: RULES,
    ...extra,
  });
  assert.deepEqual(res.errors, []);
  return res.config;
}

const CLOUD = {
  candidate_id: "paid:cloud",
  backend_id: "openai",
  backend: "openai",
  provider: "openai",
  base_url: "https://api.openai.com/v1",
  api_key: "sk-made-up",
  api_key_env: "OPENAI_API_KEY",
  model: "gpt-6-luna",
  modalities: ["text", "image"],
  locality: "cloud",
  cost_tier: "low",
  tier: "deep",
  context_window: 128000,
  reachable: true,
};

const LOCAL = {
  ...CLOUD,
  candidate_id: "local:gemma",
  backend_id: "llama-server",
  backend: "llama-server",
  provider: "llama-server",
  base_url: "http://127.0.0.1:8080/v1",
  api_key_env: "",
  model: "gemma4-26b",
  locality: "local",
  cost_tier: "free",
  tier: "fast",
};

function server(repoRoot, { candidates = [CLOUD], cfg = config(), pathGuardOptions } = {}) {
  const sent = [];
  const instance = createMcpServer({
    config: cfg,
    repoRoot,
    pathGuardOptions: pathGuardOptions ?? { baseDir: repoRoot, allowedRoots: [repoRoot] },
    candidates,
    hardware: { gpuCount: 1, gpus: [{ index: 0 }] },
    configDir: repoRoot,
    env: {},
    deps: {
      callLlm: async (req) => {
        sent.push(req);
        return {
          ok: true,
          model: req.model,
          text: '{"verdict":"CONFIRMED","defect_class":"NONE","discrepancy":""}',
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    send: () => {},
  });
  let id = 0;
  const call = async (name, args) => {
    const res = await instance.handleMessage(
      { jsonrpc: "2.0", id: (id += 1), method: "tools/call", params: { name, arguments: args } },
      { emit: false }
    );
    assert.ok(res.result, JSON.stringify(res.error));
    return JSON.parse(res.result.content[0].text);
  };
  return { call, sent };
}

// A local command that leaves a mark when it runs.
function adapterConfig(root, extra = {}) {
  const mark = path.join(root, "adapter-ran");
  const script = `process.stdin.resume();process.stdin.on("end",()=>{require("fs").writeFileSync(${JSON.stringify(mark)},"");console.log(JSON.stringify({ok:true,status:"completed",result:{}}))})`;
  const cfg = config({
    allow_adapters: true,
    adapters: [
      {
        id: "tool",
        type: "cli",
        command: process.execPath,
        args: ["-e", script],
        enabled: true,
        capabilities: { modalities: ["text", "compute"], locality: "adapter", cost_tier: "low", tier: "compute", ...extra },
      },
    ],
  });
  return { cfg, mark };
}

test("a local_only project sends nothing to a compute adapter, by dispatch or by probe", async (t) => {
  const root = tempDir(t);
  const project = path.join(root, "acme-secret", "app");
  fs.mkdirSync(project, { recursive: true });
  for (const capabilities of [{}, { locality: "local" }]) {
    const { cfg, mark } = adapterConfig(root, capabilities);
    const { call } = server(project, { cfg });
    const res = await call("fusion_dispatch", { operation: "dispatch", payload: { note: "made-up" } });
    assert.equal(res.code, "DENY_LETHAL_TRIFECTA_EGRESS", JSON.stringify(res));
    assert.match(res.error, /local_only in project_rules/);
    const status = await call("fusion_status", { refresh: true });
    assert.equal(status.adapters[0].probed.ok, false);
    assert.match(status.adapters[0].probed.error, /local_only in project_rules/);
    assert.equal(fs.existsSync(mark), false);
  }

  // The same adapter runs for another project.
  const open = path.join(root, "open");
  fs.mkdirSync(open);
  const { cfg, mark } = adapterConfig(root);
  const res = await server(open, { cfg }).call("fusion_dispatch", { operation: "dispatch", payload: {} });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(fs.existsSync(mark), true);
});

test("a file from a local_only folder keeps the whole request off the cloud", async (t) => {
  const root = tempDir(t);
  write(root, "acme-secret/notes.txt", "made-up notes\n");
  write(root, "acme-secret/shot.png", PNG);
  write(root, "open/notes.txt", "made-up notes\n");
  write(root, "open/shot.png", PNG);
  const { call, sent } = server(root);
  const requests = [
    ["fusion_delegate", { task: "read", file_paths: ["open/notes.txt", "acme-secret/notes.txt"] }],
    ["fusion_delegate", { task: "look", images: [{ path: "acme-secret/shot.png" }] }],
    ["fusion_critique", { file_paths: ["acme-secret/notes.txt"], target: "cloud" }],
    ["fusion_fanout", { items: [{ task: "a" }, { task: "look", images: [{ path: "acme-secret/shot.png" }] }] }],
  ];
  for (const [name, args] of requests) {
    const res = await call(name, args);
    assert.match(JSON.stringify(res), /local_only|DENY_LETHAL_TRIFECTA_EGRESS/, name);
    assert.equal(sent.length, 0, `${name}: ${JSON.stringify(res)}`);
  }
  assert.equal((await call("fusion_delegate", { task: "read", file_paths: ["open/notes.txt"] })).ok, true);
  assert.equal((await call("fusion_delegate", { task: "look", images: [{ path: "open/shot.png" }] })).ok, true);
  assert.equal(sent.length, 2);
});

test("a committed spec file from a local_only folder keeps claimcheck off the cloud", async (t) => {
  const root = tempDir(t);
  write(root, "acme-secret/spec.txt", "post: a == b\n");
  for (const args of [
    ["init"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test User"],
    ["config", "core.autocrlf", "false"],
    ["add", "."],
    ["commit", "-m", "chore: lock spec"],
  ]) {
    assert.equal(spawnSync("git", args, { cwd: root }).status, 0, args.join(" "));
  }
  const { call, sent } = server(root);
  const res = await call("fusion_critique", {
    mode: "claimcheck",
    content: "x",
    requirement_text: "Must hold.",
    spec_path: "acme-secret/spec.txt",
    target: "cloud",
  });
  assert.equal(sent.length, 0, JSON.stringify(res));
});

test("a later turn of a conversation keeps the rule of the files it already read", async (t) => {
  const root = tempDir(t);
  write(root, "acme-secret/notes.txt", "made-up notes\n");
  const { call, sent } = server(root, { candidates: [LOCAL, CLOUD] });
  const first = await call("fusion_delegate", { task: "read", file_paths: ["acme-secret/notes.txt"], backend_id: "llama-server" });
  assert.ok(first.continuation_id, JSON.stringify(first));
  const id = first.continuation_id;
  const before = sent.length;
  const res = await call("fusion_delegate", { task: "more", continuation_id: id, backend_id: "openai" });
  assert.equal(sent.length, before, JSON.stringify(res));
});

test("links are followed: a server folder or a file that leads into a local_only folder", async (t) => {
  const root = tempDir(t);
  write(root, "acme-secret/app/notes.txt", "made-up notes\n");
  fs.mkdirSync(path.join(root, "open"));
  fs.symlinkSync(path.join(root, "acme-secret", "app"), path.join(root, "work"), "junction");
  fs.symlinkSync(path.join(root, "acme-secret"), path.join(root, "open", "shared"), "junction");

  const linked = server(path.join(root, "work"));
  await linked.call("fusion_delegate", { task: "hello" });
  assert.equal(linked.sent.length, 0);

  const open = server(path.join(root, "open"));
  await open.call("fusion_delegate", { task: "read", file_paths: ["shared/app/notes.txt"] });
  assert.equal(open.sent.length, 0);
  assert.equal((await open.call("fusion_delegate", { task: "hello" })).ok, true);
});

test("doctor's adapter probe follows the rules of the folder it is run in", async (t) => {
  const root = tempDir(t);
  const project = path.join(root, "acme-secret");
  fs.mkdirSync(project);
  const { cfg, mark } = adapterConfig(root);
  const here = process.cwd();
  process.chdir(project);
  try {
    await runDoctor({
      config: cfg,
      env: {},
      stdout: { write: () => true },
      deps: { probeHardware: async () => null, probeLocalEndpoints: async () => [] },
    });
  } finally {
    process.chdir(here);
  }
  assert.equal(fs.existsSync(mark), false);
});
