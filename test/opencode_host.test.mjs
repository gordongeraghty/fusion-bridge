import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { parseCliArgs, runCli } from "../bin/fusion-bridge.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import {
  OPENCODE_SCHEMA_URL,
  buildOpenCodeMcpEntry,
  detectHostConfigs,
  inspectOpenCodeConfig,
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

test("buildOpenCodeMcpEntry defaults to v2 disabled:false and supports legacy:true", () => {
  const v2 = buildOpenCodeMcpEntry({ env: {} });
  assert.deepEqual(v2, {
    type: "local",
    command: ["npx", "-y", "fusion-bridge"],
    disabled: false,
    environment: {
      FUSION_LLAMA_URL: "http://127.0.0.1:8080/v1",
    },
  });
  assert.equal("enabled" in v2, false);

  const v1 = buildOpenCodeMcpEntry({ env: {}, llamaUrl: "http://127.0.0.1:9000/v1", legacy: true });
  assert.deepEqual(v1, {
    type: "local",
    command: ["npx", "-y", "fusion-bridge"],
    enabled: true,
    environment: {
      FUSION_LLAMA_URL: "http://127.0.0.1:9000/v1",
    },
  });
  assert.equal("disabled" in v1, false);
});

test("fresh install --dry-run emits v2 mcp.servers['fusion-bridge'] with disabled:false without writing files", async () => {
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
    assert.ok(out.includes('"servers"'));
    assert.ok(out.includes('"fusion-bridge"'));
    assert.ok(out.includes('"type": "local"'));
    assert.ok(out.includes('"disabled": false'));
    assert.equal(out.includes('"enabled": true'), false);

    const jsonStart = out.indexOf("{");
    assert.notEqual(jsonStart, -1);
    const parsed = JSON.parse(out.slice(jsonStart));
    assert.equal(parsed.mcp.servers["fusion-bridge"].disabled, false);
    assert.equal(fs.existsSync(expectedTarget), false);
    assert.equal(fs.existsSync(path.join(tmpDir, ".config", "opencode")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("existing v2 opencode.json with mcp.servers.gitnexus and mcp.timeout merges mcp.servers['fusion-bridge'] idempotently", async () => {
  const tmpDir = makeTempDir();
  try {
    const configDir = path.join(tmpDir, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    const jsonPath = path.join(configDir, "opencode.json");
    const initial = {
      model: "llamacpp/gemma4-26b",
      provider: { llamacpp: { name: "Local" } },
      mcp: {
        timeout: 10000,
        servers: {
          gitnexus: {
            type: "local",
            command: ["npx", "-y", "gitnexus"],
            disabled: false,
            environment: {},
          },
        },
      },
    };
    fs.writeFileSync(jsonPath, JSON.stringify(initial, null, 2), "utf8");

    const stdout1 = createCaptureStream();
    const stderr1 = createCaptureStream();
    const res1 = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      env: {},
      stdout: stdout1.stream,
      stderr: stderr1.stream,
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.exitCode, 0);
    assert.equal(res1.targetPath, jsonPath);

    const afterFirstText = fs.readFileSync(jsonPath, "utf8");
    const saved = JSON.parse(afterFirstText);
    assert.equal(saved.$schema, OPENCODE_SCHEMA_URL);
    assert.equal(saved.model, "llamacpp/gemma4-26b");
    assert.deepEqual(saved.provider, { llamacpp: { name: "Local" } });
    assert.equal(saved.mcp.timeout, 10000);
    assert.deepEqual(saved.mcp.servers.gitnexus, initial.mcp.servers.gitnexus);
    assert.deepEqual(saved.mcp.servers["fusion-bridge"], {
      type: "local",
      command: ["npx", "-y", "fusion-bridge"],
      disabled: false,
      environment: {
        FUSION_LLAMA_URL: "http://127.0.0.1:8080/v1",
      },
    });
    assert.equal(saved.mcp["fusion-bridge"], undefined);

    const stdout2 = createCaptureStream();
    const stderr2 = createCaptureStream();
    const res2 = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      env: {},
      stdout: stdout2.stream,
      stderr: stderr2.stream,
    });
    assert.equal(res2.ok, true);
    assert.equal(fs.readFileSync(jsonPath, "utf8"), afterFirstText);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("existing v2 opencode.jsonc preserves comments, timeout, and servers; refuses malformed JSONC", async () => {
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
    "timeout": 15000,
    "servers": {
      // Keep gitnexus comment
      "gitnexus": {
        "type": "local",
        "command": ["npx", "-y", "gitnexus"],
        "disabled": false,
      },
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
    assert.ok(updatedText.includes("// Keep gitnexus comment"));
    assert.ok(updatedText.includes("https://opencode.ai/config.json"));

    const parsed = parseJsonc(updatedText);
    assert.equal(parsed.mcp.timeout, 15000);
    assert.equal(parsed.mcp.servers["fusion-bridge"].disabled, false);
    assert.equal(parsed.mcp.servers["fusion-bridge"].environment.FUSION_LLAMA_URL, "http://127.0.0.1:9931/v1");
    assert.deepEqual(parsed.mcp.servers.gitnexus.command, ["npx", "-y", "gitnexus"]);
    assert.equal(parsed.mcp["fusion-bridge"], undefined);

    // Idempotent second run on v2 JSONC
    const res2 = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      env: { FUSION_LLAMA_URL: "http://127.0.0.1:9931/v1" },
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(res2.ok, true);
    assert.equal(fs.readFileSync(jsoncPath, "utf8"), updatedText);

    // Malformed JSONC must fail safely without modifying disk
    const broken = '{ "model": "x", // unclosed ';
    const brokenPath = path.join(tmpDir, "broken.jsonc");
    fs.writeFileSync(brokenPath, broken, "utf8");
    const brokenMerge = mergeOpenCodeConfigText(broken, res.config.mcp.servers["fusion-bridge"]);
    assert.equal(brokenMerge.ok, false);
    assert.equal(fs.readFileSync(brokenPath, "utf8"), broken);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("existing legacy v1 opencode.json and opencode.jsonc with flat mcp.gitnexus preserve legacy layout with enabled:true", async () => {
  const tmpDir = makeTempDir();
  try {
    // Legacy opencode.json
    const jsonHome = path.join(tmpDir, "json-home");
    const jsonDir = path.join(jsonHome, ".config", "opencode");
    fs.mkdirSync(jsonDir, { recursive: true });
    const jsonPath = path.join(jsonDir, "opencode.json");
    const legacyInitial = {
      model: "llamacpp/gemma4-26b",
      mcp: {
        gitnexus: {
          type: "local",
          command: ["npx", "-y", "gitnexus"],
          enabled: true,
          environment: {},
        },
      },
    };
    fs.writeFileSync(jsonPath, JSON.stringify(legacyInitial, null, 2), "utf8");

    const resJson1 = await runHostInit({
      host: "opencode",
      homeDir: jsonHome,
      env: {},
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(resJson1.ok, true);
    const savedJsonText = fs.readFileSync(jsonPath, "utf8");
    const savedJson = JSON.parse(savedJsonText);
    assert.equal(savedJson.mcp.servers, undefined);
    assert.deepEqual(savedJson.mcp.gitnexus, legacyInitial.mcp.gitnexus);
    assert.deepEqual(savedJson.mcp["fusion-bridge"], {
      type: "local",
      command: ["npx", "-y", "fusion-bridge"],
      enabled: true,
      environment: {
        FUSION_LLAMA_URL: "http://127.0.0.1:8080/v1",
      },
    });

    const resJson2 = await runHostInit({
      host: "opencode",
      homeDir: jsonHome,
      env: {},
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(resJson2.ok, true);
    assert.equal(fs.readFileSync(jsonPath, "utf8"), savedJsonText);

    // Legacy opencode.jsonc with comments and trailing commas
    const jsoncHome = path.join(tmpDir, "jsonc-home");
    const jsoncDir = path.join(jsoncHome, ".config", "opencode");
    fs.mkdirSync(jsoncDir, { recursive: true });
    const jsoncPath = path.join(jsoncDir, "opencode.jsonc");
    const legacyJsonc = `{
  "$schema": "https://opencode.ai/config.json",
  // Legacy v1 comment
  "mcp": {
    "gitnexus": {
      "type": "local",
      "command": ["npx", "-y", "gitnexus"],
      "enabled": true,
      "environment": {
        "GITNEXUS_MODE": "fast",
      },
    },
  },
}
`;
    fs.writeFileSync(jsoncPath, legacyJsonc, "utf8");

    const resJsonc1 = await runHostInit({
      host: "opencode",
      homeDir: jsoncHome,
      env: {},
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(resJsonc1.ok, true);
    const savedJsoncText = fs.readFileSync(jsoncPath, "utf8");
    assert.ok(savedJsoncText.includes("// Legacy v1 comment"));
    const savedJsonc = parseJsonc(savedJsoncText);
    assert.equal(savedJsonc.mcp.servers, undefined);
    assert.deepEqual(savedJsonc.mcp.gitnexus.command, ["npx", "-y", "gitnexus"]);
    assert.deepEqual(savedJsonc.mcp.gitnexus.environment, { GITNEXUS_MODE: "fast" });
    assert.equal(savedJsonc.mcp.gitnexus.enabled, true);
    assert.equal(savedJsonc.mcp["fusion-bridge"].enabled, true);
    assert.equal(savedJsonc.mcp["fusion-bridge"].disabled, undefined);

    const resJsonc2 = await runHostInit({
      host: "opencode",
      homeDir: jsoncHome,
      env: {},
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(resJsonc2.ok, true);
    assert.equal(fs.readFileSync(jsoncPath, "utf8"), savedJsoncText);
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

    assert.equal(fs.existsSync(`${first.targetPath}.bak`), false);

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
    assert.equal(fs.existsSync(`${second.targetPath}.bak`), true);
    assert.equal(fs.readFileSync(`${second.targetPath}.bak`, "utf8"), afterFirst);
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

test("JSONC edge cases: leading comment with brace, comment before brace, empty commented servers, timeout-only mcp, non-object entry, CRLF, and idempotency", () => {
  const leadingAndEmptyServers = [
    "// Header { v2 }",
    "{",
    '  "model": "llamacpp/gemma4-26b",',
    '  "mcp": /* local */ {',
    '    "timeout": 8000,',
    '    "servers": /* v2 */ {',
    "      // existing comment inside empty servers",
    "    }",
    "  }",
    "}",
    "",
  ].join("\r\n");

  const v2Entry = buildOpenCodeMcpEntry({ env: {} });

  const first = mergeOpenCodeConfigText(leadingAndEmptyServers, v2Entry);
  assert.equal(first.ok, true, first.error);
  assert.ok(first.content.includes("// Header { v2 }"));
  assert.ok(first.content.includes("// existing comment inside empty servers"));
  assert.ok(first.content.includes("\r\n"));
  assert.equal(first.config.$schema, OPENCODE_SCHEMA_URL);
  assert.equal(first.config.mcp.timeout, 8000);
  assert.equal(first.config.mcp.servers["fusion-bridge"].disabled, false);

  // Idempotent update on JSONC (fbSpan replacement)
  const second = mergeOpenCodeConfigText(first.content, v2Entry);
  assert.equal(second.ok, true, second.error);
  assert.equal(second.content, first.content);

  // Empty commented mcp object upgrades cleanly to v2 mcp.servers
  const emptyCommentedMcp = [
    "// Header { v2 }",
    "{",
    '  "mcp": /* empty */ {',
    "    // keep this comment",
    "  }",
    "}",
    "",
  ].join("\n");
  const fromEmptyMcp = mergeOpenCodeConfigText(emptyCommentedMcp, { env: {} });
  assert.equal(fromEmptyMcp.ok, true, fromEmptyMcp.error);
  assert.ok(fromEmptyMcp.content.includes("// keep this comment"));
  assert.equal(fromEmptyMcp.content.includes("  \n"), false);
  assert.equal(fromEmptyMcp.config.mcp.servers["fusion-bridge"].disabled, false);
  const fromEmptyMcpAgain = mergeOpenCodeConfigText(fromEmptyMcp.content, { env: {} });
  assert.equal(fromEmptyMcpAgain.ok, true, fromEmptyMcpAgain.error);
  assert.equal(fromEmptyMcpAgain.content, fromEmptyMcp.content);

  // Timeout-only mcp (JSON and JSONC with inline // ms comment) upgrades to v2 mcp.servers and keeps comment attached
  const timeoutOnlyJson = JSON.stringify({ mcp: { timeout: { startup: 10000 } } }, null, 2);
  const fromTimeoutJson = mergeOpenCodeConfigText(timeoutOnlyJson, { env: {} });
  assert.equal(fromTimeoutJson.ok, true, fromTimeoutJson.error);
  assert.deepEqual(fromTimeoutJson.config.mcp.timeout, { startup: 10000 });
  assert.equal(fromTimeoutJson.config.mcp.servers["fusion-bridge"].disabled, false);
  assert.equal(fromTimeoutJson.config.mcp["fusion-bridge"], undefined);

  const timeoutOnlyJsonc = [
    "{",
    '  "$schema": "https://opencode.ai/config.json",',
    '  "mcp": {',
    '    "timeout": 10000 // ms',
    "  }",
    "}",
    "",
  ].join("\n");
  const fromTimeoutJsonc = mergeOpenCodeConfigText(timeoutOnlyJsonc, { env: {} });
  assert.equal(fromTimeoutJsonc.ok, true, fromTimeoutJsonc.error);
  assert.ok(fromTimeoutJsonc.content.includes('"timeout": 10000, // ms\n    "servers": {'));
  assert.equal(fromTimeoutJsonc.config.mcp.timeout, 10000);
  assert.equal(fromTimeoutJsonc.config.mcp.servers["fusion-bridge"].disabled, false);
  const fromTimeoutJsoncAgain = mergeOpenCodeConfigText(fromTimeoutJsonc.content, { env: {} });
  assert.equal(fromTimeoutJsoncAgain.ok, true, fromTimeoutJsoncAgain.error);
  assert.equal(fromTimeoutJsoncAgain.content, fromTimeoutJsonc.content);

  // Pre-built legacy v1 entry passed into v2 config adapts to disabled:false without enabled
  const prebuiltLegacy = buildOpenCodeMcpEntry({ env: {}, legacy: true });
  const v2Adapted = mergeOpenCodeConfigText('{"mcp": {"servers": {}}}', prebuiltLegacy);
  assert.equal(v2Adapted.ok, true, v2Adapted.error);
  assert.equal(v2Adapted.config.mcp.servers["fusion-bridge"].disabled, false);
  assert.equal(v2Adapted.config.mcp.servers["fusion-bridge"].enabled, undefined);

  // Partial object { disabled: false } does not bypass buildOpenCodeMcpEntry
  const partialIgnored = mergeOpenCodeConfigText("", { disabled: false });
  assert.equal(partialIgnored.ok, true, partialIgnored.error);
  assert.deepEqual(partialIgnored.config.mcp.servers["fusion-bridge"], {
    type: "local",
    command: ["npx", "-y", "fusion-bridge"],
    disabled: false,
    environment: { FUSION_LLAMA_URL: "http://127.0.0.1:8080/v1" },
  });

  // Non-object existing fusion-bridge entry is replaced cleanly in v2 and legacy v1
  const nonObjV2 = '// note\n{\n  "mcp": {\n    "servers": {\n      "fusion-bridge": null\n    }\n  }\n}\n';
  const replacedV2 = mergeOpenCodeConfigText(nonObjV2, v2Entry);
  assert.equal(replacedV2.ok, true, replacedV2.error);
  assert.equal(replacedV2.content.split('"fusion-bridge":').length - 1, 1);
  assert.equal(replacedV2.config.mcp.servers["fusion-bridge"].type, "local");
  assert.equal(replacedV2.config.mcp.servers["fusion-bridge"].disabled, false);

  const nonObjLegacy = '// note\n{\n  "mcp": {\n    "other": { "type": "local", "command": ["x"], "enabled": true },\n    "fusion-bridge": null\n  }\n}\n';
  const replacedLegacy = mergeOpenCodeConfigText(nonObjLegacy, v2Entry);
  assert.equal(replacedLegacy.ok, true, replacedLegacy.error);
  assert.equal(replacedLegacy.content.split('"fusion-bridge":').length - 1, 1);
  assert.equal(replacedLegacy.config.mcp.servers, undefined);
  assert.equal(replacedLegacy.config.mcp["fusion-bridge"].enabled, true);
  assert.equal(replacedLegacy.config.mcp["fusion-bridge"].disabled, undefined);

  // Non-object mcp or mcp.servers is refused
  const badMcp = mergeOpenCodeConfigText('{"mcp": "bad"}');
  assert.equal(badMcp.ok, false);
  const badServers = mergeOpenCodeConfigText('{"mcp": {"servers": "bad"}}');
  assert.equal(badServers.ok, false);
});

test("runHostInit supports json:true and refuses to overwrite malformed opencode.jsonc on disk", async () => {
  const tmpDir = makeTempDir();
  try {
    const jsonStdout = createCaptureStream();
    const jsonStderr = createCaptureStream();
    const jsonRes = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      dryRun: true,
      json: true,
      env: {},
      stdout: jsonStdout.stream,
      stderr: jsonStderr.stream,
    });
    assert.equal(jsonRes.ok, true);
    assert.equal(jsonRes.exitCode, 0);
    assert.equal(jsonStderr.getText(), "");
    const payload = JSON.parse(jsonStdout.getText());
    assert.equal(payload.ok, true);
    assert.equal(payload.host, "opencode");
    assert.equal(payload.dry_run, true);
    assert.equal(payload.wrote, false);
    assert.equal(payload.config.mcp.servers["fusion-bridge"].disabled, false);

    const configDir = path.join(tmpDir, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    const badPath = path.join(configDir, "opencode.jsonc");
    const badContent = '{ "mcp": { // unclosed ';
    fs.writeFileSync(badPath, badContent, "utf8");

    const errOut = createCaptureStream();
    const errStream = createCaptureStream();
    const failRes = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      env: {},
      stdout: errOut.stream,
      stderr: errStream.stream,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 1);
    assert.match(errStream.getText(), /Error:/);
    assert.equal(fs.readFileSync(badPath, "utf8"), badContent);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("--llama-url wiring and --json error envelopes for init --host", async () => {
  const parsed = parseCliArgs(["init", "--host", "opencode", "--llama-url", "http://127.0.0.1:8080", "--dry-run", "--json"]);
  assert.equal(parsed.flags.llamaUrl, "http://127.0.0.1:8080");
  assert.deepEqual(parsed.missingValueFlags, []);

  const parsedEq = parseCliArgs(["init", "--host", "opencode", "--llama-url=http://127.0.0.1:8081"]);
  assert.equal(parsedEq.flags.llamaUrl, "http://127.0.0.1:8081");

  const parsedMissing = parseCliArgs(["init", "--host", "opencode", "--llama-url", "--json"]);
  assert.deepEqual(parsedMissing.missingValueFlags, ["--llama-url"]);
  assert.equal(parsedMissing.flags.json, true);

  const parsedEmptyEq = parseCliArgs(["init", "--host", "opencode", "--llama-url=", "--json"]);
  assert.deepEqual(parsedEmptyEq.missingValueFlags, ["--llama-url"]);
  assert.equal(parsedEmptyEq.flags.json, true);

  const tmpDir = makeTempDir();
  try {
    const okOut = createCaptureStream();
    const okErr = createCaptureStream();
    const okCode = await runCli(
      ["init", "--host", "opencode", "--llama-url", "http://127.0.0.1:8080", "--dry-run", "--json"],
      {
        env: { HOME: tmpDir, USERPROFILE: tmpDir },
        stdout: okOut.stream,
        stderr: okErr.stream,
      }
    );
    assert.equal(okCode, 0);
    assert.equal(okErr.getText(), "");
    const okPayload = JSON.parse(okOut.getText());
    assert.equal(okPayload.ok, true);
    assert.equal(okPayload.dry_run, true);
    assert.equal(okPayload.wrote, false);
    assert.equal(
      okPayload.config.mcp.servers["fusion-bridge"].environment.FUSION_LLAMA_URL,
      "http://127.0.0.1:8080"
    );

    const missOut = createCaptureStream();
    const missErr = createCaptureStream();
    const missCode = await runCli(["init", "--host", "opencode", "--llama-url", "--json"], {
      env: { HOME: tmpDir, USERPROFILE: tmpDir },
      stdout: missOut.stream,
      stderr: missErr.stream,
    });
    assert.equal(missCode, 1);
    assert.equal(missErr.getText(), "");
    const missPayload = JSON.parse(missOut.getText());
    assert.equal(missPayload.ok, false);
    assert.match(missPayload.error, /--llama-url/);

    const badHostOut = createCaptureStream();
    const badHostErr = createCaptureStream();
    const badHostCode = await runCli(["init", "--host", "invalid-host", "--json"], {
      env: { HOME: tmpDir, USERPROFILE: tmpDir },
      stdout: badHostOut.stream,
      stderr: badHostErr.stream,
    });
    assert.equal(badHostCode, 1);
    assert.equal(badHostErr.getText(), "");
    const badHostPayload = JSON.parse(badHostOut.getText());
    assert.equal(badHostPayload.ok, false);
    assert.match(badHostPayload.error, /Unknown host/);

    const configDir = path.join(tmpDir, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "opencode.jsonc"), '{ "mcp": { // unclosed ', "utf8");
    const badJsoncOut = createCaptureStream();
    const badJsoncErr = createCaptureStream();
    const badJsoncRes = await runHostInit({
      host: "opencode",
      homeDir: tmpDir,
      json: true,
      env: {},
      stdout: badJsoncOut.stream,
      stderr: badJsoncErr.stream,
    });
    assert.equal(badJsoncRes.ok, false);
    assert.equal(badJsoncRes.exitCode, 1);
    assert.equal(badJsoncErr.getText(), "");
    const badJsoncPayload = JSON.parse(badJsoncOut.getText());
    assert.equal(badJsoncPayload.ok, false);
    assert.equal(typeof badJsoncPayload.error, "string");
    assert.ok(badJsoncPayload.error.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("offline host init emits FUSION_OFFLINE=1 without changing default output", async () => {
  const def = buildOpenCodeMcpEntry({ env: {} });
  assert.equal("FUSION_OFFLINE" in def.environment, false);

  const off = buildOpenCodeMcpEntry({ env: {}, offline: true });
  assert.equal(off.environment.FUSION_OFFLINE, "1");
  assert.equal(off.environment.FUSION_LLAMA_URL, "http://127.0.0.1:8080/v1");

  const tmpDir = makeTempDir();
  try {
    const out = createCaptureStream();
    const err = createCaptureStream();
    const code = await runCli(
      ["init", "--host", "opencode", "--project", "--offline", "--dry-run", "--json"],
      {
        env: { HOME: tmpDir, USERPROFILE: tmpDir },
        stdout: out.stream,
        stderr: err.stream,
      }
    );
    assert.equal(code, 0);
    assert.equal(err.getText(), "");
    const payload = JSON.parse(out.getText());
    assert.equal(payload.ok, true);
    assert.equal(payload.config.mcp.servers["fusion-bridge"].environment.FUSION_OFFLINE, "1");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("inspectOpenCodeConfig and detectHostConfigs validate v2/legacy/errors and deduplicate paths", () => {
  const tmpDir = makeTempDir();
  try {
    const globalDir = path.join(tmpDir, ".config", "opencode");
    const projectDir = path.join(tmpDir, "repo");
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const validV2Path = path.join(globalDir, "opencode.jsonc");
    fs.writeFileSync(
      validV2Path,
      JSON.stringify({
        $schema: OPENCODE_SCHEMA_URL,
        model: "llamacpp/gemma4-26b",
        small_model: "llamacpp/qwen3.8-27b",
        mcp: {
          servers: {
            "fusion-bridge": buildOpenCodeMcpEntry({ env: {}, offline: true }),
          },
        },
      }),
      "utf8"
    );
    const v2 = inspectOpenCodeConfig(validV2Path);
    assert.equal(v2.exists, true);
    assert.equal(v2.valid, true);
    assert.equal(v2.schema_variant, "v2");
    assert.equal(v2.has_fusion_bridge, true);
    assert.equal(v2.enabled, true);
    assert.equal(v2.issues.length, 0);
    assert.equal(v2.warnings.length, 1);
    assert.match(v2.warnings[0], /--models-max 1/);

    const badPath = path.join(projectDir, "opencode.jsonc");
    fs.writeFileSync(
      badPath,
      JSON.stringify({
        mcpServers: {
          "fusion-bridge": { command: "npx", args: ["-y", "fusion-bridge"] },
        },
      }),
      "utf8"
    );
    const bad = inspectOpenCodeConfig(badPath);
    assert.equal(bad.valid, false);
    assert.match(bad.issues[0], /mcpServers/);

    const disabledPath = path.join(tmpDir, "disabled.jsonc");
    fs.writeFileSync(
      disabledPath,
      JSON.stringify({
        mcp: {
          servers: {
            "fusion-bridge": {
              type: "local",
              command: "npx -y fusion-bridge",
              disabled: true,
            },
          },
        },
      }),
      "utf8"
    );
    const dis = inspectOpenCodeConfig(disabledPath);
    assert.equal(dis.valid, false);
    assert.equal(dis.enabled, false);
    assert.ok(dis.issues.some((i) => /array/i.test(i)));
    assert.ok(dis.issues.some((i) => /disabled/i.test(i)));

    const detected = detectHostConfigs({
      cwd: projectDir,
      homeDir: tmpDir,
      env: { OPENCODE_CONFIG: validV2Path },
    });
    assert.equal(detected.opencode.detected, true);
    // validV2Path appears as both env and global -> deduplicated to 2 total configs
    assert.equal(detected.opencode.configs.length, 2);
    assert.equal(detected.opencode.configs[0].scope, "env");
    assert.equal(detected.opencode.configs[1].scope, "project");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runDoctor checks opencode-host-config cleanly (skipped, pass, fail)", async () => {
  const tmpDir = makeTempDir();
  try {
    const emptyHome = path.join(tmpDir, "empty-home");
    const emptyCwd = path.join(tmpDir, "empty-cwd");
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(emptyCwd, { recursive: true });

    const skipOut = createCaptureStream();
    const skipRes = await runDoctor({
      offline: true,
      json: true,
      homeDir: emptyHome,
      cwd: emptyCwd,
      env: { FUSION_CONFIG_DIR: tmpDir, HOME: emptyHome, USERPROFILE: emptyHome },
      stdout: skipOut.stream,
    });
    assert.equal(skipRes.ok, true);
    const skipCheck = skipRes.report.checks.find((c) => c.id === "opencode-host-config");
    assert.equal(skipCheck.status, "skipped");
    assert.equal(skipCheck.ok, true);

    const cfgDir = path.join(emptyHome, ".config", "opencode");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, "opencode.jsonc");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        $schema: OPENCODE_SCHEMA_URL,
        mcp: {
          servers: {
            "fusion-bridge": buildOpenCodeMcpEntry({ env: {} }),
          },
        },
      }),
      "utf8"
    );
    const passRes = await runDoctor({
      offline: true,
      json: true,
      homeDir: emptyHome,
      cwd: emptyCwd,
      env: { FUSION_CONFIG_DIR: tmpDir, HOME: emptyHome, USERPROFILE: emptyHome },
      stdout: createCaptureStream().stream,
    });
    assert.equal(passRes.ok, true);
    const passCheck = passRes.report.checks.find((c) => c.id === "opencode-host-config");
    assert.equal(passCheck.status, "pass");
    assert.equal(passCheck.ok, true);

    fs.writeFileSync(cfgPath, '{ "mcp": { // unclosed ', "utf8");
    const failRes = await runDoctor({
      offline: true,
      json: true,
      homeDir: emptyHome,
      cwd: emptyCwd,
      env: { FUSION_CONFIG_DIR: tmpDir, HOME: emptyHome, USERPROFILE: emptyHome },
      stdout: createCaptureStream().stream,
    });
    assert.equal(failRes.ok, false);
    const failCheck = failRes.report.checks.find((c) => c.id === "opencode-host-config");
    assert.equal(failCheck.status, "fail");
    assert.equal(failCheck.ok, false);
    assert.ok(failCheck.remediation);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
