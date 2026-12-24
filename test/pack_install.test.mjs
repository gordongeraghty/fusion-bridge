import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_VERSION = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")
).version;

function createIsolatedEnv(emptyCfgDir) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("FUSION_")) {
      delete env[key];
    }
  }
  env.FUSION_CONFIG_DIR = emptyCfgDir;
  env.FUSION_LEGACY_ENV_PATH = path.join(emptyCfgDir, "missing.env");
  env.FUSION_OFFLINE = "1";
  return env;
}

test("cold-tarball npm pack E2E validates archive contents, CLI commands, stdio MCP server, and init", async (t) => {
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-bridge-pack-e2e-"));
  const emptyCfgDir = path.join(packDir, "empty-config");
  const extractDir = path.join(packDir, "extracted");

  t.after(() => {
    fs.rmSync(packDir, { recursive: true, force: true });
  });

  fs.mkdirSync(emptyCfgDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });

  // 1. Pack tarball safely across Windows (Node 20+ npm.cmd via ComSpec) and POSIX
  const packResult = spawnSync(
    process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "npm",
    process.platform === "win32" ? ["/d", "/s", "/c", "npm pack --silent"] : ["pack", "--silent"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, npm_config_pack_destination: packDir },
      encoding: "utf8",
    }
  );
  assert.equal(
    packResult.status,
    0,
    `npm pack failed (status=${packResult.status}): ${packResult.stderr || packResult.stdout}`
  );

  const stdoutLines = (packResult.stdout || "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tgzName =
    stdoutLines.find((line) => line.endsWith(".tgz")) ||
    fs.readdirSync(packDir).find((name) => name.endsWith(".tgz"));
  assert.ok(tgzName, `Expected a .tgz file in ${packDir}`);
  assert.equal(fs.existsSync(path.join(packDir, tgzName)), true);

  // 2. Inspect archive entries with relative tgzName so Windows BSD tar.exe never misparses C:
  const tarListOut = execFileSync("tar", ["-tzf", tgzName], {
    cwd: packDir,
    encoding: "utf8",
  });
  const entries = tarListOut
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\\/g, "/"))
    .filter(Boolean);

  assert.ok(entries.length > 0, "Expected non-empty tarball entry list");
  assert.ok(
    entries.includes("package/bin/fusion-bridge.mjs"),
    "Tarball must contain package/bin/fusion-bridge.mjs"
  );
  assert.ok(
    entries.includes("package/package.json"),
    "Tarball must contain package/package.json"
  );
  assert.ok(
    entries.includes("package/CHANGELOG.md"),
    "Tarball must contain package/CHANGELOG.md"
  );
  assert.ok(
    entries.includes("package/PRIVACY.md"),
    "Tarball must contain package/PRIVACY.md"
  );
  assert.ok(
    entries.includes("package/server.json"),
    "Tarball must contain package/server.json"
  );
  assert.ok(
    entries.includes("package/LICENSE"),
    "Tarball must contain package/LICENSE"
  );
  assert.ok(
    entries.includes("package/README.md"),
    "Tarball must contain package/README.md"
  );

  const packedTestEntries = entries.filter((entry) => /(?:^|\/)test\//i.test(entry));
  const packedHandoffEntries = entries.filter((entry) => /(?:^|\/)handoff\//i.test(entry));
  const packedWebsiteEntries = entries.filter((entry) => /(?:^|\/)website\//i.test(entry));
  assert.deepEqual(
    packedTestEntries,
    [],
    `Expected 0 test/ files in tarball, found: ${packedTestEntries.join(", ")}`
  );
  assert.deepEqual(
    packedHandoffEntries,
    [],
    `Expected 0 handoff/ files in tarball, found: ${packedHandoffEntries.join(", ")}`
  );
  assert.deepEqual(
    packedWebsiteEntries,
    [],
    `Expected 0 website/ files in tarball, found: ${packedWebsiteEntries.join(", ")}`
  );

  assert.ok(entries.includes("package/docs/configuration.md"), "Tarball must contain the user docs");
  assert.deepEqual(
    entries.filter((entry) => entry.startsWith("package/docs/agents/")),
    [],
    "Tarball must not contain the maintainer notes in docs/agents/"
  );

  // 3. Extract tarball into extracted/ and locate unpacked CLI entrypoint
  execFileSync("tar", ["-xzf", tgzName, "-C", "extracted"], {
    cwd: packDir,
    encoding: "utf8",
  });

  const unpackedBin = path.join(extractDir, "package", "bin", "fusion-bridge.mjs");
  assert.equal(fs.existsSync(unpackedBin), true, "Unpacked CLI entrypoint must exist");

  const isolatedEnv = createIsolatedEnv(emptyCfgDir);

  // 4.1 Verify --version outputs current package.json version
  const versionRes = spawnSync(process.execPath, [unpackedBin, "--version"], {
    cwd: extractDir,
    env: isolatedEnv,
    encoding: "utf8",
  });
  assert.equal(versionRes.status, 0, versionRes.stderr);
  assert.ok(versionRes.stdout.includes(PKG_VERSION));

  // 4.2 Verify status --offline --json shows safe $0.00 local-only defaults and 4 tools
  const statusRes = spawnSync(process.execPath, [unpackedBin, "status", "--offline", "--json"], {
    cwd: extractDir,
    env: isolatedEnv,
    encoding: "utf8",
  });
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  assert.equal(statusJson.active_preset, "local-only");
  assert.equal(statusJson.max_cost_usd, 0);
  assert.equal(statusJson.cloud_spend_opt_in, false);
  assert.ok(Array.isArray(statusJson.registered_tools));
  assert.equal(statusJson.registered_tools.length, 4);

  // 4.3 Verify doctor --offline exits 0 with ok=true
  const doctorRes = spawnSync(process.execPath, [unpackedBin, "doctor", "--offline"], {
    cwd: extractDir,
    env: isolatedEnv,
    encoding: "utf8",
  });
  assert.equal(doctorRes.status, 0, doctorRes.stderr);
  assert.match(doctorRes.stdout, /ok=true/);

  // 4.4 Verify stdio JSON-RPC initialize + tools/list returns 4 tools with $0.00 safe defaults
  const mcpRes = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [unpackedBin], {
      cwd: extractDir,
      env: isolatedEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`
    );
    child.stdin.end();
  });

  assert.equal(mcpRes.code, 0, mcpRes.stderr);
  const rpcMessages = mcpRes.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(rpcMessages.length, 2, `Expected 2 JSON-RPC responses, got: ${mcpRes.stdout}`);
  assert.equal(rpcMessages[0].id, 1);
  assert.equal(rpcMessages[0].result.serverInfo.name, "fusion-bridge");
  assert.equal(rpcMessages[0].result.serverInfo.version, PKG_VERSION);

  assert.equal(rpcMessages[1].id, 2);
  const listedTools = rpcMessages[1].result.tools;
  assert.ok(Array.isArray(listedTools));
  assert.equal(listedTools.length, 4);
  assert.deepEqual(
    listedTools.map((tool) => tool.name),
    ["fusion_status", "fusion_delegate", "fusion_critique", "fusion_fanout"]
  );
  // Cold defaults must not have written config.json prior to explicit init
  const expectedConfigPath = path.join(emptyCfgDir, "config.json");
  assert.equal(fs.existsSync(expectedConfigPath), false);

  // 4.5 Verify init --non-interactive --preset budget-hybrid --offline exits 0 and writes config.json
  const initRes = spawnSync(
    process.execPath,
    [unpackedBin, "init", "--non-interactive", "--preset", "budget-hybrid", "--offline"],
    {
      cwd: extractDir,
      env: isolatedEnv,
      encoding: "utf8",
    }
  );
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.equal(fs.existsSync(expectedConfigPath), true, "init must write config.json");

  const writtenConfig = JSON.parse(fs.readFileSync(expectedConfigPath, "utf8"));
  assert.equal(writtenConfig.active_preset, "budget-hybrid");
});
