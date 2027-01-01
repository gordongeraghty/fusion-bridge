import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { writeFileAtomicWithBackup } from "../src/cli/atomic_write.mjs";

const BIN = fileURLToPath(new URL("../bin/fusion-bridge.mjs", import.meta.url));
const ORIGINAL = '{"mine":1}';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-backup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// An fs in which another run makes the .bak after this one has found none, just before it writes.
function withOtherRun(file, extra = {}) {
  let done = false;
  return {
    ...fs,
    writeFileSync(...args) {
      if (!done) {
        done = true;
        fs.writeFileSync(`${file}.bak`, ORIGINAL, { flag: "wx" });
        fs.writeFileSync(file, "written by the other run");
      }
      return fs.writeFileSync(...args);
    },
    ...extra,
  };
}

test("a .bak made by another run in the meantime is not written over", (t) => {
  const file = path.join(tempDir(t), "settings.json");
  fs.writeFileSync(file, ORIGINAL);
  const res = writeFileAtomicWithBackup(file, "this run", { keepFirstBackup: true, fsImpl: withOtherRun(file) });
  assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), ORIGINAL);
  assert.equal(res.backupPath, `${file}.bak2`);
  assert.equal(fs.readFileSync(`${file}.bak2`, "utf8"), "written by the other run");
  assert.equal(fs.readFileSync(file, "utf8"), "this run");
});

test("a failed write never deletes a .bak that this run did not create", (t) => {
  const file = path.join(tempDir(t), "settings.json");
  fs.writeFileSync(file, ORIGINAL);
  const failTarget = (from, to) => {
    if (to === file) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    fs.renameSync(from, to);
  };
  assert.throws(
    () => writeFileAtomicWithBackup(file, "new", { keepFirstBackup: true, fsImpl: withOtherRun(file, { renameSync: failTarget }) }),
    /disk full/
  );
  assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), ORIGINAL);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
});

function setup(home, host, extra) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "init", "--host", host, ...extra], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => resolve({ code, err }));
  });
}

for (const [host, place] of [["cursor", ".cursor/mcp.json"], ["opencode", ".config/opencode/opencode.jsonc"]]) {
  test(`${host}: two setups at once always leave the original in .bak`, async (t) => {
    const root = tempDir(t);
    const lost = [];
    const failed = [];
    for (let i = 0; i < 20; i += 1) {
      const home = path.join(root, `run${i}`);
      const file = path.join(home, place);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, ORIGINAL);
      // Different options, so that both runs have something to write.
      const results = await Promise.all([setup(home, host, []), setup(home, host, ["--offline"])]);
      failed.push(...results.filter((r) => r.code !== 0).map((r) => `${i}: ${r.err.trim()}`));
      if (fs.readFileSync(`${file}.bak`, "utf8") !== ORIGINAL) lost.push(i);
    }
    assert.deepEqual(lost, []);
    assert.deepEqual(failed, []);
  });
}
