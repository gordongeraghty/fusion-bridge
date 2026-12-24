import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { createLocalManager } from "../src/providers/local_manager.mjs";

const MANAGER_URL = new URL("../src/providers/local_manager.mjs", import.meta.url).href;

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-start-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function backendFor(dir, port = 8080) {
  const preset = path.join(dir, "models.ini");
  fs.writeFileSync(preset, "");
  return {
    id: "llama-server",
    backend: "llama-server",
    base_url: `http://127.0.0.1:${port}/v1`,
    auto_manage: true,
    llama_models_preset: preset,
  };
}

/** Manager whose fake server answers /models as soon as it has been spawned. */
function makeManager(dir, overrides = {}) {
  const state = { spawns: 0, up: false, lockSeenAtSpawn: false };
  const lockPath = path.join(dir, "llama-server-8080.lock");
  const manager = createLocalManager({
    registerProcessHooks: false,
    platform: "linux",
    pollIntervalMs: 5,
    env: { FUSION_CONFIG_DIR: dir },
    spawn: () => {
      state.spawns += 1;
      state.up = true;
      state.lockSeenAtSpawn = fs.existsSync(lockPath);
      const proc = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      return proc;
    },
    safeFetch: async () => ({ ok: state.up }),
    ...overrides,
  });
  return { manager, state, lockPath };
}

function writeLock(lockPath, owner) {
  fs.writeFileSync(lockPath, JSON.stringify({ token: "other", ...owner }));
}

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

describe("llama-server start lock", () => {
  // Above every real process id, so it can never be reused while the test runs.
  const exitedPid = 2_147_483_644;

  async function startFourSessions(t, { crashedOwner }) {
    const dir = makeTempDir(t);
    const port = await freePort();
    const lockPath = path.join(dir, `llama-server-${port}.lock`);
    if (crashedOwner) writeLock(lockPath, { pid: exitedPid, expiresAt: Date.now() + 60_000 });
    const startsLog = path.join(dir, "starts.log");
    const serverScript = path.join(dir, "server.mjs");
    const sessionScript = path.join(dir, "session.mjs");
    fs.writeFileSync(
      serverScript,
      `import fs from "node:fs";
import http from "node:http";
fs.appendFileSync(${JSON.stringify(startsLog)}, "start\\n");
const server = http.createServer((req, res) => res.end('{"data":[]}'));
server.on("error", () => {});
setTimeout(() => server.listen(${port}, "127.0.0.1"), 700);
setTimeout(() => process.exit(0), 30000);
`
    );
    // platform "linux" keeps the test away from tasklist and taskkill on Windows.
    fs.writeFileSync(
      sessionScript,
      `import { spawn } from "node:child_process";
import { createLocalManager } from ${JSON.stringify(MANAGER_URL)};
const manager = createLocalManager({
  platform: "linux",
  pollIntervalMs: 25,
  env: { FUSION_CONFIG_DIR: ${JSON.stringify(dir)} },
  spawn: (exe, args, opts) => spawn(process.execPath, [${JSON.stringify(serverScript)}], { ...opts, env: process.env }),
});
process.stdin.once("data", async () => {
  try {
    console.log(JSON.stringify(await manager.ensureRunning(${JSON.stringify(backendFor(dir, port))}, { startupTimeoutMs: 15000 })));
  } catch (err) {
    console.log(JSON.stringify({ error: err.message }));
  }
});
process.stdin.once("end", () => { manager.stopAllSync(); process.exit(0); });
console.log("ready");
`
    );

    const sessions = Array.from({ length: 4 }, () => {
      const child = spawn(process.execPath, [sessionScript], { stdio: ["pipe", "pipe", "inherit"] });
      return { child, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
    });
    try {
      for (const s of sessions) assert.equal((await s.lines.next()).value, "ready");
      for (const s of sessions) s.child.stdin.write("go\n");
      const results = await Promise.all(
        sessions.map(async (s) => JSON.parse((await s.lines.next()).value))
      );
      assert.deepEqual(fs.readFileSync(startsLog, "utf8"), "start\n");
      assert.equal(results.filter((r) => r.startedByUs === true).length, 1);
      assert.equal(results.filter((r) => r.startedByUs === false).length, 3);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      await Promise.all(
        sessions.map(async ({ child }) => {
          const exited = once(child, "exit");
          child.stdin.end();
          await exited;
        })
      );
    }
  }

  it("starts one server when several processes ask for it at the same time", (t) =>
    startFourSessions(t, { crashedOwner: false }));

  it("starts one server when several processes find the lock of a crashed session", (t) =>
    startFourSessions(t, { crashedOwner: true }));

  it("holds the lock while the server starts and releases it afterwards", async (t) => {
    const dir = makeTempDir(t);
    const { manager, state, lockPath } = makeManager(dir);
    assert.deepEqual(await manager.ensureRunning(backendFor(dir)), { startedByUs: true });
    assert.equal(state.lockSeenAtSpawn, true);
    assert.deepEqual(fs.readdirSync(dir), ["models.ini"]);
  });

  it("releases the lock when the server fails to start", async (t) => {
    const dir = makeTempDir(t);
    const { manager, lockPath } = makeManager(dir, {
      spawn: () => {
        assert.equal(fs.existsSync(lockPath), true);
        throw new Error("no such file");
      },
    });
    await assert.rejects(manager.ensureRunning(backendFor(dir)), /no such file/);
    assert.deepEqual(fs.readdirSync(dir), ["models.ini"]);
  });

  it("reuses the server another session started while it waited", async (t) => {
    const dir = makeTempDir(t);
    const { manager, state, lockPath } = makeManager(dir);
    writeLock(lockPath, { pid: process.pid, expiresAt: Date.now() + 60_000 });
    setTimeout(() => {
      state.up = true;
      fs.unlinkSync(lockPath);
    }, 50);
    assert.deepEqual(await manager.ensureRunning(backendFor(dir)), { startedByUs: false });
    assert.equal(state.spawns, 0);
    assert.equal(fs.existsSync(lockPath), false);
  });

  it("gives up after the startup timeout without starting a server or taking a live lock", async (t) => {
    const dir = makeTempDir(t);
    const { manager, state, lockPath } = makeManager(dir);
    writeLock(lockPath, { pid: process.pid, expiresAt: Date.now() + 60_000 });
    await assert.rejects(
      manager.ensureRunning(backendFor(dir), { startupTimeoutMs: 60 }),
      (err) => /another session/.test(err.message) && err.message.includes(lockPath)
    );
    assert.equal(state.spawns, 0);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "other");
  });

  it("stops waiting when the caller cancels", async (t) => {
    const dir = makeTempDir(t);
    const { manager, state, lockPath } = makeManager(dir);
    writeLock(lockPath, { pid: process.pid, expiresAt: Date.now() + 60_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(manager.ensureRunning(backendFor(dir), { signal: controller.signal }), {
      name: "AbortError",
    });
    assert.equal(state.spawns, 0);
    assert.equal(fs.existsSync(lockPath), true);
  });

  const staleLocks = {
    "whose owner has exited": (p) => writeLock(p, { pid: exitedPid, expiresAt: Date.now() + 60_000 }),
    "that has expired": (p) => writeLock(p, { pid: process.pid, expiresAt: Date.now() - 1 }),
    "that is old and unreadable": (p) => {
      fs.writeFileSync(p, "");
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(p, old, old);
    },
  };
  for (const [name, leaveLock] of Object.entries(staleLocks)) {
    it(`recovers a lock ${name}`, async (t) => {
      const dir = makeTempDir(t);
      const { manager, state, lockPath } = makeManager(dir);
      leaveLock(lockPath);
      const result = await manager.ensureRunning(backendFor(dir), { startupTimeoutMs: 5000 });
      assert.deepEqual(result, { startedByUs: true });
      assert.equal(state.spawns, 1);
      assert.deepEqual(fs.readdirSync(dir), ["models.ini"]);
    });
  }

  it("recovers a stale lock even if an earlier recovery was cut short", async (t) => {
    const dir = makeTempDir(t);
    const { manager, state, lockPath } = makeManager(dir);
    writeLock(lockPath, { pid: exitedPid, expiresAt: Date.now() + 60_000 });
    fs.writeFileSync(`${lockPath}.recover`, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${lockPath}.recover`, old, old);
    await manager.ensureRunning(backendFor(dir), { startupTimeoutMs: 5000 });
    assert.equal(state.spawns, 1);
    assert.deepEqual(fs.readdirSync(dir), ["models.ini"]);
  });

  it("still starts the server when the lock folder cannot be used", async (t) => {
    const dir = makeTempDir(t);
    const notAFolder = path.join(dir, "file");
    fs.writeFileSync(notAFolder, "");
    const { manager, state } = makeManager(dir, { env: { FUSION_CONFIG_DIR: notAFolder } });
    assert.deepEqual(await manager.ensureRunning(backendFor(dir)), { startedByUs: true });
    assert.equal(state.spawns, 1);
  });
});
