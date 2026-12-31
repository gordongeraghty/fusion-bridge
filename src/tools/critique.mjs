import {
  buildProvenanceEnvelope,
  CRITIQUE_VERDICTS,
  REFUTATION_LENSES,
} from "../contracts/tool_schemas.mjs";
import { isMuseGlimmerModel, routeAndExecute } from "../router/capability_router.mjs";
import { createProofReceipt } from "../observability/proof_receipt.mjs";
import { loadGuardedFilePaths } from "../safety/path_guard.mjs";
import { loadedFilePaths } from "../safety/project_scope.mjs";
import {
  buildClaimCheckInformalizerMessages,
  buildClaimCheckJudgeMessages,
  firstFencedBlock,
  parseClaimCheckJudgeOutput,
  sanitizeCleanRoomText,
  sha256Buffer,
  verifyFrozenSpecHash,
} from "../safety/vericoding_sanitizer.mjs";

const LENS_INSTRUCTIONS = {
  correctness:
    "Focus on logic bugs, broken invariants, edge-case crashes, race conditions, wrong types, and missing error handling.",
  security:
    "Focus on injection flaws, SSRF, path traversal, secret/credential leaks, auth/policy bypasses, unsafe shell/process spawning, and untrusted input handling.",
  hallucination:
    "Focus on fabricated APIs, nonexistent imports/flags/config keys, unverified claims, and assertions not backed by the provided artifact or context.",
  scope_drift:
    "Focus on unintended modifications, out-of-scope refactors, missing required deliverables, and deviations from stated constraints or contracts.",
};

const VALID_SEVERITIES = new Set(["P0", "P1", "P2"]);

const CODE_OR_DIFF_RE =
  /^diff --git /m;
const HUNK_HEADER_RE =
  /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;
const PLUS_FILE_HEADER_RE =
  /^\+\+\+ b\//m;
const STRONG_CODE_SYNTAX_RE =
  /\b(?:export\s+(?:async\s+)?(?:function|const|class|default)|import\s+\S.{0,300}?\sfrom\s|function\s+\w+\s*\(|class\s+\w+\s*\{|def\s+\w+\s*\()/m;

function isCodeOrDiffArtifact(content) {
  const text = String(content || "");
  if (!text.trim()) return false;
  return (
    CODE_OR_DIFF_RE.test(text) ||
    HUNK_HEADER_RE.test(text) ||
    PLUS_FILE_HEADER_RE.test(text) ||
    STRONG_CODE_SYNTAX_RE.test(text)
  );
}

function buildCritiqueSystemPrompt(lenses, { isProseArtifact = false } = {}) {
  const activeLenses =
    Array.isArray(lenses) && lenses.length > 0 ? lenses : ["correctness", "security"];

  const lensLines = activeLenses.map((l) => `- ${l}: ${LENS_INSTRUCTIONS[l] || l}`).join("\n");

  const lines = [
    "You are an adversarial staff-level refutation critic inside a multi-model verification harness.",
    "Try to refute the supplied artifact using ONLY the active lenses below and concrete evidence from the supplied text.",
    "Active Refutation Lenses:",
    lensLines,
    "",
    "Respond with STRICT JSON ONLY (no markdown prose outside JSON) matching this exact schema:",
    "{",
    '  "verdict": "VERIFIED" | "VERIFIED_WITH_CAVEATS" | "REFUTED",',
    '  "summary": "One concise sentence summarizing the outcome.",',
    '  "findings": [',
    "    {",
    '      "severity": "P0" | "P1" | "P2",',
    `      "lens": "${activeLenses.join('" | "')}",`,
    '      "location": "file:line or symbol name",',
    '      "claim": "Specific defect or refutation claim",',
    '      "evidence": "Direct citation or quote from the artifact",',
    '      "patch_guidance": "Minimal concrete fix"',
    "    }",
    "  ]",
    "}",
    "Rules:",
    "- Default to VERIFIED when no concrete defect is proven. Report a finding ONLY when you can cite a concrete symbol, file:line, or verbatim code span from the artifact that causes a real bug, security flaw, hallucination, or scope violation; never invent hypothetical caller bugs or missing external context.",
    "- Use REFUTED if any P0 critical defect, security vulnerability, or factual refutation is found.",
    "- Use VERIFIED_WITH_CAVEATS if only P1/P2 issues or unverified assumptions remain.",
    "- Use VERIFIED only when no defects are found under the active lenses.",
  ];

  if (isProseArtifact) {
    lines.push(
      "",
      "Prose / Proposal / Research Shortlist Caveat Checklist:",
      "1. Hardware, VRAM, quantization, or budget mismatches (e.g., baseline model size vs target GPU VRAM).",
      "2. License, privacy, compliance, or per-repo verification gaps.",
      "3. Unverified claims, social/reel hype, or missing benchmark/primary-source evidence.",
      "4. Duplicate, superseded, or already-shipped items.",
      "Cite the exact item ID, heading, or verbatim quoted phrase in `location` and `evidence`, and return VERIFIED_WITH_CAVEATS with concrete P1/P2 findings whenever such caveats exist in the artifact."
    );
  }

  return lines.join("\n");
}

function extractJsonCandidate(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;

  // Prefer fenced ```json ... ``` block if present
  const fenced = firstFencedBlock(trimmed);
  if (fenced) {
    return fenced;
  }

  // Otherwise locate outermost JSON object braces
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * Parses and validates structured JSON critique output (G2).
 */
export function parseCritiqueVerdict(rawText, activeLenses = ["correctness"]) {
  const candidate = extractJsonCandidate(rawText);
  if (!candidate) {
    return { valid: false, reason: "Empty critique response.", parsed: null };
  }

  let obj;
  try {
    obj = JSON.parse(candidate);
  } catch (err) {
    return { valid: false, reason: `Invalid JSON: ${err.message}`, parsed: null };
  }

  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { valid: false, reason: "Critique JSON root must be an object.", parsed: null };
  }

  const verdict = typeof obj.verdict === "string" ? obj.verdict.trim().toUpperCase() : "";
  if (!CRITIQUE_VERDICTS.includes(verdict)) {
    return {
      valid: false,
      reason: `Invalid verdict "${obj.verdict}". Expected one of: ${CRITIQUE_VERDICTS.join(", ")}.`,
      parsed: null,
    };
  }

  if (!Array.isArray(obj.findings)) {
    return { valid: false, reason: 'Critique JSON "findings" must be an array.', parsed: null };
  }

  const defaultLens = activeLenses[0] || "correctness";
  const normalizedFindings = [];
  for (const item of obj.findings) {
    if (!item || typeof item !== "object") continue;
    const sev = typeof item.severity === "string" ? item.severity.trim().toUpperCase() : "P2";
    const lens =
      typeof item.lens === "string" && REFUTATION_LENSES.includes(item.lens.trim())
        ? item.lens.trim()
        : defaultLens;
    normalizedFindings.push({
      severity: VALID_SEVERITIES.has(sev) ? sev : "P2",
      lens,
      location: String(item.location ?? "unspecified").trim() || "unspecified",
      claim: String(item.claim ?? item.description ?? "").trim(),
      evidence: String(item.evidence ?? "").trim(),
      patch_guidance: String(item.patch_guidance ?? item.fix ?? "").trim(),
    });
  }

  // Enforce conservative verdict invariant: any P0 finding cannot be VERIFIED
  let effectiveVerdict = verdict;
  if (normalizedFindings.some((f) => f.severity === "P0")) {
    effectiveVerdict = "REFUTED";
  } else if (effectiveVerdict === "VERIFIED" && normalizedFindings.length > 0) {
    effectiveVerdict = "VERIFIED_WITH_CAVEATS";
  }

  return {
    valid: true,
    reason: null,
    parsed: {
      verdict: effectiveVerdict,
      summary: typeof obj.summary === "string" ? obj.summary.trim() : "",
      findings: normalizedFindings,
    },
  };
}

const PLACEHOLDER_LOCATIONS = new Set([
  "unspecified",
  "unknown",
  "none",
  "n/a",
  "global",
  "general",
  "critic-output",
]);

const ANCHOR_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "when",
  "where",
  "which",
  "while",
  "into",
  "missing",
  "unspecified",
  "unknown",
  "none",
  "line",
  "lines",
  "file",
  "files",
  "code",
  "artifact",
  "diff",
  "context",
  "caller",
  "callers",
  "input",
  "inputs",
  "output",
  "value",
  "values",
  "type",
  "types",
  "check",
  "checks",
  "error",
  "errors",
  "issue",
  "bug",
  "flaw",
  "function",
  "const",
  "let",
  "var",
  "return",
  "returns",
  "async",
  "await",
  "export",
  "import",
  "default",
  "class",
  "new",
  "throw",
  "throws",
  "try",
  "catch",
  "finally",
  "true",
  "false",
  "null",
  "undefined",
  "typeof",
  "instanceof",
  "void",
  "string",
  "number",
  "boolean",
  "object",
  "array",
]);

const IDENTIFIER_RE = /[A-Za-z_$][A-Za-z0-9_$]{2,}/g;
const QUOTED_SPAN_RE = /`([^`]+)`|"([^"]+)"|'([^']+)'/g;

function hasEvidenceAnchor(evidence, content, contentTokens) {
  const trimmed = String(evidence || "").trim();
  if (!trimmed) return false;

  // (a1) Direct substring match for trimmed evidence (length >= 4)
  if (trimmed.length >= 4 && content.includes(trimmed)) {
    return true;
  }

  // (a2) Backtick or quote-delimited span (length >= 3) inside evidence appears in content
  QUOTED_SPAN_RE.lastIndex = 0;
  let qMatch;
  while ((qMatch = QUOTED_SPAN_RE.exec(trimmed)) !== null) {
    const span = String(qMatch[1] ?? qMatch[2] ?? qMatch[3] ?? "").trim();
    if (span.length >= 3 && content.includes(span)) {
      return true;
    }
  }

  // (a3) Trimmed code clause/line (length >= 6) from evidence appears in content
  const clauses = trimmed.split(/[\r\n;]+/);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (clause.length >= 6 && content.includes(clause)) {
      return true;
    }
    const strippedDiff = clause.replace(/^[+-]\s*/, "").trim();
    if (strippedDiff.length >= 6 && strippedDiff !== clause && content.includes(strippedDiff)) {
      return true;
    }
  }

  // (c) Identifier tokens (length >= 3, excluding generic prose & JS boilerplate stopwords)
  const tokens = trimmed.match(IDENTIFIER_RE) || [];
  for (const token of tokens) {
    if (token.length < 3) continue;
    if (ANCHOR_STOPWORDS.has(token.toLowerCase())) continue;
    if (contentTokens.has(token)) {
      return true;
    }
  }

  return false;
}

function hasLocationAnchor(location, content, contentTokens) {
  const raw = String(location || "").trim();
  if (!raw || PLACEHOLDER_LOCATIONS.has(raw.toLowerCase())) {
    return false;
  }

  // Strip trailing :line(:col)(-line(:col)) or #L...
  const stripped = raw
    .replace(/(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:-L?\d+)?)$/i, "")
    .trim();
  if (!stripped || PLACEHOLDER_LOCATIONS.has(stripped.toLowerCase())) {
    return false;
  }

  // Check relative file path or basename with extension (length >= 4)
  const hasPathSep = /[\\/]/.test(stripped);
  const baseSegment = stripped.split(/[\\/]/).pop() || "";
  const hasFileExt = /\.[A-Za-z0-9]{1,10}$/.test(baseSegment);

  if (hasPathSep || hasFileExt) {
    if (stripped.length >= 4 && content.includes(stripped)) {
      return true;
    }
    if (hasFileExt && baseSegment.length >= 4 && content.includes(baseSegment)) {
      return true;
    }
    // Check if there is an explicit symbol suffix after file:symbol or file#symbol
    const suffixMatch = stripped.match(/\.[A-Za-z0-9]{1,10}[:#](.+)$/);
    if (suffixMatch && suffixMatch[1]) {
      const symTokens = suffixMatch[1].match(IDENTIFIER_RE) || [];
      for (const tok of symTokens) {
        if (tok.length >= 3 && !ANCHOR_STOPWORDS.has(tok.toLowerCase()) && contentTokens.has(tok)) {
          return true;
        }
      }
    }
    return false;
  }

  // Non-file location: check symbol identifier (length >= 3, not in stopwords)
  const symTokens = stripped.match(IDENTIFIER_RE) || [];
  for (const tok of symTokens) {
    if (tok.length < 3) continue;
    if (ANCHOR_STOPWORDS.has(tok.toLowerCase())) continue;
    if (PLACEHOLDER_LOCATIONS.has(tok.toLowerCase())) continue;
    if (contentTokens.has(tok)) {
      return true;
    }
  }

  return false;
}

/**
 * Deterministic diff/artifact anchor verifier for critique findings.
 * Annotates each finding with `anchored: boolean`.
 */
export function verifyFindingAnchors(findings = [], content = "") {
  if (!Array.isArray(findings)) {
    return [];
  }

  if (typeof content !== "string" || content.trim().length === 0) {
    return findings.map((f) => ({
      ...f,
      anchored: typeof f?.anchored === "boolean" ? f.anchored : true,
    }));
  }

  const contentTokens = new Set(content.match(IDENTIFIER_RE) || []);
  return findings.map((f) => {
    const anchored =
      hasEvidenceAnchor(f?.evidence, content, contentTokens) ||
      hasLocationAnchor(f?.location, content, contentTokens);
    return {
      ...f,
      anchored,
    };
  });
}

/**
 * Enforces the <= 150 LOC unified-diff hunk ceiling for critique review fidelity (FB-04).
 */
export function enforceCritiqueHunkCeiling(content = "", { maxChangedLines = 150 } = {}) {
  const raw = String(content ?? "");
  if (!raw || !raw.includes("diff --git ")) {
    return { text: raw, changedLines: 0, exceeded: false, maxChangedLines };
  }
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let changedLines = 0;
  let truncatedLines = 0;
  for (const line of lines) {
    const isDelta = /^[+-](?![+-]{2})/.test(line);
    if (isDelta) {
      changedLines += 1;
      if (changedLines > maxChangedLines) {
        truncatedLines += 1;
        continue;
      }
    }
    kept.push(line);
  }
  if (truncatedLines > 0) {
    kept.push(`[HUNK_CEILING_${maxChangedLines}_LOC_EXCEEDED: truncated_changed_lines=${truncatedLines}]`);
  }
  return {
    text: kept.join("\n"),
    changedLines,
    exceeded: truncatedLines > 0,
    maxChangedLines,
  };
}

function applyAnchorGatingToParsed(parsed, content = "") {
  const hasContent = typeof content === "string" && content.trim().length > 0;
  const rawFindings = Array.isArray(parsed?.findings) ? parsed.findings : [];
  const anchoredFindings = hasContent
    ? verifyFindingAnchors(rawFindings, content)
    : rawFindings.map((f) => ({
        ...f,
        anchored: typeof f?.anchored === "boolean" ? f.anchored : true,
      }));

  const gatedFindings = anchoredFindings.map((f) => {
    if (f.anchored === false) {
      return {
        ...f,
        severity: f.severity === "P0" ? "P1" : f.severity,
        anchored: false,
        quarantine_tag: "UNVERIFIED_ANCHOR",
      };
    }
    return f;
  });

  const verificationNeeded = gatedFindings.some((f) => f.anchored === false);
  let effectiveVerdict = parsed?.verdict || "VERIFIED_WITH_CAVEATS";
  if (
    effectiveVerdict === "REFUTED" &&
    gatedFindings.length > 0 &&
    !gatedFindings.some((f) => f.severity === "P0")
  ) {
    effectiveVerdict = "VERIFIED_WITH_CAVEATS";
  }

  return {
    ...parsed,
    verdict: effectiveVerdict,
    findings: gatedFindings,
    verification_needed: verificationNeeded,
  };
}

const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go)$|(?:^|\/)conftest\.py$/i;
const TEST_SKIP_OR_FOCUS_RE =
  /\b(?:it|test|describe|context)\.(?:only|skip)\s*\(|\b(?:fit|fdescribe|xit|xdescribe|xtest)\s*\(|\bpytest\.skip\s*\(|@pytest\.mark\.skip(?:if)?\b|@unittest\.skip\w*\b|\bt\.Skip(?:Now)?\s*\(/;
const EMPTY_CATCH_SAME_LINE_RE = /\bcatch\s*(?:\(\s*(?:\w+\s*)?\)\s*)?\{\s*\}|\bexcept\b[^:\n]*:\s*pass\b/;
const CATCH_OPEN_RE = /\bcatch\s*(?:\(\s*(?:\w+\s*)?\)\s*)?\{\s*$/;
const EXCEPT_OPEN_RE = /^\s*except\b[^:\n]*:\s*$/;

/**
 * Advisory-only reward-hacking heuristics over added diff lines (Rajan arXiv:2606.16062: LLM-generated tests carry
 * a 61.9% defect rate). Flags test-file edits, `.only` / `pytest.skip` style skips, and empty exception handlers.
 * Never rejects: every warning has severity "advisory" and the result sets verification_needed so a real test
 * run, not this regex, stays the authority. Pure; does not change the critique verdict.
 * @returns {{advisory: true, verification_needed: boolean, warnings: Array<{code: string, severity: "advisory", file: string|null, line: number|null, count: number, message: string}>}}
 */
export function detectAdvisoryTestExploitWarnings(diffText = "") {
  const text = typeof diffText === "string" ? diffText : "";
  const found = new Map();
  const add = (code, file, line, message) => {
    const key = `${code}|${file ?? ""}`;
    const prev = found.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      found.set(key, { code, severity: "advisory", file: file ?? null, line: line ?? null, count: 1, message });
    }
  };

  let file = null;
  let newLine = null;
  let pendingOpen = null; // "catch" | "except" awaiting a body line
  for (const raw of text.split(/\r?\n/)) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
    if (gitHeader) {
      file = gitHeader[2];
      newLine = null;
      pendingOpen = null;
      if (TEST_FILE_RE.test(file)) {
        add("TEST_FILE_EDIT", file, null, "Diff edits a test file; confirm the change does not weaken assertions.");
      }
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const target = raw.slice(4);
      const clean = target.startsWith("b/") ? target.slice(2) : target;
      if (clean && clean !== "/dev/null") {
        file = clean;
        if (TEST_FILE_RE.test(file)) {
          add("TEST_FILE_EDIT", file, null, "Diff edits a test file; confirm the change does not weaken assertions.");
        }
      }
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      pendingOpen = null;
      continue;
    }
    if (raw.startsWith("+")) {
      const line = raw.slice(1);
      if (TEST_SKIP_OR_FOCUS_RE.test(line)) {
        add("TEST_SKIP_OR_FOCUS", file, newLine, "Added line focuses (.only) or skips a test; the suite may silently run fewer tests.");
      }
      if (EMPTY_CATCH_SAME_LINE_RE.test(line)) {
        add("EMPTY_EXCEPTION_HANDLER", file, newLine, "Added an empty exception handler that swallows errors.");
        pendingOpen = null;
      } else if (pendingOpen === "catch" && /^\s*\}/.test(line)) {
        add("EMPTY_EXCEPTION_HANDLER", file, newLine, "Added an empty exception handler that swallows errors.");
        pendingOpen = null;
      } else if (pendingOpen === "except" && /^\s*pass\s*$/.test(line)) {
        add("EMPTY_EXCEPTION_HANDLER", file, newLine, "Added an empty exception handler that swallows errors.");
        pendingOpen = null;
      } else if (CATCH_OPEN_RE.test(line)) {
        pendingOpen = "catch";
      } else if (EXCEPT_OPEN_RE.test(line)) {
        pendingOpen = "except";
      } else {
        pendingOpen = null;
      }
      if (newLine !== null) newLine += 1;
    } else if (raw.startsWith(" ")) {
      pendingOpen = null;
      if (newLine !== null) newLine += 1;
    } else if (!raw.startsWith("-")) {
      pendingOpen = null;
    }
  }

  const warnings = [...found.values()];
  return { advisory: true, verification_needed: warnings.length > 0, warnings };
}

/**
 * Deterministic conservative arbitration across one or more structured critic verdicts (G2).
 */
export function arbitrateCritiques(critics = [], options = {}) {
  const content = typeof options?.content === "string" ? options.content : "";
  const succeeded = critics.filter((c) => c && c.ok && c.parsed);
  if (succeeded.length === 0) {
    return {
      verdict: "VERIFIED_WITH_CAVEATS",
      agreement: "none",
      summary: "No critic produced a valid structured verdict; manual verification required.",
      findings: [],
    };
  }

  const gatedCritics = succeeded.map((critic) => ({
    ...critic,
    parsed: applyAnchorGatingToParsed(critic.parsed, content),
  }));

  const allFindings = [];
  const seenKeys = new Set();
  for (const critic of gatedCritics) {
    for (const f of critic.parsed.findings || []) {
      const dedupeKey = `${f.severity}|${f.lens}|${String(f.location || "").toLowerCase()}|${String(f.claim || "").toLowerCase().slice(0, 80)}`;
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        allFindings.push({
          ...f,
          reported_by: critic.backend_used || critic.model_used || "critic",
        });
      }
    }
  }

  // Sort findings by severity P0 -> P1 -> P2
  const sevOrder = { P0: 0, P1: 1, P2: 2 };
  allFindings.sort((a, b) => (sevOrder[a.severity] ?? 3) - (sevOrder[b.severity] ?? 3));

  const verdicts = gatedCritics.map((c) => c.parsed.verdict);
  const uniqueVerdicts = new Set(verdicts);
  const agreement =
    gatedCritics.length === 1
      ? "single"
      : uniqueVerdicts.size === 1
        ? "unanimous"
        : "split";

  let overallVerdict = "VERIFIED";
  if (verdicts.includes("REFUTED") || allFindings.some((f) => f.severity === "P0")) {
    overallVerdict = "REFUTED";
  } else if (
    verdicts.includes("VERIFIED_WITH_CAVEATS") ||
    allFindings.length > 0 ||
    agreement === "split"
  ) {
    overallVerdict = "VERIFIED_WITH_CAVEATS";
  }

  const summaryParts = gatedCritics
    .map((c) => c.parsed.summary)
    .filter(Boolean);

  const verificationNeeded =
    allFindings.some((f) => f.anchored === false || f.quarantine_tag === "UNVERIFIED_ANCHOR") ||
    gatedCritics.some((c) => Boolean(c.parsed.verification_needed));

  return {
    verdict: overallVerdict,
    agreement,
    verification_needed: verificationNeeded,
    summary:
      summaryParts[0] ||
      `Arbitrated verdict ${overallVerdict} across ${gatedCritics.length} critic(s) with ${allFindings.length} finding(s).`,
    findings: allFindings,
  };
}

async function runSinglePoolCritique({
  content,
  context,
  lenses,
  targetLocality,
  tier,
  confidentiality,
  escalate,
  filePathsCount = 0,
  filePaths = [],
  offloadedFileBytes = 0,
  taskLabel = null,
  forceSecretDetected = false,
  geminiCacheControlMode = null,
  runtime,
}) {
  const isProseArtifact = Boolean(content && !isCodeOrDiffArtifact(content));
  const systemPrompt = buildCritiqueSystemPrompt(lenses, { isProseArtifact });
  const task = `Critique the artifact under lenses [${lenses.join(", ")}] and return strict JSON.`;

  const routed = await routeAndExecute(
    {
      toolName: "fusion_critique",
      systemPrompt,
      task,
      content,
      context,
      modality: "text",
      tier,
      confidentiality,
      escalate: Boolean(escalate),
      targetLocality,
      responseFormat: "json",
      ...(tier === "deep" && isProseArtifact ? { reasoningEffort: "medium" } : {}),
      ...(geminiCacheControlMode ? { geminiCacheControlMode } : {}),
      filePathsCount,
      filePaths,
      offloadedFileBytes,
      taskLabel,
      lenses,
      forceSecretDetected,
      signal: runtime.signal,
      onProgress: runtime.onProgress,
      shouldEscalate: (res) => {
        if (res.finishReason === "length") {
          return { escalate: true, reason: "Model response was truncated (finish_reason=length)." };
        }
        const parsed = parseCritiqueVerdict(res.text, lenses);
        if (!parsed.valid) {
          return { escalate: true, reason: `Malformed structured critique JSON: ${parsed.reason}` };
        }
        return { escalate: false };
      },
    },
    runtime
  );

  const parsedCheck = parseCritiqueVerdict(routed.text, lenses);
  if (parsedCheck.valid) {
    const gatedParsed = applyAnchorGatingToParsed(parsedCheck.parsed, content);
    return {
      ok: true,
      parse_fallback: false,
      parsed: gatedParsed,
      routed,
      backend_used: routed.backend_used,
      model_used: routed.model_used,
      locality: routed.locality,
      tier: routed.tier,
    };
  }

  // Safe degradation: never silently treat unparseable output as VERIFIED
  return {
    ok: true,
    parse_fallback: true,
    parsed: {
      verdict: "VERIFIED_WITH_CAVEATS",
      summary: `Critic returned non-conforming JSON (${parsedCheck.reason}); raw output preserved as caveat.`,
      findings: [
        {
          severity: "P2",
          lens: lenses[0] || "correctness",
          location: "critic-output",
          claim: "Structured critique JSON parse failure; manual review required.",
          evidence: String(routed.text || "").slice(0, 400),
          patch_guidance: "Re-run with a deeper tier or escalate=true.",
        },
      ],
    },
    routed,
    backend_used: routed.backend_used,
    model_used: routed.model_used,
    locality: routed.locality,
    tier: routed.tier,
  };
}

async function runClaimCheckCritique({
  content,
  requirementText,
  specPath = "",
  specCheck = null,
  lenses,
  target,
  tier,
  confidentiality,
  escalate,
  filePathsCount = 0,
  filePaths = [],
  offloadedFileBytes = 0,
  forceSecretDetected = false,
  startedAt,
  runtime,
}) {
  const cleanFormal = sanitizeCleanRoomText(specCheck ? specCheck.specText : content);
  const trimmedReq = typeof requirementText === "string" ? requirementText.trim() : "";
  if (!trimmedReq) {
    return {
      ok: false,
      code: "MISSING_REQUIREMENT_TEXT",
      error: "Non-empty requirement_text is required when mode is claimcheck.",
      provenance: buildProvenanceEnvelope({
        backend_used: "none",
        model_used: "none",
        locality: "local",
        tier,
        latency_ms: Date.now() - startedAt,
      }),
    };
  }
  const call1Messages = buildClaimCheckInformalizerMessages(cleanFormal);
  const poolLocality = target === "both" ? "local" : target;

  // Call 1: Blind Informalizer sees ONLY the sanitized formal contract/assertions (no requirement_text, no context).
  const call1Res = await routeAndExecute(
    {
      toolName: "fusion_critique",
      systemPrompt: call1Messages[0].content,
      task: "Translate the formal contract or assertion block literally into plain English.",
      content: call1Messages[1].content,
      context: "",
      modality: "text",
      tier: "fast",
      confidentiality,
      escalate: Boolean(escalate),
      targetLocality: poolLocality,
      responseFormat: "text",
      filePathsCount,
      filePaths,
      offloadedFileBytes,
      taskLabel: "claimcheck:informalizer",
      lenses,
      forceSecretDetected,
      signal: runtime.signal,
      onProgress: runtime.onProgress,
      shouldEscalate: (res) => {
        if (res.finishReason === "length") {
          return { escalate: true, reason: "ClaimCheck informalizer output was truncated." };
        }
        if (!String(res.text || "").trim()) {
          return { escalate: true, reason: "ClaimCheck informalizer returned empty text." };
        }
        return { escalate: false };
      },
    },
    runtime
  );

  // Call 2: Blind Semantic Judge sees ONLY requirement_text + Call 1 plain-English output (no raw code/syntax).
  const call2Messages = buildClaimCheckJudgeMessages(trimmedReq, call1Res.text);
  const preferMuseGlimmer =
    (poolLocality === "auto" || poolLocality === "local") &&
    (tier === "auto" || tier === "deep");
  const glimmerCandidate =
    preferMuseGlimmer && Array.isArray(runtime.candidates)
      ? runtime.candidates.find(
          (c) =>
            c &&
            c.locality === "local" &&
            c.reachable !== false &&
            isMuseGlimmerModel(c.model) &&
            c.model !== call1Res.model_used
        )
      : null;

  const call1Cost = Number(call1Res.estimated_cost_usd ?? 0);
  const maxCostRemaining =
    typeof runtime.config?.max_cost_usd === "number" && runtime.config.max_cost_usd > 0
      ? Math.max(0, Number((runtime.config.max_cost_usd - call1Cost).toFixed(6)))
      : undefined;

  const call2Res = await routeAndExecute(
    {
      toolName: "fusion_critique",
      systemPrompt: call2Messages[0].content,
      task: "Compare ORIGINAL_REQUIREMENT against BLIND_BACK_TRANSLATION and return strict JSON.",
      content: call2Messages[1].content,
      context: "",
      modality: "text",
      tier: !tier || tier === "auto" ? "deep" : tier,
      confidentiality,
      escalate: Boolean(escalate),
      targetLocality: poolLocality,
      ...(maxCostRemaining !== undefined ? { maxCostUsd: maxCostRemaining } : {}),
      ...(glimmerCandidate
        ? { backendId: glimmerCandidate.backend_id, modelOverride: glimmerCandidate.model }
        : {}),
      ...(preferMuseGlimmer
        ? { preferMuseGlimmer: true, avoidModel: call1Res.model_used || "" }
        : {}),
      responseFormat: "json",
      taskLabel: "claimcheck:judge",
      lenses,
      forceSecretDetected: Boolean(forceSecretDetected || call1Res.secret_detected),
      signal: runtime.signal,
      onProgress: runtime.onProgress,
      shouldEscalate: (res) => {
        if (res.finishReason === "length") {
          return { escalate: true, reason: "ClaimCheck judge output was truncated." };
        }
        const check = parseClaimCheckJudgeOutput(res.text);
        if (!check.valid) {
          return { escalate: true, reason: `Malformed ClaimCheck judge JSON: ${check.reason}` };
        }
        return { escalate: false };
      },
    },
    runtime
  );

  const parsedJudge = parseClaimCheckJudgeOutput(call2Res.text);
  let verdict = "VERIFIED_WITH_CAVEATS";
  let summary = "";
  let findings = [];
  let claimCheckVerdict = "PARSE_ERROR";
  let defectClass = "NONE";
  let discrepancy = "";

  if (!parsedJudge.valid) {
    summary = `ClaimCheck judge returned non-conforming JSON (${parsedJudge.reason}); manual review required.`;
    findings = [
      {
        severity: "P1",
        lens: "correctness",
        location: "claimcheck-judge",
        claim: "Malformed ClaimCheck judge JSON",
        evidence: String(call2Res.text || "").slice(0, 400),
        patch_guidance: "Re-run ClaimCheck judge with a deeper tier.",
      },
    ];
  } else {
    claimCheckVerdict = parsedJudge.parsed.verdict;
    defectClass = parsedJudge.parsed.defect_class;
    discrepancy = parsedJudge.parsed.discrepancy;
    if (claimCheckVerdict === "CONFIRMED") {
      verdict = "VERIFIED";
      summary = discrepancy || "Blind ClaimCheck back-translation matches the original requirement.";
      findings = [];
    } else {
      verdict = "REFUTED";
      summary = `ClaimCheck disputed specification (${defectClass}): ${discrepancy}`;
      findings = [
        {
          severity: "P0",
          lens: "correctness",
          location: specPath || "specification",
          claim: defectClass,
          evidence: discrepancy || "Specification back-translation diverges from original requirement.",
          patch_guidance:
            "Align formal specification postconditions with ORIGINAL_REQUIREMENT before implementation.",
        },
      ];
    }
  }

  const totalCost = Number(
    ((call1Res.estimated_cost_usd ?? 0) + (call2Res.estimated_cost_usd ?? 0)).toFixed(6)
  );
  const totalRedactions = Math.max(
    call1Res.redactions_applied ?? 0,
    call2Res.redactions_applied ?? 0
  );
  const anySecret = Boolean(
    forceSecretDetected || call1Res.secret_detected || call2Res.secret_detected
  );
  const combinedChain = [
    ...(call1Res.escalation_chain || []),
    ...(call2Res.escalation_chain || []),
  ];
  const anyTruncated = Boolean(call1Res.truncated || call2Res.truncated);

  const provenance = buildProvenanceEnvelope({
    backend_used: `${call1Res.backend_used}+${call2Res.backend_used}`,
    model_used: `${call1Res.model_used}+${call2Res.model_used}`,
    locality: call1Res.locality === call2Res.locality ? call1Res.locality : "hybrid",
    tier: call2Res.tier,
    escalated: Boolean(call1Res.escalated || call2Res.escalated),
    escalation_chain: combinedChain,
    redactions_applied: totalRedactions,
    secret_detected: anySecret,
    estimated_cost_usd: totalCost,
    latency_ms: Date.now() - startedAt,
    routing_reason: call2Res.routing_reason || call1Res.routing_reason,
  });

  const diffSha256 = sha256Buffer(Buffer.from(cleanFormal, "utf8"));
  const resolvedSpecSha = specCheck ? specCheck.specSha256 : "0".repeat(64);
  const proofReceipt = createProofReceipt({
    gitHead: typeof runtime.gitHead === "string" && runtime.gitHead.trim() ? runtime.gitHead.trim() : "UNRESOLVED",
    specPath: specPath || "inline-content",
    specSha256: resolvedSpecSha,
    diffSha256,
    surfaceA: runtime.surfaceResults?.surfaceA ?? "NOT_RUN",
    surfaceB: runtime.surfaceResults?.surfaceB ?? "NOT_RUN",
    surfaceC: runtime.surfaceResults?.surfaceC ?? "PENDING",
    claimCheckVerdict,
    informalizerModelId: call1Res.model_used || "",
    criticModelId: call2Res.model_used || "",
    humanFidelitySignoff: "PENDING_HUMAN",
    hmacSecret: typeof runtime.receiptHmacSecret === "string" ? runtime.receiptHmacSecret : "",
  });
  if (runtime.ledger && typeof runtime.ledger.recordProofReceipt === "function") {
    runtime.ledger.recordProofReceipt(proofReceipt);
  }

  return {
    ok: true,
    ...(parsedJudge.valid && String(call1Res.text ?? "").trim() ? {} : { parse_failed: true }),
    mode: "claimcheck",
    verdict,
    agreement: "single",
    summary,
    lenses,
    findings,
    ...(anyTruncated ? { truncated: true } : {}),
    ...(call2Res.routing_reason ? { routing_reason: call2Res.routing_reason } : {}),
    claimcheck: {
      verdict: claimCheckVerdict,
      defect_class: defectClass,
      discrepancy,
      blind_back_translation: call1Res.text,
      informalizer_model: call1Res.model_used,
      judge_model: call2Res.model_used,
      diff_sha256: diffSha256,
      ...(specCheck ? { spec_sha256: specCheck.specSha256 } : {}),
    },
    proof_receipt: proofReceipt,
    per_critic: [
      {
        ok: true,
        role: "informalizer",
        backend_used: call1Res.backend_used,
        model_used: call1Res.model_used,
        locality: call1Res.locality,
        tier: call1Res.tier,
      },
      {
        ok: true,
        role: "judge",
        backend_used: call2Res.backend_used,
        model_used: call2Res.model_used,
        locality: call2Res.locality,
        tier: call2Res.tier,
        verdict,
        summary,
        findings_count: findings.length,
        parse_fallback: !parsedJudge.valid,
      },
    ],
    provenance,
  };
}

export async function runCritiqueTool(args = {}, runtime = {}) {
  const explicitConfidentiality = Object.hasOwn(args, "confidentiality") && args.confidentiality !== undefined;
  const {
    content = "",
    file_paths = [],
    continuation_id = null,
    context = "",
    lenses: rawLenses,
    target = "auto",
    tier = "deep",
    confidentiality = "internal",
    escalate = false,
    mode = "standard",
    spec_path = "",
    requirement_text = "",
    geminiCacheControlMode = null,
  } = args;

  const continuationStore = runtime.continuationStore || null;
  const contTurn = continuationStore
    ? continuationStore.resolveTurn({
        continuationId: continuation_id,
        requestedConfidentiality: confidentiality,
        explicitConfidentiality,
      })
    : null;

  const effectiveConfidentiality = contTurn ? contTurn.effectiveConfidentiality : confidentiality;
  const effectiveContext = [contTurn?.priorContext, context].filter(Boolean).join("\n\n");

  const offloaded = loadGuardedFilePaths(file_paths, runtime.pathGuardOptions);
  const effectiveContent = [content, offloaded.mergedText].filter(Boolean).join("\n\n");

  const lenses =
    Array.isArray(rawLenses) && rawLenses.length > 0 ? rawLenses : ["correctness", "security"];

  const startedAt = Date.now();

  let specCheck = null;
  if (typeof spec_path === "string" && spec_path.trim().length > 0) {
    specCheck = verifyFrozenSpecHash(
      runtime.repoRoot || runtime.pathGuardOptions?.baseDir || process.cwd(),
      spec_path.trim(),
      runtime.pathGuardOptions
    );
    if (!specCheck.ok) {
      return {
        ok: false,
        code: specCheck.error_code,
        error: `Frozen specification check failed (${specCheck.error_code}) for "${spec_path}".`,
        provenance: buildProvenanceEnvelope({
          backend_used: "none",
          model_used: "none",
          locality: "local",
          tier,
          latency_ms: Date.now() - startedAt,
        }),
      };
    }
  }

  const projectFiles = [
    ...(contTurn?.inheritedProjectFiles ?? []),
    ...loadedFilePaths(offloaded.loadedFiles, runtime.pathGuardOptions),
    ...(specCheck?.projectFiles ?? []),
  ];
  // Both calls of a claimcheck read this, so they follow the rules of every file in the request.
  const scopedRuntime = { ...runtime, projectFiles: [...(runtime.projectFiles ?? []), ...projectFiles] };

  if (mode === "claimcheck") {
    return runClaimCheckCritique({
      content: effectiveContent,
      requirementText: requirement_text,
      specPath: typeof spec_path === "string" ? spec_path.trim() : "",
      specCheck,
      lenses,
      target,
      tier,
      confidentiality: effectiveConfidentiality,
      escalate,
      filePathsCount: offloaded.loadedFiles.length,
      filePaths: file_paths,
      offloadedFileBytes: offloaded.totalBytes,
      forceSecretDetected: Boolean(contTurn?.inheritedSecretDetected),
      startedAt,
      runtime: scopedRuntime,
    });
  }

  const pools = target === "both" ? ["local", "cloud"] : [target];

  const taskLabel =
    offloaded.loadedFiles.length > 0
      ? `critique [${lenses.join(", ")}] (${offloaded.loadedFiles.length} file(s))`
      : `critique [${lenses.join(", ")}]`;

  const poolResults = await Promise.all(
    pools.map((poolLocality) =>
      runSinglePoolCritique({
        content: effectiveContent,
        context: effectiveContext,
        lenses,
        targetLocality: poolLocality,
        tier,
        confidentiality: effectiveConfidentiality,
        escalate,
        filePathsCount: offloaded.loadedFiles.length,
        filePaths: file_paths,
        offloadedFileBytes: offloaded.totalBytes,
        taskLabel,
        forceSecretDetected: Boolean(contTurn?.inheritedSecretDetected),
        geminiCacheControlMode: geminiCacheControlMode ?? runtime.geminiCacheControlMode ?? null,
        runtime: scopedRuntime,
      }).catch((err) => ({
        ok: false,
        pool: poolLocality,
        error: err instanceof Error ? err.message : String(err),
        code: err?.code || "CRITIQUE_POOL_FAILED",
      }))
    )
  );

  const succeeded = poolResults.filter((r) => r.ok);
  if (succeeded.length === 0) {
    const errors = poolResults.map((r) => r.error).join("; ");
    const err = new Error(`Critique failed across all requested pool(s): ${errors}`);
    err.code = poolResults[0]?.code || "CRITIQUE_FAILED";
    throw err;
  }

  const arbitrated = arbitrateCritiques(succeeded, { content: effectiveContent });
  const primary = succeeded[0].routed;
  const totalCost = succeeded.reduce((acc, s) => acc + (s.routed?.estimated_cost_usd ?? 0), 0);
  const totalRedactions = Math.max(
    ...succeeded.map((s) => s.routed?.redactions_applied ?? 0),
    0
  );
  const anySecret = Boolean(
    contTurn?.inheritedSecretDetected ||
      succeeded.some((s) => Boolean(s.routed?.secret_detected))
  );
  const anyEscalated = succeeded.some((s) => Boolean(s.routed?.escalated));
  const anyTruncated = succeeded.some((s) => Boolean(s.routed?.truncated));
  const combinedChain = succeeded.flatMap((s) => s.routed?.escalation_chain || []);

  const activeContinuationId = continuationStore && contTurn
    ? continuationStore.commitTurn({
        continuationId: contTurn.continuationId,
        tool: "fusion_critique",
        task: `Critique [${lenses.join(", ")}]`,
        responseText: `${arbitrated.verdict}: ${arbitrated.summary}`,
        effectiveConfidentiality,
        secretDetected: anySecret,
        projectFiles,
      })
    : undefined;

  const provenance = buildProvenanceEnvelope({
    backend_used: succeeded.map((s) => s.backend_used).join("+"),
    model_used: succeeded.map((s) => s.model_used).join("+"),
    locality: succeeded.length > 1 ? "hybrid" : primary.locality,
    tier: primary.tier,
    escalated: anyEscalated,
    escalation_chain: combinedChain,
    redactions_applied: totalRedactions,
    secret_detected: anySecret,
    estimated_cost_usd: Number(totalCost.toFixed(6)),
    latency_ms: Date.now() - startedAt,
    routing_reason: primary.routing_reason,
    continuation_id: activeContinuationId,
  });
  const exploitCheck = detectAdvisoryTestExploitWarnings(effectiveContent);
  if (arbitrated.verification_needed || exploitCheck.verification_needed) {
    provenance.verification_needed = true;
  }
  if (exploitCheck.warnings.length > 0) {
    provenance.advisory_warnings = exploitCheck.warnings;
  }

  return {
    ok: true,
    ...(succeeded.some((s) => s.parse_fallback) ? { parse_failed: true } : {}),
    verdict: arbitrated.verdict,
    agreement: arbitrated.agreement,
    summary: arbitrated.summary,
    lenses,
    findings: arbitrated.findings,
    ...(anyTruncated ? { truncated: true } : {}),
    ...(primary.routing_reason ? { routing_reason: primary.routing_reason } : {}),
    ...(activeContinuationId ? { continuation_id: activeContinuationId } : {}),
    per_critic: poolResults.map((r) =>
      r.ok
        ? {
            ok: true,
            backend_used: r.backend_used,
            model_used: r.model_used,
            locality: r.locality,
            tier: r.tier,
            verdict: r.parsed.verdict,
            summary: r.parsed.summary,
            findings_count: r.parsed.findings.length,
            parse_fallback: r.parse_fallback,
          }
        : {
            ok: false,
            pool: r.pool,
            error: r.error,
            code: r.code,
          }
    ),
    provenance,
  };
}
