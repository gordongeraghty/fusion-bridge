import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpServer } from "../src/mcp/server.mjs";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import { verifyFrozenSpecHash } from "../src/safety/vericoding_sanitizer.mjs";

const isWin = process.platform === "win32";

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fb-git-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, name, value) {
  const old = process.env[name];
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// A harmless program called git, placed inside a project.
function plantGit(dir) {
  if (isWin) {
    const file = path.join(dir, "git.exe");
    fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), file);
    return file;
  }
  const file = path.join(dir, "git");
  fs.writeFileSync(file, '#!/bin/sh\ntouch "$(dirname "$0")/planted-git-ran"\nexit 1\n', { mode: 0o755 });
  return file;
}

function initProject(t) {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "spec.txt"), "post: a == b\n");
  for (const args of [
    ["init"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test User"],
    ["config", "core.autocrlf", "false"],
    ["add", "spec.txt"],
    ["commit", "-m", "chore: lock spec"],
  ]) {
    assert.equal(spawnSync("git", args, { cwd: dir }).status, 0, args.join(" "));
  }
  return dir;
}

test("a git program inside the project folder is never run", (t) => {
  const project = initProject(t);
  plantGit(project);
  setEnv(t, "NoDefaultCurrentDirectoryInExePath", undefined);
  setEnv(t, "PATH", [".", "", project, process.env.PATH].join(path.delimiter));

  assert.equal(verifyFrozenSpecHash(project, "spec.txt").ok, true);
  const server = createMcpServer({ config: validateConfig({}).config, repoRoot: project, send: () => {} });
  assert.match(server.context.gitHead, /^[0-9a-f]{40}$/);
  assert.equal(fs.existsSync(path.join(project, "planted-git-ran")), false);
});

test("findGit skips empty, relative, project and current folder entries", async (t) => {
  const { findGit } = await import("../src/safety/find_program.mjs");
  const root = tempDir(t);
  const project = path.join(root, "project");
  const inside = path.join(project, "bin");
  const here = path.join(root, "here");
  const safe = path.join(root, "safe");
  for (const dir of [inside, here, safe]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [project, inside, here, safe]) plantGit(dir);
  const PATH = ["", ".", "bin", project, `${inside}${path.sep}`, path.join(root, "link"), here, safe].join(path.delimiter);

  // A link from outside into the project counts as inside it.
  fs.symlinkSync(inside, path.join(root, "link"), "junction");
  const found = findGit({ env: { PATH }, projectDir: project, cwd: here });
  assert.equal(found.gitPath, path.join(safe, isWin ? "git.exe" : "git"));
  assert.equal(found.env.PATH, safe);
  assert.equal(found.env.NoDefaultCurrentDirectoryInExePath, "1");
  assert.deepEqual(Object.keys(found.env).filter((k) => /^path$/i.test(k)), ["PATH"]);
  // Looked up once for each PATH and project folder.
  fs.rmSync(found.gitPath);
  assert.equal(findGit({ env: { PATH }, projectDir: project, cwd: here }).gitPath, found.gitPath);
});

test("when no safe git is on PATH, git counts as missing", (t) => {
  const project = initProject(t);
  // Even a working git does not count when PATH reaches it through the project folder.
  const gitDir = process.env.PATH.split(path.delimiter).find(
    (dir) => path.isAbsolute(dir) && fs.existsSync(path.join(dir, isWin ? "git.exe" : "git"))
  );
  fs.symlinkSync(gitDir, path.join(project, "tools"), "junction");
  setEnv(t, "PATH", [".", path.join(project, "tools")].join(path.delimiter));

  const check = verifyFrozenSpecHash(project, "spec.txt");
  assert.equal(check.error_code, "SPEC_NOT_COMMITTED_AT_HEAD");
  const server = createMcpServer({ config: validateConfig({}).config, repoRoot: project, send: () => {} });
  assert.equal(server.context.gitHead, "UNRESOLVED");
});

test("on Windows, the command line never runs a program from the current folder", (t) => {
  if (process.platform !== "win32") return t.skip("only Windows looks in the current folder first");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion bridge planted "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A harmless program under the name of one that the server starts.
  fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(dir, "nvidia-smi.exe"));
  // PATH is empty, so the only copy that could run is the planted one.
  const env = { SystemRoot: process.env.SystemRoot, PATH: "" };
  const run = (first) =>
    spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `${first} const { spawnSync } = await import("node:child_process"); console.log(spawnSync("nvidia-smi").error?.code ?? "it ran");`],
      { cwd: dir, env, encoding: "utf8" }
    ).stdout.trim();
  assert.equal(run(""), "it ran", "the stand-in must work, or this test proves nothing");
  // Node 18 and 20 do not know the variable that the command line sets, so there it can stop nothing.
  // The next test covers every version.
  const obeyed = run('process.env.NoDefaultCurrentDirectoryInExePath = "1";') === "ENOENT";
  if (Number(process.versions.node.split(".")[0]) >= 22) assert.ok(obeyed, "Node 22 and newer obey the variable");
  const withCli = run(`await import(${JSON.stringify(new URL("../bin/fusion-bridge.mjs", import.meta.url).href)});`);
  assert.equal(withCli, obeyed ? "ENOENT" : "it ran");
});

test("no command starts a program by its name or from the project", (t) => {
  const root = tempDir(t);
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const log = path.join(root, "started.txt");
  const note = path.join(root, "note.cjs");
  // Loaded into the real command line first. It writes down what each start call is given.
  fs.writeFileSync(note, `
    const childProcess = require("node:child_process");
    const { appendFileSync } = require("node:fs");
    const { promisify } = require("node:util");
    // With a shell, the text could name any program.
    const usesShell = (rest) => rest.some((part) => part && !Array.isArray(part) && part.shell);
    const seen = (name, file, rest) => appendFileSync(${JSON.stringify(log)}, (/^exec(Sync)?$/.test(name) || usesShell(rest) ? "a shell: " : "") + file + "\\n");
    for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
      const real = childProcess[name];
      const wrapped = (file, ...rest) => (seen(name, file, rest), real(file, ...rest));
      if (real[promisify.custom]) wrapped[promisify.custom] = (file, ...rest) => (seen(name, file, rest), real[promisify.custom](file, ...rest));
      childProcess[name] = wrapped;
    }
    require("node:module").syncBuiltinESMExports();
  `);
  const cli = fileURLToPath(new URL("../bin/fusion-bridge.mjs", import.meta.url));
  // None of the settings of the person who runs the tests: they could name an adapter or a remote model.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^FUSION_/i.test(name)));
  Object.assign(env, {
    FUSION_CONFIG_DIR: path.join(root, "config"),
    FUSION_LEGACY_ENV_PATH: path.join(root, "none.env"),
    FUSION_DISABLE_UPDATE_CHECK: "1",
  });
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fusion_status", arguments: { refresh: true } } });
  for (const args of [["status", "--json", "--refresh"], ["doctor"], ["init", "--dry-run", "--non-interactive"], ["serve"]]) {
    fs.writeFileSync(log, "");
    const child = spawnSync(process.execPath, ["--require", note, cli, ...args], { cwd: project, env, encoding: "utf8", input: `${init}\n`, timeout: 90000 });
    assert.equal(child.error, undefined, args[0]);
    const seen = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
    if (isWin) assert.ok(seen.length > 0, `${args[0]} started nothing, so this proves nothing`);
    for (const file of seen) {
      assert.ok(path.isAbsolute(file), `${args[0]} started by name: ${file}`);
      assert.ok(path.relative(project, file).startsWith("..") || path.isAbsolute(path.relative(project, file)), `${args[0]} started from the project: ${file}`);
    }
  }
});

// Puts a harmless program under a given name. On Windows it is a copy of a real one.
function plant(dir, name, source) {
  fs.mkdirSync(dir, { recursive: true });
  if (isWin) {
    const file = path.join(dir, name.includes(".") ? name : `${name}.exe`);
    fs.copyFileSync(source ?? path.join(process.env.SystemRoot, "System32", "whoami.exe"), file);
    return file;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return file;
}

test("every program the server starts is started by a full path outside the project", (t) => {
  const root = tempDir(t);
  const project = path.join(root, "project");
  const bin = path.join(project, "node_modules", ".bin");
  const safe = path.join(root, "safe");
  const names = ["nvidia-smi", "rocm-smi", "powershell", "taskkill", "tasklist", "llama-server", "ollama", "git", "acmetool"];
  for (const name of names) {
    plant(project, name);
    plant(bin, name);
  }
  plant(path.join(project, "Programs", "Ollama"), "ollama");
  const tool = isWin ? plant(safe, "acmetool", process.execPath) : plant(safe, "acmetool");
  const preset = path.join(root, "models.ini");
  fs.writeFileSync(preset, "[a]\n");

  const source = (name) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  // Records what each start call is given, then makes it as asked. No environment variable protects the child.
  const script = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { promisify } from "node:util";
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const seen = [];
    for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
      const real = childProcess[name];
      const wrapped = (file, ...rest) => (seen.push(file), real(file, ...rest));
      if (real[promisify.custom]) wrapped[promisify.custom] = (file, ...rest) => (seen.push(file), real[promisify.custom](file, ...rest));
      childProcess[name] = wrapped;
    }
    syncBuiltinESMExports();
    const { probeHardware } = await import(${source("discovery/hardware.mjs")});
    const { createLocalManager } = await import(${source("providers/local_manager.mjs")});
    const { executeAdapter } = await import(${source("providers/adapter_client.mjs")});
    const { validateConfig } = await import(${source("contracts/config_schema.mjs")});
    await probeHardware({ refresh: true });
    const manager = createLocalManager({ registerProcessHooks: false });
    for (const [backend, port] of [["llama-server", 1], ["ollama", 2]]) {
      await manager.ensureRunning(
        { id: backend, backend, base_url: "http://127.0.0.1:" + port + "/v1", auto_manage: true, llama_models_preset: ${JSON.stringify(preset)} },
        { startupTimeoutMs: 1500 }
      ).catch(() => {});
    }
    const config = validateConfig({ privacy_mode: "hybrid", allow_adapters: true }).config;
    const run = (command, args, timeoutMs) => executeAdapter({
      adapter: { id: "a", type: "cli", command, args, enabled: true, capabilities: { modalities: ["text"], locality: "adapter", cost_tier: "free", tier: "compute" } },
      operation: "probe", config, timeoutMs,
    }).then((res) => res.result, (err) => ({ error: err.message }));
    const tool = await run("acmetool", ["-e", "console.log(JSON.stringify({ok:true,status:'completed',result:{ran:process.execPath}}))"], 20000);
    await run(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], 500);
    console.log(JSON.stringify({ seen, tool }));
    process.exit(0);
  `;
  const env = {
    SystemRoot: process.env.SystemRoot,
    LOCALAPPDATA: "",
    PATH: [bin, project, ".", "", safe].join(path.delimiter),
  };
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: project, env, encoding: "utf8", timeout: 90000 });
  assert.equal(child.status, 0, child.stderr);
  const { seen, tool: result } = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.ok(seen.length > 0);
  for (const file of seen) {
    assert.ok(path.isAbsolute(file), `started by name: ${file}`);
    assert.ok(path.relative(project, file).startsWith(".."), `started from the project: ${file}`);
  }
  if (isWin) {
    assert.equal(result.ran?.toLowerCase(), tool.toLowerCase(), JSON.stringify(result));
    const system32 = path.join(process.env.SystemRoot, "System32").toLowerCase();
    for (const name of ["taskkill.exe", "powershell.exe"]) {
      const found = seen.filter((file) => path.basename(file).toLowerCase() === name);
      assert.ok(found.length > 0, name);
      for (const file of found) assert.ok(file.toLowerCase().startsWith(system32), file);
    }
  }
});

test("findProgram skips the node_modules/.bin that npx puts first, but not npx's own cache", async (t) => {
  const { findProgram } = await import("../src/safety/find_program.mjs");
  const root = tempDir(t);
  const cwd = path.join(root, "work", "project");
  const own = path.join(cwd, "node_modules", ".bin");
  const parent = path.join(root, "work", "node_modules", ".bin");
  const cache = path.join(root, "cache", "_npx", "abc", "node_modules", ".bin");
  fs.mkdirSync(cwd, { recursive: true });
  for (const dir of [own, parent, cache]) plant(dir, "nvidia-smi");

  const PATH = [own, parent, cache].join(path.delimiter);
  const found = findProgram("nvidia-smi", { env: { PATH }, cwd });
  assert.equal(path.dirname(found.file), cache);
  assert.equal(found.env.PATH, cache);
  assert.equal(findProgram("nvidia-smi", { env: { PATH: [own, parent].join(path.delimiter) }, cwd }).file, null);
});

test("findProgram keeps paths as given and picks Windows file kinds as before", async (t) => {
  const { findProgram } = await import("../src/safety/find_program.mjs");
  const root = tempDir(t);
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const env = { PATH: path.join(root, "one") + path.delimiter + path.join(root, "two"), SystemRoot: process.env.SystemRoot };
  const find = (name) => findProgram(name, { env, cwd }).file;

  for (const asIs of [path.join(root, "one", "tool"), "./tool", "bin/tool"]) assert.equal(find(asIs), asIs);
  if (!isWin) return;
  plant(path.join(root, "one"), "script.cmd");
  plant(path.join(root, "one"), "script.bat");
  const exe = plant(path.join(root, "two"), "script.exe");
  assert.equal(find("script"), exe, "a .cmd or .bat file needs a shell, so it is not picked for a name");
  assert.equal(find("script.cmd"), path.join(root, "one", "script.cmd"));
  const com = plant(path.join(root, "one"), "other.com");
  plant(path.join(root, "one"), "other.exe");
  assert.equal(find("other"), com);
  plant(path.join(root, "one"), "my.tool.exe");
  assert.equal(find("my.tool"), path.join(root, "one", "my.tool.exe"));
  for (const name of ["taskkill", "tasklist.exe", "PowerShell.exe"]) {
    plant(path.join(root, "one"), name.replace(/\.exe$/i, ""));
    assert.ok(find(name).toLowerCase().startsWith(path.join(process.env.SystemRoot, "System32").toLowerCase()), name);
  }
});

test("programs under the home folder are found when the server starts there", async (t) => {
  const { findProgram } = await import("../src/safety/find_program.mjs");
  const home = tempDir(t);
  setEnv(t, isWin ? "USERPROFILE" : "HOME", home);
  const tools = path.join(home, "tools");
  const tool = plant(tools, "acmetool");
  const bin = path.join(home, "node_modules", ".bin");
  plant(bin, "acmetool");
  const PATH = [bin, tools].join(path.delimiter);
  for (const cwd of [home, path.dirname(home), path.parse(home).root]) {
    // npx puts that bin folder first only when the server starts in the home folder.
    const entries = cwd === home ? PATH : tools;
    assert.equal(findProgram("acmetool", { env: { PATH: entries }, cwd }).file, tool, cwd);
  }
  // A project inside the home folder is still a project.
  assert.equal(findProgram("acmetool", { env: { PATH }, cwd: tools }).file, null);
});

test("Windows programs are found when the server starts in the Windows folder", async (t) => {
  if (!isWin) return t.skip("only Windows has it");
  const { findProgram } = await import("../src/safety/find_program.mjs");
  const system32 = path.join(process.env.SystemRoot, "System32");
  const { file } = findProgram("whoami", { env: { PATH: system32 }, cwd: system32 });
  assert.equal(file.toLowerCase(), path.join(system32, "whoami.exe").toLowerCase());
});
