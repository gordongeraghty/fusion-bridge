import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { parseCliArgs, runCli } from "../bin/fusion-bridge.mjs";
import {
  OPENCODE_SCHEMA_URL,
  mergeOpenCodeConfigText,
  parseJsonc,
  resolveOpenCodeConfigPath,
  runHostInit,
  stripJsoncCommentsAndTrailingCommas,
} from "../src/cli/hosts.mjs";

function makeTempDir(prefix = "fusion-bridge-opencode-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createCaptureStream() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  return {
    stream,
    getText() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

test("parseCliArgs supports --host, --dry-run, and --project", () => {
  const parsed = parseCliArgs(["init", "--host", "opencode", "--dry-run", "--project"]);
  assert.equal(parsed.command, "init");
  assert.equal(parsed.flags.host, "opencode");
  assert.equal(parsed.flags.dryRun, true);
  assert.equal(parsed.flags.project, true);
  assert.deepEqual(parsed.unknownFlags, []);
  assert.deepEqual(parsed.missingValueFlags, []);

  const eqParsed = parseCliArgs(["init", "--host=opencode"]);
  assert.equal(eqParsed.flags.host, "opencode");
});

test("fresh install --dry-run prints target path and OpenCode mcp payload without writing files", async () => {
  const tmpDir = makeTempDir();
  try {
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const res = await runCli(["init", "--host", "opencode", "--dry-run"], {
      env: { HOME: tmpDir, USERPROFILE: tmpDir },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(res, 0);
    assert.equal(stderr.getText(), "");

    const expectedTarget = path.join(tmpDir, ".config", "opencode", "opencode.jsonc");
    const out = stdout.getText();
    assert.ok(out.includes(expectedTarget));
    assert.ok(out.includes(OPENCODE_SCHEMA_URL));
    assert.ok(out.includes('"fusion-bridge"'));
    assert.ok(out.includes('"type": "local"'));
    assert.equal(fs.existsSync(expectedTarget), false);
    assert.equal(fs.existsSync(path.join(tmpDir, ".config", "opencode")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("existing opencode.json preserves provider, model, and other mcp entries", async () => {
  const tmpDir = makeTempDir();
  try {
    const configDir = path.join(tmpDir, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    const jsonPath = path.join(configDir, "opencode.json");
    const initial = {
      model: "llamacpp/gemma4-26b",
      provider: { llamacpp: { name: "Local" } },
      mcp: {
        gitnexus: {
          type: "local",
          command: ["npx", "-y", "gitnexus"],
          enabled: true,
          environment: {},
        },
      },
    };
    fs.writeFileSync(jsonPath, JSON.stringify(initial, null, 2), "utf8");

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const res = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      env: {},
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.targetPath, jsonPath);

    const saved = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    assert.equal(saved.model, "llamacpp/gemma4-26b");
    assert.deepEqual(saved.provider, { llamacpp: { name: "Local" } });
    assert.deepEqual(saved.mcp.gitnexus, initial.mcp.gitnexus);
    assert.deepEqual(saved.mcp["fusion-bridge"], {
      type: "local",
      command: ["npx", "-y", "fusion-bridge"],
      enabled: true,
      environment: {
        FUSION_LLAMA_URL: "http://127.0.0.1:8080/v1",
      },
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JSONC tolerance: preserves comments, strings with //, and trailing commas; refuses malformed JSONC", async () => {
  const tmpDir = makeTempDir();
  try {
    const configDir = path.join(tmpDir, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    const jsoncPath = path.join(configDir, "opencode.jsonc");
    const jsoncInput = `{
  "$schema": "https://opencode.ai/config.json",
  // Keep this user comment intact
  "model": "llamacpp/gemma4-26b",
  /* Block comment before mcp */
  "mcp": {
    "gitnexus": {
      "type": "local",
      "command": ["npx", "-y", "gitnexus"],
    },
  },
}
`;
    fs.writeFileSync(jsoncPath, jsoncInput, "utf8");

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const res = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      env: { FUSION_LLAMA_URL: "http://127.0.0.1:9931/v1" },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);

    const updatedText = fs.readFileSync(jsoncPath, "utf8");
    assert.ok(updatedText.includes("// Keep this user comment intact"));
    assert.ok(updatedText.includes("/* Block comment before mcp */"));
    assert.ok(updatedText.includes("https://opencode.ai/config.json"));

    const parsed = parseJsonc(updatedText);
    assert.equal(parsed.mcp["fusion-bridge"].environment.FUSION_LLAMA_URL, "http://127.0.0.1:9931/v1");
    assert.deepEqual(parsed.mcp.gitnexus.command, ["npx", "-y", "gitnexus"]);

    // Malformed JSONC must fail safely without modifying disk
    const broken = '{ "model": "x", // unclosed ';
    const brokenPath = path.join(tmpDir, "broken.jsonc");
    fs.writeFileSync(brokenPath, broken, "utf8");
    const brokenMerge = mergeOpenCodeConfigText(broken, res.config.mcp["fusion-bridge"]);
    assert.equal(brokenMerge.ok, false);
    assert.equal(fs.readFileSync(brokenPath, "utf8"), broken);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("idempotency, --project resolution, and unknown host handling", async () => {
  const tmpDir = makeTempDir();
  try {
    const projectDir = path.join(tmpDir, "repo");
    fs.mkdirSync(projectDir, { recursive: true });
    assert.equal(
      resolveOpenCodeConfigPath({ project: true, cwd: projectDir, homeDir: tmpDir }),
      path.join(projectDir, "opencode.jsonc")
    );

    const stdout1 = createCaptureStream();
    const stderr1 = createCaptureStream();
    const first = await runHostInit({
      host: "opencode",
      project: true,
      cwd: projectDir,
      homeDir: tmpDir,
      env: {},
      stdout: stdout1.stream,
      stderr: stderr1.stream,
    });
    assert.equal(first.ok, true);
    const afterFirst = fs.readFileSync(first.targetPath, "utf8");

    const stdout2 = createCaptureStream();
    const stderr2 = createCaptureStream();
    const second = await runHostInit({
      host: "opencode",
      project: true,
      cwd: projectDir,
      homeDir: tmpDir,
      env: {},
      stdout: stdout2.stream,
      stderr: stderr2.stream,
    });
    assert.equal(second.ok, true);
    assert.equal(second.exitCode, 0);
    const afterSecond = fs.readFileSync(second.targetPath, "utf8");
    assert.equal(afterSecond, afterFirst);
    assert.equal(afterSecond.split('"fusion-bridge":').length - 1, 1);

    const badOut = createCaptureStream();
    const badErr = createCaptureStream();
    const bad = await runHostInit({
      host: "unknown-host",
      stdout: badOut.stream,
      stderr: badErr.stream,
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.exitCode, 1);
    assert.match(badErr.getText(), /Unknown host/);

    assert.equal(
      stripJsoncCommentsAndTrailingCommas('{"url":"https://a//b",}').trim(),
      '{"url":"https://a//b"}'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JSONC edge cases: leading comment with brace, comment before mcp brace, empty commented mcp, non-object entry, CRLF, and JSONC idempotency", () => {
  const leadingAndInline = [
    "// Header { v2 }",
    "{",
    '  "model": "llamacpp/gemma4-26b",',
    '  "mcp": /* local */ {',
    "    // existing comment inside empty mcp",
    "  }",
    "}",
    "",
  ].join("\r\n");

  const entry = {
    type: "local",
    command: ["npx", "-y", "fusion-bridge"],
    enabled: true,
    environment: { FUSION_LLAMA_URL: "http://127.0.0.1:8080/v1" },
  };

  const first = mergeOpenCodeConfigText(leadingAndInline, entry);
  assert.equal(first.ok, true, first.error);
  assert.ok(first.content.includes("// Header { v2 }"));
  assert.ok(first.content.includes("// existing comment inside empty mcp"));
  assert.ok(first.content.includes("\r\n"));
  assert.equal(first.config.$schema, OPENCODE_SCHEMA_URL);
  assert.equal(first.config.mcp["fusion-bridge"].enabled, true);

  // Idempotent update on JSONC (fbSpan replacement)
  const second = mergeOpenCodeConfigText(first.content, entry);
  assert.equal(second.ok, true, second.error);
  assert.equal(second.content, first.content);

  // Non-object existing fusion-bridge entry is replaced cleanly
  const nonObj = '// note\n{\n  "mcp": {\n    "fusion-bridge": null\n  }\n}\n';
  const replaced = mergeOpenCodeConfigText(nonObj, entry);
  assert.equal(replaced.ok, true, replaced.error);
  assert.equal(replaced.content.split('"fusion-bridge":').length - 1, 1);
  assert.equal(replaced.config.mcp["fusion-bridge"].type, "local");
});
