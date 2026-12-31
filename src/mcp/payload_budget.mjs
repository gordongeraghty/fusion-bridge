import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicWithBackup } from "../cli/atomic_write.mjs";
import { validateLocalFilePath } from "../safety/path_guard.mjs";

export const MAX_INLINE_MCP_BYTES = 8000;
export const SPILL_FILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How many bytes of a reply this app gets in one piece, or 0 for no limit. Antigravity saves a tool reply
 * above about 10 KB to a file of its own. Other apps get the whole answer unless the user sets a limit.
 * @param {{ max_inline_reply_bytes?: number | null }} config
 * @param {{ name?: string, title?: string } | null} clientInfo
 */
export function inlineReplyLimit(config, clientInfo) {
  const configured = config?.max_inline_reply_bytes;
  if (Number.isInteger(configured)) {
    return configured;
  }
  return /antigravity/i.test(`${clientInfo?.name ?? ""} ${clientInfo?.title ?? ""}`) ? MAX_INLINE_MCP_BYTES : 0;
}

/**
 * The saved form of a long answer: the fields as indented JSON, and each long text below it with its own
 * line breaks. As one line of JSON, many tools would cut it.
 * @param {string} serialized
 * @returns {string}
 */
export function formatSpillBody(serialized) {
  let parsed;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return serialized;
  }
  const texts = [];
  const fields = JSON.stringify(
    parsed,
    (key, value) => {
      if (typeof value !== "string" || value.length < 500) return value;
      texts.push(`===== text ${texts.length + 1}: ${key || "value"} =====\n${value}`);
      return `[text ${texts.length} below]`;
    },
    2
  );
  return `${[fields, ...texts].join("\n\n")}\n`;
}

function sanitizeToolName(toolName) {
  const raw = typeof toolName === "string" && toolName.trim().length > 0 ? toolName.trim() : "tool";
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  return cleaned || "tool";
}

function clampCodepointIndex(str, idx) {
  let end = Math.max(0, Math.min(idx, str.length));
  while (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
      continue;
    }
    break;
  }
  return end;
}

/**
 * Slices a string to at most maxBytes UTF-8 bytes without splitting multi-byte
 * characters or UTF-16 surrogate pairs, and without emitting lone surrogates.
 * @param {string} str
 * @param {number} maxBytes
 * @returns {string}
 */
export function utf8SafeSlice(str, maxBytes) {
  if (typeof str !== "string" || maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(str, "utf8") <= maxBytes) {
    return str;
  }
  let usedBytes = 0;
  let endIdx = 0;
  while (endIdx < str.length) {
    const code = str.codePointAt(endIdx);
    if (code === undefined || (code >= 0xd800 && code <= 0xdfff)) {
      break;
    }
    const charLen = code > 0xffff ? 2 : 1;
    let charBytes = 1;
    if (code >= 0x80 && code <= 0x7ff) charBytes = 2;
    else if (code >= 0x800 && code <= 0xffff) charBytes = 3;
    else if (code >= 0x10000) charBytes = 4;

    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    usedBytes += charBytes;
    endIdx += charLen;
  }
  return str.slice(0, endIdx);
}

/**
 * Deletes saved answers older than 7 days. Only files with the name form that Fusion Bridge gives them.
 * @param {string} spillDir
 */
export function deleteOldSpillFiles(spillDir) {
  let names;
  try {
    names = fs.readdirSync(spillDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!/^[A-Za-z0-9_-]+-[0-9a-f]{16}\.txt(?:\.bak)?$/.test(name)) continue;
    const file = path.join(spillDir, name);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && Date.now() - stat.mtimeMs > SPILL_FILE_MAX_AGE_MS) fs.unlinkSync(file);
    } catch {
      // In use, or another run deleted it first. The next start or save tries again.
    }
  }
}

/**
 * Validates the target path inside spillDir and atomically writes redacted spillover content.
 * Returns { path: null, error } on validation or disk failure instead of throwing.
 * @param {string} spillDir
 * @param {string} fileName
 * @param {string} body
 * @returns {{ path: string | null, error?: string }}
 */
export function writeRedactedSpillover(spillDir, fileName, body) {
  try {
    if (typeof spillDir !== "string" || spillDir.trim().length === 0) {
      return { path: null, error: "Spillover directory must be a non-empty string." };
    }
    if (typeof fileName !== "string" || fileName.trim().length === 0) {
      return { path: null, error: "Spillover file name must be a non-empty string." };
    }
    const absDir = path.resolve(spillDir);
    const candidate = path.join(absDir, fileName);
    const check = validateLocalFilePath(candidate, {
      allowedRoots: [absDir],
      baseDir: absDir,
      mustExist: false,
    });
    if (!check.ok || !check.resolvedPath) {
      return { path: null, error: check.reason || "Spillover path failed validation." };
    }
    // Answers can quote private code, so other users of the computer may not open the folder.
    fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
    writeFileAtomicWithBackup(check.resolvedPath, body, { encoding: "utf8" });
    deleteOldSpillFiles(absDir);
    return { path: check.resolvedPath };
  } catch (err) {
    return {
      path: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function sanitizeControlPrimitive(value, redactFn, maxBytes = 160) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    return utf8SafeSlice(String(redactFn(value)), maxBytes);
  }
  return undefined;
}

function buildControlEnvelope(rawPayload, meta, redactFn) {
  const isObj = rawPayload !== null && typeof rawPayload === "object" && !Array.isArray(rawPayload);
  const src = isObj ? rawPayload : {};
  const srcProv =
    src.provenance && typeof src.provenance === "object" && !Array.isArray(src.provenance)
      ? src.provenance
      : null;

  const rawErrorCode = src.error_code !== undefined ? src.error_code : src.code;
  const rawVerificationNeeded =
    src.verification_needed !== undefined ? src.verification_needed : srcProv?.verification_needed;
  const rawProvider = src.provider !== undefined ? src.provider : srcProv?.backend_used;
  const rawModel = src.model !== undefined ? src.model : srcProv?.model_used;
  const rawRouteTier = src.route_tier !== undefined ? src.route_tier : srcProv?.tier;

  const safeErrorCode = sanitizeControlPrimitive(rawErrorCode, redactFn);
  const safeCode = sanitizeControlPrimitive(src.code, redactFn);
  const safeMode = sanitizeControlPrimitive(src.mode, redactFn, 64);
  const safeVerdict = sanitizeControlPrimitive(src.verdict, redactFn);
  const safeAgreement = sanitizeControlPrimitive(src.agreement, redactFn, 64);
  const safeProvider = sanitizeControlPrimitive(rawProvider, redactFn);
  const safeModel = sanitizeControlPrimitive(rawModel, redactFn);
  const safeRouteTier = sanitizeControlPrimitive(rawRouteTier, redactFn);
  const safeContinuationId = sanitizeControlPrimitive(src.continuation_id, redactFn);
  const safeReceiptId = sanitizeControlPrimitive(src.receipt_id, redactFn);
  const safeIdempotentReplay =
    typeof src.idempotent_replay === "string"
      ? sanitizeControlPrimitive(src.idempotent_replay, redactFn, 64)
      : undefined;
  const safeSpillError = meta.spillError
    ? utf8SafeSlice(String(redactFn(String(meta.spillError))), 240)
    : null;

  const safeProvenance = {
    ...(typeof srcProv?.schema_version === "number" && Number.isFinite(srcProv.schema_version)
      ? { schema_version: srcProv.schema_version }
      : {}),
    backend_used:
      typeof safeProvider === "string" && safeProvider.length > 0
        ? utf8SafeSlice(safeProvider, 128)
        : "unknown",
    ...(typeof srcProv?.model_used === "string" && srcProv.model_used.length > 0
      ? { model_used: utf8SafeSlice(String(redactFn(srcProv.model_used)), 160) }
      : {}),
    ...(typeof srcProv?.locality === "string" && srcProv.locality.length > 0
      ? { locality: utf8SafeSlice(String(redactFn(srcProv.locality)), 32) }
      : {}),
    tier:
      typeof safeRouteTier === "string" && safeRouteTier.length > 0
        ? utf8SafeSlice(safeRouteTier, 64)
        : "fast",
    ...(typeof srcProv?.escalated === "boolean" ? { escalated: srcProv.escalated } : {}),
    ...(typeof srcProv?.redactions_applied === "number" && Number.isFinite(srcProv.redactions_applied)
      ? { redactions_applied: srcProv.redactions_applied }
      : {}),
    ...(typeof srcProv?.secret_detected === "boolean" ? { secret_detected: srcProv.secret_detected } : {}),
    ...(typeof srcProv?.estimated_cost_usd === "number" && Number.isFinite(srcProv.estimated_cost_usd)
      ? { estimated_cost_usd: srcProv.estimated_cost_usd }
      : {}),
    ...(typeof srcProv?.latency_ms === "number" && Number.isFinite(srcProv.latency_ms)
      ? { latency_ms: srcProv.latency_ms }
      : {}),
    ...(typeof srcProv?.routing_reason === "string" && srcProv.routing_reason.length > 0
      ? { routing_reason: utf8SafeSlice(String(redactFn(srcProv.routing_reason)), 160) }
      : {}),
    verification_needed: true,
  };

  // Preserve proof_receipt completely unmodified so verifyProofReceipt() passes inline.
  const hasProofReceipt =
    src.proof_receipt !== null &&
    typeof src.proof_receipt === "object" &&
    !Array.isArray(src.proof_receipt);
  const clonedProofReceipt = hasProofReceipt
    ? JSON.parse(JSON.stringify(src.proof_receipt))
    : undefined;

  return {
    ...(typeof src.ok === "boolean" ? { ok: src.ok } : {}),
    ...(typeof src.isError === "boolean" ? { isError: src.isError } : {}),
    ...(safeMode !== undefined ? { mode: safeMode } : {}),
    ...(safeVerdict !== undefined ? { verdict: safeVerdict } : {}),
    ...(safeAgreement !== undefined ? { agreement: safeAgreement } : {}),
    ...(safeErrorCode !== undefined ? { error_code: safeErrorCode } : {}),
    ...(safeCode !== undefined ? { code: safeCode } : {}),
    ...(typeof rawVerificationNeeded === "boolean" ? { verification_needed: rawVerificationNeeded } : {}),
    ...(safeProvider !== undefined ? { provider: safeProvider } : {}),
    ...(safeModel !== undefined ? { model: safeModel } : {}),
    ...(safeRouteTier !== undefined ? { route_tier: safeRouteTier } : {}),
    ...(safeContinuationId !== undefined ? { continuation_id: safeContinuationId } : {}),
    ...(safeReceiptId !== undefined ? { receipt_id: safeReceiptId } : {}),
    ...(safeIdempotentReplay !== undefined ? { idempotent_replay: safeIdempotentReplay } : {}),
    ...(clonedProofReceipt !== undefined ? { proof_receipt: clonedProofReceipt } : {}),
    truncated_for_inline_cap: true,
    max_inline_utf8_bytes: meta.maxBytes,
    original_utf8_bytes: meta.originalBytes,
    full_output_sha256: meta.sha256,
    spillover_file_path: meta.spillPath,
    spillover_path: meta.spillPath,
    ...(safeSpillError ? { spillover_write_error: safeSpillError } : {}),
    preview_text: "",
    provenance: safeProvenance,
  };
}

function shrinkEnvelopeToFit(envelope, maxBytes) {
  envelope.preview_text = "";
  let text = JSON.stringify(envelope);
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }

  const droppable = [
    "spillover_write_error",
    "receipt_id",
    "model",
    "provider",
    "code",
    "error_code",
  ];
  for (const key of droppable) {
    if (key in envelope) {
      delete envelope[key];
      text = JSON.stringify(envelope);
      if (Buffer.byteLength(text, "utf8") <= maxBytes) {
        return text;
      }
    }
  }

  if (envelope.provenance && typeof envelope.provenance === "object") {
    envelope.provenance = {
      backend_used:
        typeof envelope.provenance.backend_used === "string"
          ? envelope.provenance.backend_used
          : "unknown",
      tier:
        typeof envelope.provenance.tier === "string"
          ? envelope.provenance.tier
          : "fast",
      verification_needed: true,
    };
    text = JSON.stringify(envelope);
    if (Buffer.byteLength(text, "utf8") <= maxBytes) {
      return text;
    }
  }

  for (const key of ["agreement", "mode", "verdict"]) {
    if (key in envelope) {
      delete envelope[key];
      text = JSON.stringify(envelope);
      if (Buffer.byteLength(text, "utf8") <= maxBytes) {
        return text;
      }
    }
  }

  if (envelope.spillover_path !== null || envelope.spillover_file_path !== null) {
    envelope.spillover_path = null;
    envelope.spillover_file_path = null;
    envelope.spillover_write_error = "path_exceeds_inline_budget";
    text = JSON.stringify(envelope);
    if (Buffer.byteLength(text, "utf8") <= maxBytes) {
      return text;
    }
    delete envelope.spillover_write_error;
    text = JSON.stringify(envelope);
    if (Buffer.byteLength(text, "utf8") <= maxBytes) {
      return text;
    }
  }

  // Last resort only if proof_receipt itself exceeds the entire inline byte budget.
  if ("proof_receipt" in envelope) {
    delete envelope.proof_receipt;
    text = JSON.stringify(envelope);
  }
  return text;
}

/**
 * Enforces an inline UTF-8 byte budget on serialized MCP tool outputs.
 * Redacts content before measuring or spilling, passes small payloads through with
 * zero disk writes, and returns a compact valid JSON envelope when spilling. When the file
 * cannot be written, the whole answer is returned: a preview alone would lose the rest.
 * @param {object | string} rawPayload
 * @param {{
 *   maxBytes?: number,
 *   spillDir: string,
 *   toolName?: string,
 *   redactFn: (s: string) => string,
 *   writeSpillFileFn?: (dir: string, name: string, body: string) => { path: string | null, error?: string }
 * }} options
 * @returns {{ text: string, truncated: boolean, originalBytes: number, sha256: string | null, spillPath: string | null }}
 */
export function enforceInlinePayloadBudget(rawPayload, options = {}) {
  const maxBytes = options.maxBytes === undefined ? MAX_INLINE_MCP_BYTES : options.maxBytes;
  if (maxBytes !== Infinity && (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 9500)) {
    throw new RangeError("maxBytes must be an integer between 1024 and 9500, or Infinity for no limit.");
  }
  const redactFn = options.redactFn;
  if (typeof redactFn !== "function") {
    throw new TypeError("redactFn must be a function.");
  }

  const rawStr = typeof rawPayload === "string" ? rawPayload : JSON.stringify(rawPayload);
  const serialized = String(redactFn(rawStr));
  const originalBytes = Buffer.byteLength(serialized, "utf8");

  if (originalBytes <= maxBytes) {
    return {
      text: serialized,
      truncated: false,
      originalBytes,
      sha256: null,
      spillPath: null,
    };
  }

  const body = formatSpillBody(serialized);
  const sha256 = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  const fileName = `${sanitizeToolName(options.toolName)}-${sha256.slice(0, 16)}.txt`;
  const writer =
    typeof options.writeSpillFileFn === "function"
      ? options.writeSpillFileFn
      : writeRedactedSpillover;

  let spillPath = null;
  let spillError = null;
  try {
    const result = writer(options.spillDir, fileName, body);
    if (result && typeof result.path === "string" && result.path.length > 0) {
      spillPath = result.path;
    } else if (result && typeof result.error === "string" && result.error.length > 0) {
      spillError = result.error;
    } else {
      spillError = "Spillover write returned no path.";
    }
  } catch (err) {
    spillPath = null;
    spillError = err instanceof Error ? err.message : String(err);
  }

  if (spillPath === null) {
    let whole = serialized;
    try {
      const note = utf8SafeSlice(String(redactFn(String(spillError))), 240);
      whole = JSON.stringify({ ...JSON.parse(serialized), spillover_write_error: note });
    } catch {
      // Not a JSON object: the answer goes out as it is.
    }
    return { text: whole, truncated: false, originalBytes, sha256: null, spillPath: null };
  }

  const envelope = buildControlEnvelope(
    rawPayload,
    { maxBytes, originalBytes, sha256, spillPath, spillError },
    redactFn
  );

  let lo = 0;
  let hi = Math.min(serialized.length, maxBytes);
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const end = clampCodepointIndex(serialized, mid);
    const slice = serialized.slice(0, end);
    envelope.preview_text = slice;
    const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    if (bytes <= maxBytes) {
      best = slice;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  while (
    best.length > 0 &&
    (best.endsWith("\uFFFD") ||
      (best.charCodeAt(best.length - 1) >= 0xd800 && best.charCodeAt(best.length - 1) <= 0xdbff))
  ) {
    best = best.slice(0, -1);
  }
  envelope.preview_text = best;

  let text = JSON.stringify(envelope);
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    const hadReceipt = "proof_receipt" in envelope;
    text = shrinkEnvelopeToFit(envelope, maxBytes);
    if (envelope.spillover_path === null || (hadReceipt && !("proof_receipt" in envelope))) {
      // Too little room for the path or the receipt. Without them the answer is lost, so it goes out whole.
      return { text: serialized, truncated: false, originalBytes, sha256: null, spillPath: null };
    }
  }
  JSON.parse(text);

  return {
    text,
    truncated: true,
    originalBytes,
    sha256,
    spillPath: envelope.spillover_path,
  };
}
