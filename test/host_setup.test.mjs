import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../bin/fusion-bridge.mjs";
import { SUPPORTED_HOSTS } from "../src/cli/hosts.mjs";
import { commandLine } from "../src/cli/hosts/entry.mjs";
import { addServerToJson } from "../src/cli/hosts/json_config.mjs";

const ENTRY = { type: "stdio", command: "npx", args: ["-y", "fusion-bridge@latest"] };
const PRINTED = ["claude-code", "codex", "antigravity", "gemini-cli"];

function tempHome(t, name = "fusion home with spaces ") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Runs the real command line with a temporary home folder, never the user's own.
async function setup(home, ...args) {
  let out = "";
  let err = "";
  const code = await runCli(["init", "--host", ...args], {
    env: { HOME: home, USERPROFILE: home },
    stdout: { write: (text) => (out += text) },
    stderr: { write: (text) => (err += text) },
  });
  return { code, out, err };
}

function cursorFile(home, text) {
  const file = path.join(home, ".cursor", "mcp.json");
  if (text !== undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return file;
}

test("every app named in the package keywords can be set up", () => {
  const { keywords } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const app of ["antigravity", "claude-code", "cursor", "codex"]) {
    assert.ok(keywords.includes(app) && SUPPORTED_HOSTS.includes(app), app);
  }
});

test("cursor: writes a new file, then leaves it byte for byte the same", async (t) => {
  const home = tempHome(t);
  const first = await setup(home, "cursor");
  assert.equal(first.code, 0, first.err);
  const file = cursorFile(home);
  const bytes = fs.readFileSync(file);
  assert.deepEqual(JSON.parse(bytes), { mcpServers: { "fusion-bridge": ENTRY } });

  const second = await setup(home, "cursor");
  assert.equal(second.code, 0);
  assert.match(second.out, /already set up/);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["mcp.json"], "no backup of an unchanged file");
});

test("cursor: an empty file, --dry-run, --project and --offline", async (t) => {
  const home = tempHome(t);
  const file = cursorFile(home, "");
  const dry = await setup(home, "cursor", "--dry-run", "--offline");
  assert.equal(dry.code, 0);
  assert.match(dry.out, /Nothing was written/);
  assert.match(dry.out, /"FUSION_OFFLINE": "1"/);
  assert.equal(fs.readFileSync(file, "utf8"), "");

  await setup(home, "cursor");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["fusion-bridge"], ENTRY);

  const project = tempHome(t, "fusion project ");
  const here = process.cwd();
  process.chdir(project);
  try {
    assert.equal((await setup(home, "cursor", "--project")).code, 0);
  } finally {
    process.chdir(here);
  }
  assert.ok(fs.existsSync(path.join(project, ".cursor", "mcp.json")));
});

test("cursor: keeps other servers, comments, order, spacing and line ends", async (t) => {
  for (const eol of ["\n", "\r\n"]) {
    const home = tempHome(t);
    const before = [
      "{",
      "    // my servers",
      '    "theme" : "dark",',
      '    "mcpServers": {',
      '        "other": { "command": "C:\\\\Program Files\\\\x\\\\y.exe", "args": [ "--a" ] } // keep me',
      "    },",
      '    "last": [1,2]',
      "}",
      "",
    ].join(eol);
    const file = cursorFile(home, before);
    assert.equal((await setup(home, "cursor")).code, 0);
    const after = fs.readFileSync(file, "utf8");
    for (const line of before.split(eol).filter((part) => part.trim().length > 2)) {
      const kept = line.includes("keep me") ? line.replace("} //", "}, //") : line;
      assert.ok(after.includes(kept.trimEnd()), `lost: ${line}\n${after}`);
    }
    assert.equal(/(?<!\r)\n/.test(after), eol === "\n", "line ends");
    assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), before);
    assert.match((await setup(home, "cursor")).out, /already set up/);
    assert.equal(fs.readFileSync(file, "utf8"), after);
  }
});

test("cursor: an older entry gets the new command and keeps its own settings", async (t) => {
  const home = tempHome(t);
  const file = cursorFile(home, JSON.stringify({
    mcpServers: {
      "fusion-bridge": { command: "node", args: ["old.mjs"], env: { FUSION_LLAMA_FAST_MODEL: "m" }, disabled: true },
      other: { url: "https://example.com/mcp" },
    },
  }));
  const run = await setup(home, "cursor", "--llama-url", "http://127.0.0.1:9000/v1");
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /Updated the Fusion Bridge entry/);
  const { mcpServers } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(mcpServers["fusion-bridge"], {
    ...ENTRY,
    env: { FUSION_LLAMA_FAST_MODEL: "m", FUSION_LLAMA_BASE_URL: "http://127.0.0.1:9000/v1" },
    disabled: true,
  });
  assert.deepEqual(mcpServers.other, { url: "https://example.com/mcp" });
});

test("cursor and opencode: the first backup, or the user's own, is never replaced", async (t) => {
  for (const [host, place] of [["cursor", ".cursor/mcp.json"], ["opencode", ".config/opencode/opencode.jsonc"]]) {
    const home = tempHome(t);
    const file = path.join(home, place);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"mine":1}');
    await setup(home, host);
    assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), '{"mine":1}');
    const second = fs.readFileSync(file, "utf8");
    const run = await setup(home, host, "--offline");
    assert.equal(run.code, 0, run.err);
    assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), '{"mine":1}', host);
    assert.equal(fs.readFileSync(`${file}.bak2`, "utf8"), second, host);
    if (host === "cursor") assert.match(run.out, /mcp\.json\.bak2\nAn older one stays in .*mcp\.json\.bak\n/);
  }
});

test("cursor: refuses files that it cannot edit safely, and leaves them alone", async (t) => {
  const home = tempHome(t);
  for (const text of [
    "{ not json",
    "[]",
    '"text"',
    '{"mcpServers": []}',
    '{"mcpServers": {"a": {}}, "mcpServers": {"b": {}}}',
    '{"mcpServers": {"a": {"command": "x"}}} trailing',
    `{"a": ${"[".repeat(20000)}${"]".repeat(20000)}}`,
    Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]),
    Buffer.from('\uFEFF{"a":1}', "utf16le"),
  ]) {
    const file = cursorFile(home, text);
    for (const args of [[], ["--json"]]) {
      const run = await setup(home, "cursor", ...args);
      assert.equal(run.code, 1, String(text).slice(0, 60));
      assert.match(run.out + run.err, /Did not change/);
      assert.match(run.out + run.err, /fusion-bridge@latest/, "shows what to add by hand");
      assert.ok(fs.readFileSync(file).equals(Buffer.from(text)));
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ["mcp.json"]);
    }
  }
});

test("cursor: refuses a read-only file", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root can write to every file");
  const home = tempHome(t);
  const file = cursorFile(home, "{}");
  fs.chmodSync(file, 0o444);
  const run = await setup(home, "cursor");
  fs.chmodSync(file, 0o644);
  assert.equal(run.code, 1);
  assert.match(run.err, /read-only/);
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});

test("addServerToJson keeps a byte order mark and reads any layout", () => {
  const withBom = addServerToJson('\uFEFF{"a":1}', ENTRY);
  assert.ok(withBom.ok && withBom.content.startsWith("\uFEFF{"));
  for (const text of [
    "{}",
    "{ /* } */ }",
    '{"mcpServers":{}}',
    '{"mcpServers":{"x":{}},}',
    '{"note":"mcpServers","mcpServers":{"x":{"env":{"fusion-bridge":"{"}}}}',
    '{"mcpServers":{"fusion-bridge":null}}',
  ]) {
    const once = addServerToJson(text, ENTRY);
    assert.ok(once.ok, `${text}: ${once.error}`);
    const twice = addServerToJson(once.content, ENTRY);
    assert.equal(twice.changed, false, text);
    assert.equal(twice.content, once.content);
  }
});

test("the other apps: print a command or a block, and touch no file", async (t) => {
  const home = tempHome(t);
  for (const host of [...PRINTED, "claude", "gemini", "agy"]) {
    for (const extra of [[], ["--project"], ["--dry-run"], ["--offline", "--llama-url", "http://127.0.0.1:9000/v1"]]) {
      const text = await setup(home, host, ...extra);
      assert.equal(text.code, 0, text.err);
      assert.match(text.out, /Nothing was changed/);
      const result = JSON.parse((await setup(home, host, ...extra, "--json")).out);
      assert.equal(result.wrote, false);
      assert.ok(text.out.includes(result.paste.text) && text.out.includes(result.command ?? ""));
      const env = extra.includes("--offline");
      for (const part of [result.paste.text, result.command ?? result.paste.text]) {
        assert.equal(part.includes("FUSION_OFFLINE"), env);
        assert.equal(part.includes("http://127.0.0.1:9000/v1"), env);
      }
    }
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

test("--llama-url never puts a secret or shell code into a file or command", async (t) => {
  const home = tempHome(t);
  for (const url of [
    "http://user:pw@127.0.0.1:8080/v1",
    "http://127.0.0.1:8080/v1?key=abc",
    "http://127.0.0.1:8080/v1;calc",
    'http://127.0.0.1:8080/"x',
    "http://127.0.0.1:8080/$(id)",
    "file:///etc/passwd",
    ["http://127.0.0.1:8080/v1/sk-", "ant-api03-MockAnthropicKey1234567890"].join(""),
    "localhost",
  ]) {
    for (const host of ["cursor", ...PRINTED]) {
      const run = await setup(home, host, "--llama-url", url);
      assert.equal(run.code, 1, url);
      assert.equal(run.out, "");
      assert.ok(!/abc|:pw@|MockAnthropic/.test(run.err));
    }
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

// The place of each flag comes from the app's own documents. Linked at the top of its module.
test("the printed commands put every flag where the app expects it", async (t) => {
  const home = tempHome(t);
  const url = "http://127.0.0.1:9000/v1";
  const server = "npx -y fusion-bridge@latest";
  const wanted = {
    "claude-code": `claude mcp add --env FUSION_LLAMA_BASE_URL=${url} --env FUSION_OFFLINE=1 --transport stdio --scope user fusion-bridge "--" ${server}`,
    codex: `codex mcp add fusion-bridge --env FUSION_LLAMA_BASE_URL=${url} --env FUSION_OFFLINE=1 "--" ${server}`,
    antigravity: `agy mcp add -e FUSION_LLAMA_BASE_URL=${url} -e FUSION_OFFLINE=1 fusion-bridge "--" ${server}`,
    "gemini-cli": `gemini mcp add --scope user -e FUSION_LLAMA_BASE_URL=${url} -e FUSION_OFFLINE=1 fusion-bridge npx "--" -y fusion-bridge@latest`,
  };
  for (const host of PRINTED) {
    const { command } = JSON.parse((await setup(home, host, "--json", "--offline", "--llama-url", url)).out);
    assert.equal(command, wanted[host]);
  }
});

// Each app is replaced by a small script that prints the arguments it was given.
test("the printed commands reach the app unchanged in every shell", async (t) => {
  const home = tempHome(t);
  const show = path.join(home, "show.mjs");
  fs.writeFileSync(show, "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const shells = process.platform === "win32"
    ? [["cmd.exe", "/d", "/s", "/c"], ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]]
    : [["sh", "-c"]];
  for (const name of ["claude", "codex", "agy", "gemini"]) {
    // npm installs a .ps1 and a .cmd file on Windows.
    fs.writeFileSync(path.join(home, `${name}.ps1`), `& "${process.execPath}" "$PSScriptRoot/show.mjs" $args\n`);
    fs.writeFileSync(path.join(home, `${name}.cmd`), `@"${process.execPath}" "%~dp0show.mjs" %*\r\n`);
    fs.writeFileSync(path.join(home, name), `#!/bin/sh\nexec "${process.execPath}" "${show}" "$@"\n`, { mode: 0o755 });
  }
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path");
  const env = { ...process.env, [pathKey]: `${home}${path.delimiter}${process.env[pathKey]}` };
  for (const host of PRINTED) {
    const { command } = JSON.parse(
      (await setup(home, host, "--json", "--offline", "--llama-url", "http://127.0.0.1:9000/v1")).out
    );
    for (const [shell, ...args] of shells) {
      const run = spawnSync(shell, [...args, command], { env, encoding: "utf8", windowsVerbatimArguments: shell === "cmd.exe" });
      const got = JSON.parse(run.stdout.trim().split("\n").at(-1));
      assert.equal(commandLine([command.split(" ")[0], ...got]), command, `${host} in ${shell}: ${run.stderr}`);
      assert.ok(got.includes("--"), "the separator must arrive");
    }
  }
});

test("an unknown app is refused with the list of known ones", async (t) => {
  const run = await setup(tempHome(t), "notepad");
  assert.equal(run.code, 1);
  for (const host of SUPPORTED_HOSTS) assert.ok(run.err.includes(host));
  assert.match(run.err, /Set up by hand/);

  let err = "";
  assert.equal(await runCli(["init", "--host"], { stderr: { write: (text) => (err += text) } }), 1);
  assert.match(err, /--host takes one of: opencode, claude-code/);
});
