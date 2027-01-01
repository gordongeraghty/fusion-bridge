import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { validateConfig } from "../src/contracts/config_schema.mjs";
import { validateToolOutput } from "../src/contracts/tool_schemas.mjs";
import {
  MAX_INLINE_MCP_BYTES,
  deleteOldSpillFiles,
  enforceInlinePayloadBudget,
  formatSpillBody,
  inlineReplyLimit,
  utf8SafeSlice,
  writeRedactedSpillover,
} from "../src/mcp/payload_budget.mjs";
import { createMcpServer } from "../src/mcp/server.mjs";
import { verifyProofReceipt } from "../src/observability/proof_receipt.mjs";
import { redactSensitiveContent } from "../src/safety/redact.mjs";
import { assertCostNear, assertEvenGrowth, assertUnder, codeText } from "./helpers/steady_time.mjs";

function makeTempDir(prefix = "fusion-payload-cap-") {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeExactByteJson(targetBytes) {
  const base = { ok: true, output: "", provenance: { backend_used: "llama-server", tier: "fast", verification_needed: true } };
  const baseLen = Buffer.byteLength(JSON.stringify(base), "utf8");
  assert.ok(targetBytes > baseLen, "targetBytes must exceed empty envelope size");
  base.output = "a".repeat(targetBytes - baseLen);
  const serialized = JSON.stringify(base);
  assert.equal(Buffer.byteLength(serialized, "utf8"), targetBytes);
  return base;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeMockCandidates() {
  return [
    {
      id: "llama-server:fast",
      backend_id: "llama-server",
      backend: "llama-server",
      locality: "local",
      tier: "fast",
      cost_tier: "free",
      base_url: "http://127.0.0.1:8080/v1",
      model: "gemma4-26b",
      context_window: 65536,
      reachable: true,
      supports_images: true,
    },
    {
      id: "llama-server:deep",
      backend_id: "llama-server",
      backend: "llama-server",
      locality: "local",
      tier: "deep",
      cost_tier: "free",
      base_url: "http://127.0.0.1:8080/v1",
      model: "qwen3.8-27b",
      context_window: 65536,
      reachable: true,
      supports_images: false,
    },
  ];
}

function makeSyntheticOpenAiKey() {
  return ["sk", "TEST", "AbCdEfGhIjKlMnOpQrSt1234"].join("-");
}

function makeSyntheticGithubToken() {
  return ["ghp", "1234567890abcdefghijklmnop"].join("_");
}

describe("enforceInlinePayloadBudget (Track T02 / S01)", () => {
  it("exports MAX_INLINE_MCP_BYTES = 8000 and enforces preconditions", () => {
    assert.equal(MAX_INLINE_MCP_BYTES, 8000);
    const dir = makeTempDir();
    try {
      const redactFn = (s) => s;
      for (const badMax of [1023, 9501, 8000.5, Number.NaN, "8000", null]) {
        assert.throws(
          () => enforceInlinePayloadBudget({ ok: true }, { maxBytes: badMax, spillDir: dir, toolName: "fusion_delegate", redactFn }),
          RangeError
        );
      }
      for (const badRedact of [undefined, null, "redact", 123]) {
        assert.throws(
          () => enforceInlinePayloadBudget({ ok: true }, { maxBytes: 8000, spillDir: dir, toolName: "fusion_delegate", redactFn: badRedact }),
          TypeError
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes through exact 8000-byte payload byte-for-byte with zero disk writes", () => {
    const dir = makeTempDir();
    try {
      const payload = makeExactByteJson(8000);
      const expectedText = JSON.stringify(payload);
      let writes = 0;
      const res = enforceInlinePayloadBudget(payload, {
        maxBytes: 8000,
        spillDir: dir,
        toolName: "fusion_delegate",
        redactFn: (s) => redactSensitiveContent(s).text,
        writeSpillFileFn: () => {
          writes += 1;
          return { path: path.join(dir, "should-not-exist.json") };
        },
      });
      assert.equal(res.truncated, false);
      assert.equal(res.text, expectedText);
      assert.equal(Buffer.byteLength(res.text, "utf8"), 8000);
      assert.equal(res.originalBytes, 8000);
      assert.equal(res.sha256, null);
      assert.equal(res.spillPath, null);
      assert.equal(writes, 0);
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spills exact 8001-byte payload and returns valid <= 8000-byte JSON envelope", () => {
    const dir = makeTempDir();
    try {
      const payload = makeExactByteJson(8001);
      const fullSerialized = JSON.stringify(payload);
      const body = formatSpillBody(fullSerialized);
      const expectedSha = crypto.createHash("sha256").update(body, "utf8").digest("hex");

      const res = enforceInlinePayloadBudget(payload, {
        maxBytes: 8000,
        spillDir: dir,
        toolName: "fusion_delegate",
        redactFn: (s) => redactSensitiveContent(s).text,
      });
      assert.equal(res.truncated, true);
      assert.equal(res.originalBytes, 8001);
      assert.equal(res.sha256, expectedSha);
      assert.ok(typeof res.spillPath === "string" && fs.existsSync(res.spillPath));
      assert.ok(path.basename(res.spillPath).startsWith(`fusion_delegate-${expectedSha.slice(0, 16)}.txt`));
      assert.ok(Buffer.byteLength(res.text, "utf8") <= 8000);
      assert.equal(fs.readFileSync(res.spillPath, "utf8"), body);
      assert.ok(body.endsWith(`\n\n===== text 1: output =====\n${payload.output}\n`));

      const parsed = JSON.parse(res.text);
      assert.equal(parsed.truncated_for_inline_cap, true);
      assert.equal(parsed.max_inline_utf8_bytes, 8000);
      assert.equal(parsed.original_utf8_bytes, 8001);
      assert.equal(parsed.full_output_sha256, expectedSha);
      assert.equal(parsed.spillover_path, res.spillPath);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.provider, "llama-server");
      assert.equal(parsed.route_tier, "fast");
      assert.equal(parsed.verification_needed, true);
      assert.equal(parsed.preview_text.endsWith("\uFFFD"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses UTF-8 byte length instead of UTF-16 code unit length on multi-byte CJK/emoji payloads", () => {
    const dir = makeTempDir();
    try {
      const cjkStr = "\u4E2D".repeat(3000);
      assert.equal(cjkStr.length, 3000);
      assert.equal(Buffer.byteLength(cjkStr, "utf8"), 9000);

      const res = enforceInlinePayloadBudget(cjkStr, {
        maxBytes: 8000,
        spillDir: dir,
        toolName: "fusion_delegate",
        redactFn: (s) => s,
      });
      assert.equal(res.truncated, true);
      assert.equal(res.originalBytes, 9000);
      assert.ok(Buffer.byteLength(res.text, "utf8") <= 8000);
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.truncated_for_inline_cap, true);
      assert.equal(parsed.original_utf8_bytes, 9000);
      assert.equal(parsed.preview_text.endsWith("\uFFFD"), false);
      assert.equal(hasLoneSurrogate(parsed.preview_text), false);

      const emojiStr = "\uD83D\uDE80".repeat(2250);
      assert.equal(emojiStr.length, 4500);
      assert.equal(Buffer.byteLength(emojiStr, "utf8"), 9000);
      const emojiRes = enforceInlinePayloadBudget(emojiStr, {
        maxBytes: 8000,
        spillDir: dir,
        toolName: "fusion_delegate",
        redactFn: (s) => s,
      });
      assert.equal(emojiRes.truncated, true);
      assert.ok(Buffer.byteLength(emojiRes.text, "utf8") <= 8000);
      const emojiParsed = JSON.parse(emojiRes.text);
      assert.equal(hasLoneSurrogate(emojiParsed.preview_text), false);
      assert.equal(emojiParsed.preview_text.endsWith("\uFFFD"), false);

      const sliced = utf8SafeSlice(emojiStr, 10);
      assert.ok(Buffer.byteLength(sliced, "utf8") <= 10);
      assert.equal(sliced.length, 4);
      assert.equal(hasLoneSurrogate(sliced), false);
      assert.equal(utf8SafeSlice("\u4E2D\u4E2D", 5), "\u4E2D");
      assert.equal(utf8SafeSlice("abc", 0), "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secrets before writing spillover file to disk and before generating preview_text", () => {
    const dir = makeTempDir();
    try {
      const openAiKey = makeSyntheticOpenAiKey();
      const ghToken = makeSyntheticGithubToken();
      const bearer = ["Bearer", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456"].join(" ");
      const payload = {
        ok: true,
        output: `lead ${openAiKey} ${ghToken} ${bearer} ${"z".repeat(9000)} tail ${openAiKey}`,
        provenance: { backend_used: "llama-server", tier: "fast", verification_needed: true },
      };

      const res = enforceInlinePayloadBudget(payload, {
        maxBytes: 8000,
        spillDir: dir,
        toolName: "fusion_delegate",
        redactFn: (s) => redactSensitiveContent(s).text,
      });
      assert.equal(res.truncated, true);
      assert.ok(res.spillPath && fs.existsSync(res.spillPath));
      const diskBody = fs.readFileSync(res.spillPath, "utf8");
      assert.equal(diskBody.includes(openAiKey), false, "OpenAI key leaked to spillover file");
      assert.equal(diskBody.includes(ghToken), false, "GitHub token leaked to spillover file");
      assert.equal(diskBody.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"), false, "JWT leaked to spillover file");
      assert.ok(diskBody.includes("[REDACTED_TOKEN]"));
      assert.equal(res.text.includes(openAiKey), false, "OpenAI key leaked to inline response");
      assert.equal(res.text.includes(ghToken), false, "GitHub token leaked to inline response");
      assert.equal(
        crypto.createHash("sha256").update(diskBody, "utf8").digest("hex"),
        res.sha256
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns the whole answer when the file cannot be written", () => {
    const dir = makeTempDir();
    try {
      const payload = {
        ok: false,
        isError: true,
        error_code: "UPSTREAM_OVERFLOW",
        verdict: "REFUTED",
        verification_needed: true,
        provider: "llama-server",
        model: "qwen3.8-27b",
        route_tier: "deep",
        receipt_id: "rcpt_test_123",
        output: "x".repeat(12000),
      };

      const res = enforceInlinePayloadBudget(payload, {
        maxBytes: 8000,
        spillDir: dir,
        toolName: "fusion_critique",
        redactFn: (s) => redactSensitiveContent(s).text,
        writeSpillFileFn: () => ({ path: null, error: "EROFS: read-only file system" }),
      });
      assert.equal(res.truncated, false);
      assert.equal(res.spillPath, null);
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.output, payload.output);
      assert.equal(parsed.spillover_write_error, "EROFS: read-only file system");
      assert.equal(parsed.ok, false);
      assert.equal(parsed.isError, true);
      assert.equal(parsed.error_code, "UPSTREAM_OVERFLOW");
      assert.equal(parsed.verdict, "REFUTED");
      assert.equal(parsed.verification_needed, true);
      assert.equal(parsed.provider, "llama-server");
      assert.equal(parsed.model, "qwen3.8-27b");
      assert.equal(parsed.route_tier, "deep");
      assert.equal(parsed.receipt_id, "rcpt_test_123");

      const traversalRes = writeRedactedSpillover(dir, "../escape.json", "{}");
      assert.equal(traversalRes.path, null);
      assert.ok(typeof traversalRes.error === "string" && traversalRes.error.length > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes 200-case deterministic property fuzzing across multi-byte UTF-8, escapes, and diffs", () => {
    const rng = makeRng(0x501c0de);
    const alphabet = [
      "a", "Z", "0", " ", "\n", "\r", "\t", "\"", "\\", "/", "{", "}", "[", "]", ":", ",",
      "\u4E2D", "\u65E5", "\u672C", "\u8A9E", "\u0414", "\u0416", "\u00E9", "e\u0301",
      "\uD83D\uDE80", "\uD83E\uDDE9", "\uD83D\uDD25", "\uD83E\uDDEA",
      "diff --git a/src/a.mjs b/src/a.mjs\n@@ -1,2 +1,2 @@\n+",
      "\u0007", "\u001b",
    ];
    const caps = [1024, 2048, 4096, 8000, 9500];
    const dir = makeTempDir();
    try {
      for (let i = 0; i < 200; i += 1) {
        const targetSize = 100 + Math.floor(rng() * rng() * 249900);
        const maxBytes = caps[i % caps.length];
        const parts = [];
        let approx = 0;
        while (approx < targetSize) {
          const token = alphabet[Math.floor(rng() * alphabet.length)];
          const repeat = 1 + Math.floor(rng() * 8);
          const chunk = token.repeat(repeat);
          parts.push(chunk);
          approx += chunk.length;
        }
        const text = parts.join("");
        const asObject = i % 2 === 0;
        const payload = asObject
          ? {
              ok: i % 3 !== 0,
              code: i % 3 === 0 ? "FUZZ_ERR" : undefined,
              verdict: i % 5 === 0 ? "VERIFIED_WITH_CAVEATS" : undefined,
              receipt_id: `rcpt_${i}`,
              output: text,
              provenance: { backend_used: "llama-server", model_used: "gemma4-26b", tier: "fast", verification_needed: true },
            }
          : text;

        const res = enforceInlinePayloadBudget(payload, {
          maxBytes,
          spillDir: dir,
          toolName: "fusion_delegate",
          redactFn: (s) => s,
          writeSpillFileFn: () => ({ path: path.join(dir, `fuzz-${i}.json`) }),
        });
        const actualBytes = Buffer.byteLength(res.text, "utf8");
        assert.ok(actualBytes <= maxBytes, `case ${i}: ${actualBytes} > ${maxBytes}`);
        if (!asObject && !res.truncated) {
          assert.equal(res.text, text);
          continue;
        }
        const parsed = JSON.parse(res.text);
        if (res.truncated) {
          assert.equal(parsed.truncated_for_inline_cap, true);
          assert.equal(parsed.max_inline_utf8_bytes, maxBytes);
          assert.ok(parsed.original_utf8_bytes > maxBytes);
          assert.match(parsed.full_output_sha256, /^[0-9a-f]{64}$/);
          assert.equal(typeof parsed.preview_text, "string");
          assert.equal(parsed.preview_text.endsWith("\uFFFD"), false, `case ${i}: trailing U+FFFD`);
          assert.equal(parsed.preview_text.includes("\uFFFD"), false, `case ${i}: embedded U+FFFD`);
          if (parsed.preview_text.length > 0) {
            assert.equal(
              isHighSurrogate(parsed.preview_text.charCodeAt(parsed.preview_text.length - 1)),
              false,
              `case ${i}: trailing lone high surrogate`
            );
          }
          assert.equal(hasLoneSurrogate(parsed.preview_text), false, `case ${i}: lone surrogate`);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP server integration for 8,000-byte inline cap", () => {
  it("caps oversized fusion_delegate response, spills redacted output, and validates structuredContent", async () => {
    const dir = makeTempDir("fusion-mcp-cap-");
    const spillDir = path.join(dir, "spillover");
    try {
      const openAiKey = makeSyntheticOpenAiKey();
      const hugeText = `BEGIN ${openAiKey} ${"\u4E2D\uD83D\uDE80abc\\\"".repeat(2000)} END`;
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const server = createMcpServer({
        maxInlineBytes: 8000,
        config: cfg,
        configDir: dir,
        spillDir,
        candidates: makeMockCandidates(),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          probeHardware: async () => ({ platform: "linux", gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
          probeLocalEndpoints: async () => [],
          detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: hugeText,
            usage: { promptTokens: 10, completionTokens: 2000 },
            estimatedCostUsd: 0,
            latencyMs: 12,
          }),
        },
      });

      const reply = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "fusion_delegate", arguments: { task: "Produce large output" } },
        },
        { emit: false }
      );
      assert.equal(reply.result.isError, false);
      const inlineText = reply.result.content[0].text;
      assert.ok(Buffer.byteLength(inlineText, "utf8") <= 8000);
      assert.equal(inlineText.includes(openAiKey), false);

      const parsed = JSON.parse(inlineText);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.truncated_for_inline_cap, true);
      assert.equal(parsed.max_inline_utf8_bytes, 8000);
      assert.ok(parsed.original_utf8_bytes > 8000);
      assert.equal(parsed.provider, "llama-server");
      assert.equal(parsed.model, "gemma4-26b");
      assert.equal(parsed.route_tier, "fast");
      assert.equal(parsed.verification_needed, true);
      assert.ok(typeof parsed.spillover_path === "string" && fs.existsSync(parsed.spillover_path));
      const realSpillDir = fs.realpathSync.native(spillDir);
      const realSpillPath = fs.realpathSync.native(parsed.spillover_path);
      const relSpill = path.relative(realSpillDir, realSpillPath);
      assert.ok(
        relSpill.length > 0 && !relSpill.startsWith("..") && !path.isAbsolute(relSpill),
        `Expected spillover_path "${realSpillPath}" inside "${realSpillDir}"`
      );

      const diskBody = fs.readFileSync(parsed.spillover_path, "utf8");
      assert.equal(diskBody.includes(openAiKey), false);
      assert.equal(
        crypto.createHash("sha256").update(diskBody, "utf8").digest("hex"),
        parsed.full_output_sha256
      );
      assert.deepEqual(validateToolOutput("fusion_delegate", reply.result.structuredContent).errors, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the app the whole answer when the file cannot be written", async () => {
    const dir = makeTempDir("fusion-mcp-cap-fail-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const server = createMcpServer({
        maxInlineBytes: 8000,
        config: cfg,
        configDir: dir,
        spillDir: path.join(dir, "spillover"),
        writeSpillFileFn: () => ({ path: null, error: "ENOSPC: no space left on device" }),
        candidates: makeMockCandidates(),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          probeHardware: async () => ({ platform: "linux", gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
          probeLocalEndpoints: async () => [],
          detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: "y".repeat(12000),
            usage: { promptTokens: 10, completionTokens: 2000 },
            estimatedCostUsd: 0,
            latencyMs: 12,
          }),
        },
      });

      const reply = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "fusion_delegate", arguments: { task: "Produce large output" } },
        },
        { emit: false }
      );
      assert.equal(reply.result.isError, false);
      const parsed = JSON.parse(reply.result.content[0].text);
      assert.equal(parsed.output, "y".repeat(12000));
      assert.equal(reply.result.structuredContent.output, parsed.output);
      assert.equal(parsed.spillover_write_error, "ENOSPC: no space left on device");
      assert.equal("spillover_path" in reply.result.structuredContent, false);
      assert.deepEqual(validateToolOutput("fusion_delegate", reply.result.structuredContent).errors, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spills oversized claimcheck response <= 8000 B while keeping unmodified verifiable proof_receipt", async () => {
    const dir = makeTempDir("fusion-claimcheck-spill-");
    const hmacSecret = "claimcheck-spill-hmac-secret-0123456789";
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      let callCount = 0;
      const server = createMcpServer({
        maxInlineBytes: 8000,
        config: cfg,
        env: { FUSION_RECEIPT_HMAC_SECRET: hmacSecret },
        spillDir: dir,
        candidates: makeMockCandidates(),
        send: () => {},
        deps: {
          probeHardware: async () => ({ platform: "linux", gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
          probeLocalEndpoints: async () => [],
          detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
          callLlm: async (req) => {
            callCount += 1;
            if (callCount === 1) {
              return {
                ok: true,
                model: req.model,
                text: `Plain translation: ${"valid rule detail ".repeat(650)}`,
                usage: { promptTokens: 20, completionTokens: 2000 },
                estimatedCostUsd: 0,
                latencyMs: 10,
              };
            }
            return {
              ok: true,
              model: req.model,
              text: JSON.stringify({
                verdict: "CONFIRMED",
                defect_class: "NONE",
                discrepancy: "",
              }),
              usage: { promptTokens: 30, completionTokens: 25 },
              estimatedCostUsd: 0,
              latencyMs: 10,
            };
          },
        },
      });

      const reply = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "fusion_critique",
            arguments: {
              mode: "claimcheck",
              content: "post: status == 200 iff amount <= cap",
              requirement_text: "Return 200 iff amount <= cap.",
              target: "local",
            },
          },
        },
        { emit: false }
      );

      assert.equal(reply.result.isError, false);
      const inlineText = reply.result.content[0].text;
      assert.ok(Buffer.byteLength(inlineText, "utf8") <= 8000);
      const parsed = JSON.parse(inlineText);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.mode, "claimcheck");
      assert.equal(parsed.verdict, "VERIFIED");
      assert.equal(parsed.agreement, "single");
      assert.equal(parsed.truncated_for_inline_cap, true);
      assert.match(parsed.full_output_sha256, /^[0-9a-f]{64}$/);
      assert.ok(parsed.spillover_file_path);
      assert.equal(parsed.spillover_file_path, parsed.spillover_path);
      assert.equal(fs.existsSync(parsed.spillover_file_path), true);
      assert.equal(parsed.provenance.verification_needed, true);
      assert.deepEqual(verifyProofReceipt(parsed.proof_receipt, { hmacSecret }), {
        ok: true,
        reason: null,
      });
      assert.deepEqual(
        verifyProofReceipt(reply.result.structuredContent.proof_receipt, { hmacSecret }),
        { ok: true, reason: null }
      );
      assert.deepEqual(
        validateToolOutput("fusion_critique", reply.result.structuredContent).errors,
        []
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spills oversized standard fusion_critique and fusion_fanout responses <= 8000 B", async () => {
    const dir = makeTempDir("fusion-multi-spill-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const server = createMcpServer({
        maxInlineBytes: 8000,
        config: cfg,
        spillDir: dir,
        candidates: makeMockCandidates(),
        send: () => {},
        deps: {
          probeHardware: async () => ({ platform: "linux", gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
          probeLocalEndpoints: async () => [],
          detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text:
              req.responseFormat === "json"
                ? JSON.stringify({
                    verdict: "VERIFIED_WITH_CAVEATS",
                    summary: `Summary ${"detail ".repeat(1400)}`,
                    findings: [],
                  })
                : `Item output ${"segment ".repeat(900)}`,
            usage: { promptTokens: 20, completionTokens: 2000 },
            estimatedCostUsd: 0,
            latencyMs: 5,
          }),
        },
      });

      const critReply = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "fusion_critique",
            arguments: { content: "export const a = 1;", target: "local" },
          },
        },
        { emit: false }
      );
      assert.equal(critReply.result.isError, false);
      const critText = critReply.result.content[0].text;
      assert.ok(Buffer.byteLength(critText, "utf8") <= 8000);
      const critParsed = JSON.parse(critText);
      assert.equal(critParsed.verdict, "VERIFIED_WITH_CAVEATS");
      assert.equal(critParsed.agreement, "single");
      assert.equal(critParsed.truncated_for_inline_cap, true);
      assert.ok(critParsed.spillover_file_path);
      assert.deepEqual(
        validateToolOutput("fusion_critique", critReply.result.structuredContent).errors,
        []
      );

      const fanReply = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: {
            name: "fusion_fanout",
            arguments: {
              mode: "delegate",
              items: [
                { id: "i1", task: "First" },
                { id: "i2", task: "Second" },
              ],
            },
          },
        },
        { emit: false }
      );
      assert.equal(fanReply.result.isError, false);
      const fanText = fanReply.result.content[0].text;
      assert.ok(Buffer.byteLength(fanText, "utf8") <= 8000);
      const fanParsed = JSON.parse(fanText);
      assert.equal(fanParsed.truncated_for_inline_cap, true);
      assert.ok(fanParsed.spillover_file_path);
      assert.deepEqual(
        validateToolOutput("fusion_fanout", fanReply.result.structuredContent).errors,
        []
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("long answers", () => {
  const PASSWORD = ["Summer", "2026", "!x"].join("");
  // A long Kubernetes file: a name and its value stand on two lines, so the rules need real line breaks.
  const KUBERNETES = [
    "apiVersion: v1",
    "kind: Deployment",
    ...Array.from({ length: 400 }, (_, i) => `# line ${i} of a long answer`),
    "env:",
    "  - name: DB_PASSWORD",
    `    value: ${PASSWORD}`,
    "passwords:",
    `  - ${PASSWORD}`,
    "headers: |",
    `  Cookie: session=${PASSWORD}; theme=dark`,
  ].join("\n");

  function makeServer(dir, { text = KUBERNETES, config = {}, ...options } = {}) {
    return createMcpServer({
      config: validateConfig({ active_preset: "local-only", ...config }).config,
      repoRoot: dir,
      pathGuardOptions: { baseDir: dir, allowedRoots: [dir] },
      spillDir: path.join(dir, "spillover"),
      candidates: makeMockCandidates(),
      hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
      send: () => {},
      deps: { callLlm: async (req) => ({ ok: true, model: req.model, text: typeof text === "function" ? text() : text, usage: {} }) },
      ...options,
    });
  }
  const call = async (server, args = {}, clientInfo, name = "fusion_delegate") => {
    const reply = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: name === "fusion_delegate" ? { task: "Rewrite the file", ...args } : args,
          ...(clientInfo ? { _meta: { "modelcontextprotocol/clientInfo": clientInfo } } : {}),
        },
      },
      { emit: false }
    );
    return { reply, answer: JSON.parse(reply.result.content[0].text) };
  };
  const withDir = (run) => async () => {
    const dir = makeTempDir("fusion-long-");
    try {
      await run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const ANTIGRAVITY = { name: "antigravity-client", version: "1.0" };

  it("reach an ordinary app whole, with the secrets hidden", withDir(async (dir) => {
    const { reply, answer } = await call(makeServer(dir), {}, { name: "claude-code", version: "1.0" });
    assert.ok(answer.output.length > 8000);
    assert.ok(!JSON.stringify(reply).includes(PASSWORD));
    assert.equal("truncated_for_inline_cap" in answer, false);
    assert.equal(fs.existsSync(path.join(dir, "spillover")), false);
  }));

  it("are cut for Antigravity: the file has line breaks and no secret, and the session can go on", withDir(async (dir) => {
    const { reply, answer } = await call(makeServer(dir), {}, ANTIGRAVITY);
    assert.ok(Buffer.byteLength(reply.result.content[0].text, "utf8") <= 8000);
    assert.equal(answer.truncated_for_inline_cap, true);
    assert.equal(typeof answer.continuation_id, "string");
    const saved = fs.readFileSync(answer.spillover_path, "utf8");
    assert.ok(!saved.includes(PASSWORD) && !JSON.stringify(reply).includes(PASSWORD));
    assert.ok(saved.split("\n").includes("# line 399 of a long answer"));
  }));

  it("follow the user's own limit, and 0 turns it off", withDir(async (dir) => {
    const limited = await call(makeServer(dir, { config: { max_inline_reply_bytes: 2048 } }));
    assert.ok(Buffer.byteLength(limited.reply.result.content[0].text, "utf8") <= 2048);
    const whole = await call(makeServer(dir, { config: { max_inline_reply_bytes: 0 } }), {}, ANTIGRAVITY);
    assert.ok(whole.answer.output.length > 8000);
    assert.equal(inlineReplyLimit({}, null), 0);
    for (const bad of [100, 9501, 2048.5, "2048", -1]) {
      assert.ok(validateConfig({ active_preset: "local-only", max_inline_reply_bytes: bad }).errors.length > 0, String(bad));
    }
  }));

  it("keep the path and the receipt, or go out whole when a small limit has no room for both", withDir(async (dir) => {
    const proof_receipt = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`field_${i}`, "a".repeat(64)]));
    for (const maxBytes of [1024, 1500, 2048, 8000]) {
      const { text, truncated } = enforceInlinePayloadBudget(
        { ok: true, output: "y".repeat(20_000), proof_receipt },
        { maxBytes, spillDir: dir, toolName: "fusion_critique", redactFn: (s) => s }
      );
      const answer = JSON.parse(text);
      assert.deepEqual(answer.proof_receipt, proof_receipt);
      assert.ok(truncated ? fs.existsSync(answer.spillover_path) : answer.output.length === 20_000, String(maxBytes));
    }
  }));

  it("a repeated id does not bring back a failed, empty or outdated answer", withDir(async (dir) => {
    const file = path.join(dir, "note.md");
    fs.writeFileSync(file, "one\n");
    let calls = 0;
    let next = "first";
    const server = makeServer(dir, { text: () => ((calls += 1), next) });
    const ask = (id) => call(server, { file_paths: ["note.md"], client_request_id: id });

    assert.equal((await ask("a")).answer.output, "first");
    next = "second";
    assert.equal((await ask("a")).answer.output, "first");
    assert.equal(calls, 1);
    fs.writeFileSync(file, "two\n");
    assert.equal((await ask("a")).answer.output, "second");
    assert.equal(calls, 2);

    next = "   ";
    await ask("b");
    next = "third";
    assert.equal((await ask("b")).answer.output, "third");

    const missing = { task: "Read it", file_paths: ["later.md"], client_request_id: "c" };
    assert.equal((await call(server, missing)).reply.result.isError, true);
    fs.writeFileSync(path.join(dir, "later.md"), "now here\n");
    assert.equal((await call(server, missing)).answer.output, "third");
  }));

  const REVIEW = JSON.stringify({ verdict: "VERIFIED", summary: "Looks right.", findings: [] });
  const JUDGE = JSON.stringify({ verdict: "CONFIRMED", defect_class: "NONE", discrepancy: "" });
  for (const [name, tool, args, good] of [
    ["critique", "fusion_critique", { content: "const a = 1;" }, REVIEW],
    ["ClaimCheck", "fusion_critique", { mode: "claimcheck", content: "a > 0", requirement_text: "a is positive" }, JUDGE],
    ["critique fan-out", "fusion_fanout", { mode: "critique", items: [{ id: "x", content: "const a = 1;", lens: "correctness" }] }, REVIEW],
  ]) {
    it(`a repeated ${name} runs again after an empty or unreadable answer`, withDir(async (dir) => {
      let text;
      let calls = 0;
      const server = makeServer(dir, { text: () => ((calls += 1), text) });
      for (const bad of ["", "not json"]) {
        const ask = () => call(server, { ...args, client_request_id: `id-${bad.length}` }, null, tool);
        const failed = ({ answer }) => (answer.items ? answer.items[0] : answer).parse_failed;
        text = bad;
        assert.equal(failed(await ask()), true);
        text = good;
        const again = await ask();
        assert.equal(failed(again), undefined);
        assert.equal("idempotent_replay" in again.answer, false);
        const before = calls;
        assert.equal((await ask()).answer.idempotent_replay !== undefined, true);
        assert.equal(calls, before);
      }
    }));
  }

  it("a repeated fan-out runs again when an item failed", withDir(async (dir) => {
    let fail = true;
    const server = makeServer(dir, {
      text: () => {
        if (fail) throw new Error("the model is down");
        return "fine";
      },
    });
    const ask = () => call(server, { items: [{ id: "x", task: "one" }], client_request_id: "f" }, null, "fusion_fanout");
    await ask();
    fail = false;
    assert.equal((await ask()).answer.items[0].output, "fine");
  }));

  it("long runs of blank lines, spaces and open blocks take no noticeable time", withDir(async (dir) => {
    const fillers = [
      (size) => `x${"\n".repeat(size)}`,
      (size) => `import ${" ".repeat(size)}`,
      (size) => `all${"\n".repeat(size)}`,
      (size) => `\`\`\`${"\n".repeat(size)}`,
      (size) => "at\n".repeat(size / 3),
    ];
    let answer = "ok";
    const server = makeServer(dir, { text: () => answer });
    for (const build of fillers) {
      for (const [name, args] of [
        ["fusion_delegate", { task: "x", tier: "auto" }],
        ["fusion_critique", {}],
        ["fusion_critique", { mode: "claimcheck", requirement_text: "Must hold." }],
      ]) {
        const run = async (text) => {
          assert.equal((await call(server, { ...args, content: text }, null, name)).reply.result.isError, false);
          answer = text;
          await call(server, name === "fusion_delegate" ? {} : { ...args, content: "a" }, null, name);
          answer = "ok";
        };
        const label = `${args.mode ?? name} with ${JSON.stringify(build(8))}`;
        await assertEvenGrowth(run, build, 200_000, label);
        const [hard, usual] = [build(200_000), codeText(200_000)];
        await assertCostNear(() => run(hard), () => run(usual), 20, label);
        // A tool that is slow on every long text. This takes about 40 ms on a fast laptop.
        if (build === fillers[0]) await assertUnder(4000, () => run(usual), args.mode ?? name);
      }
    }
  }));
});

describe("saved answers", () => {
  it("are deleted after 7 days, and nothing else in the folder is", () => {
    const dir = makeTempDir("fusion-old-");
    try {
      const id = "0123456789abcdef";
      const days = { [`fusion_delegate-${id}.txt`]: 8, [`fusion_delegate-${id}.txt.bak`]: 8, [`fusion_critique-${id}.txt`]: 6, "my-notes.txt": 30 };
      for (const [name, age] of Object.entries(days)) {
        const when = new Date(Date.now() - age * 24 * 60 * 60 * 1000);
        fs.writeFileSync(path.join(dir, name), "x");
        fs.utimesSync(path.join(dir, name), when, when);
      }
      deleteOldSpillFiles(dir);
      assert.deepEqual(fs.readdirSync(dir).sort(), [`fusion_critique-${id}.txt`, "my-notes.txt"]);
      deleteOldSpillFiles(path.join(dir, "missing"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
