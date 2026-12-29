import crypto from "node:crypto";

const HEX64_RE = /^[0-9a-f]{64}$/;

function canonicalizeJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function createProofReceipt({
  gitHead,
  specPath,
  specSha256,
  diffSha256,
  surfaceA = "NOT_RUN",
  surfaceB = "NOT_RUN",
  surfaceC = "PENDING",
  claimCheckVerdict = "NOT_RUN",
  informalizerModelId = "",
  criticModelId = "",
  humanFidelitySignoff = "PENDING_HUMAN",
  hmacSecret = "",
}) {
  if (typeof gitHead !== "string" || !gitHead.trim()) {
    throw new Error("createProofReceipt requires non-empty gitHead");
  }
  if (typeof specPath !== "string" || !specPath.trim()) {
    throw new Error("createProofReceipt requires non-empty specPath");
  }
  if (typeof specSha256 !== "string" || !HEX64_RE.test(specSha256)) {
    throw new Error("createProofReceipt requires 64-hex specSha256");
  }
  if (typeof diffSha256 !== "string" || !HEX64_RE.test(diffSha256)) {
    throw new Error("createProofReceipt requires 64-hex diffSha256");
  }

  const body = {
    schema_version: "vericoding-receipt.v1",
    timestamp_utc: new Date().toISOString(),
    git_head: gitHead.trim(),
    spec_path: specPath.trim(),
    spec_sha256: specSha256,
    diff_sha256: diffSha256,
    surfaces: {
      surface_a_acceptance: surfaceA,
      surface_b_binding: surfaceB,
      surface_c_mutation_discrimination: surfaceC,
      claimcheck_backtranslation: claimCheckVerdict,
      human_fidelity_signoff: humanFidelitySignoff,
    },
    models: {
      informalizer: informalizerModelId,
      judge: criticModelId,
    },
  };
  const canonical = canonicalizeJson(body);
  const digest = hmacSecret
    ? crypto.createHmac("sha256", hmacSecret).update(canonical, "utf8").digest("hex")
    : crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  return {
    ...body,
    integrity_mode: hmacSecret ? "hmac-sha256" : "sha256",
    integrity_digest: digest,
  };
}

export function verifyProofReceipt(receipt, { hmacSecret = "" } = {}) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { ok: false, reason: "RECEIPT_NOT_OBJECT" };
  }
  if (receipt.schema_version !== "vericoding-receipt.v1") {
    return { ok: false, reason: "INVALID_SCHEMA_VERSION" };
  }
  if (typeof receipt.git_head !== "string" || !receipt.git_head.trim()) {
    return { ok: false, reason: "MISSING_GIT_HEAD" };
  }
  if (typeof receipt.spec_path !== "string" || !receipt.spec_path.trim()) {
    return { ok: false, reason: "MISSING_SPEC_PATH" };
  }
  if (typeof receipt.spec_sha256 !== "string" || !HEX64_RE.test(receipt.spec_sha256)) {
    return { ok: false, reason: "INVALID_SPEC_SHA256" };
  }
  if (typeof receipt.diff_sha256 !== "string" || !HEX64_RE.test(receipt.diff_sha256)) {
    return { ok: false, reason: "INVALID_DIFF_SHA256" };
  }
  const { integrity_mode: mode, integrity_digest: given, ...body } = receipt;
  if (typeof given !== "string" || !HEX64_RE.test(given)) {
    return { ok: false, reason: "INVALID_DIGEST_FORMAT" };
  }
  if (hmacSecret && mode !== "hmac-sha256") {
    return { ok: false, reason: "HMAC_MODE_REQUIRED" };
  }
  const canonical = canonicalizeJson(body);
  let expected = "";
  if (mode === "hmac-sha256") {
    if (!hmacSecret) {
      return { ok: false, reason: "HMAC_SECRET_REQUIRED" };
    }
    expected = crypto.createHmac("sha256", hmacSecret).update(canonical, "utf8").digest("hex");
  } else if (mode === "sha256") {
    expected = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  } else {
    return { ok: false, reason: "UNSUPPORTED_INTEGRITY_MODE" };
  }
  const ok = crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(given, "hex"));
  return ok ? { ok: true, reason: null } : { ok: false, reason: "DIGEST_MISMATCH" };
}
