import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "./find_program.mjs";
import { loadGuardedFilePaths } from "./path_guard.mjs";
import { loadedFilePaths } from "./project_scope.mjs";

const THINK_RE = /<(?:think|thinking|reasoning|scratchpad)>[\s\S]*?(?:<\/(?:think|thinking|reasoning|scratchpad)>|$)/gi;
const PLAN_BLOCK_RE = /<plan>[\s\S]*?(?:<\/plan>|$)/gi;
const AUTHOR_LINE_RE = /^[ \t]*(?:author[_ \t]+plan|rationale|author[_ \t]+notes?)[ \t]*:.*$/gim;
const PASS_BANNER_RE =
  /\b(all\s+(?:\d+\s*)?tests?\s+passed|automated\s+test\s+suite\s*:\s*pass\w*|build\s+succeeded|0\s+errors?,\s*0\s+warnings?|exit\s+code\s*:\s*0)\b/gi;
const IDENTITY_HEADER_RE =
  /\b(generated\s+by|authored\s+by|model\s*:)\s*(claude[-\w.]*|gpt[-\w.]*|gemini[-\w.]*|qwen[-\w.]*|gemma[-\w.]*|muse[-\w.]*|llama[-\w.]*|deepseek[-\w.]*|mistral[-\w.]*|o[134][-\w.]*)/gi;

const STRIPPED_PAYLOAD_KEYS = new Set([
  "author_plan",
  "authorplan",
  "rationale",
  "thinking",
  "think",
  "model_identity",
  "test_banner",
]);

export const CLAIMCHECK_VERDICTS = Object.freeze(["CONFIRMED", "DISPUTED"]);
export const CLAIMCHECK_DEFECT_CLASSES = Object.freeze([
  "NONE",
  "POSTCONDITION_TOO_WEAK",
  "GREEN_BOUGHT_BY_REFUSAL",
  "OVER_CONSTRAINED_INPUT",
  "UNBOUND_OUTPUT",
]);

export function sha256Buffer(buf) {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ""), "utf8");
  return crypto.createHash("sha256").update(input).digest("hex");
}

function normalizeLfBuffer(buf) {
  return Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
}

export function sanitizeCleanRoomText(rawText) {
  if (typeof rawText !== "string") return "";
  return rawText
    .replace(THINK_RE, "")
    .replace(PLAN_BLOCK_RE, "")
    .replace(AUTHOR_LINE_RE, "")
    .replace(PASS_BANNER_RE, "[STATUS_REDACTED]")
    .replace(IDENTITY_HEADER_RE, "authored_by: [MODEL_REDACTED]")
    .trim();
}

export function sanitizeCritiquePayload(payload) {
  if (typeof payload === "string") {
    return sanitizeCleanRoomText(payload);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  const out = {};
  for (const [key, value] of Object.entries(payload)) {
    if (STRIPPED_PAYLOAD_KEYS.has(key.toLowerCase())) continue;
    if (typeof value === "string") {
      out[key] = sanitizeCleanRoomText(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) => {
        if (typeof item === "string") return sanitizeCleanRoomText(item);
        if (item && typeof item === "object" && !Array.isArray(item)) {
          return sanitizeCritiquePayload(item);
        }
        return item;
      });
    } else if (value && typeof value === "object") {
      out[key] = sanitizeCritiquePayload(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Reads a committed, unchanged spec file from the server's folder. The file follows the same rules
 * as file_paths, with the same pathGuardOptions.
 */
export function verifyFrozenSpecHash(repoRoot, relativeSpecPath, pathGuardOptions = null) {
  if (
    typeof repoRoot !== "string" ||
    repoRoot.trim().length === 0 ||
    typeof relativeSpecPath !== "string" ||
    relativeSpecPath.trim().length === 0 ||
    path.isAbsolute(relativeSpecPath)
  ) {
    return { ok: false, error_code: "SPEC_PATH_INVALID" };
  }
  const cleanRoot = path.resolve(repoRoot);
  const baseDir = path.resolve(pathGuardOptions?.baseDir || cleanRoot);
  let realRoot;
  let file;
  try {
    realRoot = fs.realpathSync.native(cleanRoot);
    if (fs.lstatSync(path.resolve(baseDir, relativeSpecPath.trim())).isSymbolicLink()) {
      return { ok: false, error_code: "SPEC_PATH_INVALID" };
    }
    [file] = loadGuardedFilePaths([relativeSpecPath], { ...pathGuardOptions, baseDir }).loadedFiles;
  } catch (err) {
    const error_code =
      err?.code === "FILE_OFFLOAD_LIMIT_EXCEEDED"
        ? "SPEC_FILE_TOO_LARGE"
        : err?.code === "BINARY_FILE_REJECTED"
          ? err.code
          : "SPEC_PATH_INVALID";
    return { ok: false, error_code };
  }
  const realRel = path.relative(realRoot, file.resolvedPath);
  if (!realRel || realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    return { ok: false, error_code: "SPEC_PATH_INVALID" };
  }
  const diskLf = normalizeLfBuffer(Buffer.from(file.text, "utf8"));
  const diskSha256 = sha256Buffer(diskLf);
  // "./" makes git read the path from the server's folder, not from the top of the repo.
  const gitRes = runGit(["show", `HEAD:./${realRel.replace(/\\/g, "/")}`], {
    cwd: realRoot,
    encoding: "buffer",
    timeout: 3000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (gitRes.status !== 0 || !gitRes.stdout) {
    return { ok: false, error_code: "SPEC_NOT_COMMITTED_AT_HEAD", diskSha256 };
  }
  const headSha256 = sha256Buffer(normalizeLfBuffer(gitRes.stdout));
  if (diskSha256 !== headSha256) {
    return {
      ok: false,
      error_code: "SPEC_MUTATED_IN_IMPL_DIFF",
      diskSha256,
      headSha256,
    };
  }
  return {
    ok: true,
    specSha256: diskSha256,
    specText: diskLf.toString("utf8"),
    projectFiles: loadedFilePaths([file], { ...pathGuardOptions, baseDir }),
  };
}

export function buildClaimCheckInformalizerMessages(formalArtifactOnly) {
  const cleanArtifact = sanitizeCleanRoomText(formalArtifactOnly);
  return [
    {
      role: "system",
      content:
        "You are a blind specification translator. You see ONLY a formal contract, schema, or assertion block. " +
        "You have NO access to the original user requirement. Describe literally in plain English: " +
        "(1) which inputs satisfy preconditions, (2) what exact output or state postconditions are forced, and " +
        "(3) whether degenerate outputs (empty list, 0, constant refusal/error) satisfy the written rules. " +
        "Ignore meaningless syntactic wrappers (double negations, trivial true clauses). Never guess author intent.",
    },
    { role: "user", content: cleanArtifact },
  ];
}

export function buildClaimCheckJudgeMessages(humanRequirement, blindInformalization) {
  return [
    {
      role: "system",
      content:
        "You are a clean-room specification fidelity judge. Compare the Original Requirement against the Blind Back-Translation. " +
        "You intentionally do not see raw code or proof syntax. Return strict JSON with keys " +
        '{"verdict":"CONFIRMED"|"DISPUTED","defect_class":"NONE"|"POSTCONDITION_TOO_WEAK"|"GREEN_BOUGHT_BY_REFUSAL"|"OVER_CONSTRAINED_INPUT"|"UNBOUND_OUTPUT","discrepancy":"..."}.',
    },
    {
      role: "user",
      content:
        `ORIGINAL_REQUIREMENT:\n${sanitizeCleanRoomText(humanRequirement)}\n\n` +
        `BLIND_BACK_TRANSLATION:\n${sanitizeCleanRoomText(blindInformalization)}`,
    },
  ];
}

/** The text inside the first ``` block, or "". No regex: one takes minutes on an open block of blank lines. */
export function firstFencedBlock(text) {
  const start = text.indexOf("```");
  const end = start === -1 ? -1 : text.indexOf("```", start + 3);
  return end === -1 ? "" : text.slice(start + 3, end).replace(/^json/i, "").trim();
}

function extractClaimCheckJson(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  const fenced = firstFencedBlock(trimmed);
  if (fenced) {
    return fenced;
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export function parseClaimCheckJudgeOutput(rawText) {
  const candidate = extractClaimCheckJson(rawText);
  if (!candidate) {
    return { valid: false, reason: "Empty ClaimCheck judge response.", parsed: null };
  }
  let obj;
  try {
    obj = JSON.parse(candidate);
  } catch (err) {
    return { valid: false, reason: `Invalid JSON: ${err.message}`, parsed: null };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { valid: false, reason: "ClaimCheck judge JSON root must be an object.", parsed: null };
  }
  const verdict = typeof obj.verdict === "string" ? obj.verdict.trim().toUpperCase() : "";
  if (!CLAIMCHECK_VERDICTS.includes(verdict)) {
    return {
      valid: false,
      reason: `Invalid ClaimCheck verdict "${obj.verdict}". Expected CONFIRMED or DISPUTED.`,
      parsed: null,
    };
  }
  const defectClass =
    typeof obj.defect_class === "string" ? obj.defect_class.trim().toUpperCase() : "";
  if (!CLAIMCHECK_DEFECT_CLASSES.includes(defectClass)) {
    return {
      valid: false,
      reason: `Invalid defect_class "${obj.defect_class}".`,
      parsed: null,
    };
  }
  const discrepancy = typeof obj.discrepancy === "string" ? obj.discrepancy.trim() : "";
  if (verdict === "CONFIRMED" && defectClass !== "NONE") {
    return {
      valid: false,
      reason: `Contradictory ClaimCheck output: CONFIRMED cannot carry defect_class "${defectClass}".`,
      parsed: null,
    };
  }
  if (verdict === "DISPUTED" && defectClass === "NONE" && !discrepancy) {
    return {
      valid: false,
      reason: "DISPUTED ClaimCheck verdict requires a defect_class or non-empty discrepancy.",
      parsed: null,
    };
  }
  return {
    valid: true,
    reason: null,
    parsed: {
      verdict,
      defect_class: defectClass,
      discrepancy,
    },
  };
}
