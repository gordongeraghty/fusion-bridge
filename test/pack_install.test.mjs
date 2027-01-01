import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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

// Runs a command line in a shell, as an app or a person would, and returns what it printed.
function runShell(line, { cwd, env, input = "" }) {
  return new Promise((resolve, reject) => {
    const child = spawn(line, { cwd, env, shell: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// The server settings inside a printed or written setup.
function readServer(text) {
  if (text.startsWith("{")) {
    const config = JSON.parse(text);
    if (config.mcpServers) return config.mcpServers["fusion-bridge"];
    const { command, environment } = config.mcp.servers["fusion-bridge"];
    return { command: command[0], args: command.slice(1), env: environment };
  }
  const field = (name) => new RegExp(`^${name} = (.*)$`, "m").exec(text)?.[1];
  const env = [...(field("env") ?? "").matchAll(/(\w+) = ("[^"]*")/g)].map(([, name, value]) => [name, JSON.parse(value)]);
  return { command: JSON.parse(field("command")), args: JSON.parse(field("args")), env: Object.fromEntries(env) };
}

test("a new user can go from npx to a listed tool in every app, from the packed package", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fusion bridge first use "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const [work, home, config] = ["work", "home", "config"].map((name) => path.join(root, name));
  for (const dir of [work, home, config]) fs.mkdirSync(dir);

  const packed = await runShell("npm pack --silent", {
    cwd: REPO_ROOT,
    env: { ...process.env, npm_config_pack_destination: root },
  });
  assert.equal(packed.code, 0, packed.stderr);
  const tarball = fs.readFileSync(path.join(root, fs.readdirSync(root).find((name) => name.endsWith(".tgz"))));

  // A tiny npm registry on this computer, so that "fusion-bridge@latest" is this checkout.
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const requests = [];
  const registry = http.createServer((request, response) => {
    requests.push(request.url);
    if (request.url.endsWith(".tgz")) return response.end(tarball);
    if (request.url !== "/fusion-bridge") return response.writeHead(404).end("{}");
    const { port } = registry.address();
    const dist = { tarball: `http://127.0.0.1:${port}/fusion-bridge.tgz` };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      name: "fusion-bridge",
      "dist-tags": { latest: PKG_VERSION },
      versions: { [PKG_VERSION]: { ...manifest, dist } },
    }));
  });
  await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
  t.after(() => registry.close());

  const env = {
    ...createIsolatedEnv(config),
    HOME: home,
    USERPROFILE: home,
    npm_config_registry: `http://127.0.0.1:${registry.address().port}/`,
    npm_config_cache: path.join(root, "npm-cache"),
    npm_config_userconfig: path.join(root, "npmrc"),
    npm_config_update_notifier: "false",
  };
  const messages = ["initialize", "tools/list"]
    .map((method, index) => JSON.stringify({ jsonrpc: "2.0", id: index + 1, method, params: {} }))
    .join("\n");

  for (const app of ["cursor", "claude-code", "codex", "antigravity", "gemini-cli", "opencode"]) {
    const init = await runShell(`npx -y fusion-bridge@latest init --host ${app} --offline --json`, { cwd: work, env });
    assert.equal(init.code, 0, `${app}: ${init.stderr}`);
    const setup = JSON.parse(init.stdout);
    const server = readServer(setup.paste?.text ?? fs.readFileSync(setup.target_path, "utf8"));
    if (setup.command) {
      assert.equal(setup.command.replaceAll('"--" ', "").endsWith([server.command, ...server.args].join(" ")), true, app);
    }

    const started = await runShell([server.command, ...server.args].join(" "), {
      cwd: work,
      env: { ...env, ...server.env },
      input: `${messages}\n`,
    });
    assert.equal(started.code, 0, `${app}: ${started.stderr}`);
    const [hello, list] = started.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(hello.result.serverInfo.version, PKG_VERSION, app);
    const names = list.result.tools.map((tool) => tool.name);
    assert.deepEqual(names, ["fusion_status", "fusion_delegate", "fusion_critique", "fusion_fanout"], app);
  }
  assert.ok(requests.some((url) => url.endsWith(".tgz")), "npx must have used the local registry");
  assert.deepEqual(fs.readdirSync(work), [], "nothing is left in the user's folder");
  assert.deepEqual(fs.readdirSync(path.join(home, ".cursor")), ["mcp.json"]);
});
