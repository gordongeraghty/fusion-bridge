import path from "node:path";
import { isLoopbackUrl } from "../safety/ssrf.mjs";

const DIFF_HEADER_RE = /^diff --git\s+"?a\/(.+?)"?\s+"?b\/(.+?)"?$/i;

const LOW_PRIORITY_BASENAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
  "flake.lock",
  "shrinkwrap.yaml",
]);

const LOW_PRIORITY_PATH_RE =
  /(?:^|\/)(?:dist|build|out|coverage|vendor|node_modules|__snapshots__|generated|\.next|\.nuxt)\/|\.(?:min\.(?:js|css)|map|snap|lock|pb\.go|generated\.[a-z0-9]+|d\.ts\.map)$/i;

const SECURITY_PATH_RE =
  /(?:^|\/)(?:auth|security|crypto|secret|secrets|policy|airlock|ssrf|redact|fence|rbac|acl|permission|permissions|middleware|migrations?|sql|dockerfile|\.github\/workflows|\.env|config_schema|path_guard)/i;

const SOURCE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|scala|sh|ps1|sql|vue|svelte)$/i;

const TEST_OR_DOC_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?|docs?)\/|\.(?:test|spec)\.[a-z0-9]+$|\.(?:md|txt|json|ya?ml|toml|ini)$/i;

const SECURITY_CONTENT_RE =
  /\b(?:eval\(|new Function|execFile|spawn\(|child_process|SELECT\s+\S.{0,300}?\sFROM|INSERT\s+INTO|password|secret|token|authorization|bearer|redirect|ssrf|airlock|sanitize|redact|jwt|crypto|hmac|verify|chmod|sql)\b/i;

export const MAGNITUDE_MAX_INPUT_TOKENS = 30_000;

/**
 * Caps context character budget for opt-in backends with strict input ceilings (e.g. magnitude <= 30K tokens).
 */
export function capContextBudgetForBackend(backendOrId, maxChars) {
  let isMagnitude = false;
  if (typeof backendOrId === "string") {
    isMagnitude = backendOrId.trim().toLowerCase() === "magnitude";
  } else if (backendOrId) {
    if (String(backendOrId.backend || backendOrId.id || "").toLowerCase() === "magnitude") {
      isMagnitude = true;
    } else {
      try {
        const parsed = new URL(backendOrId.base_url || "");
        isMagnitude = isLoopbackUrl(backendOrId.base_url) && parsed.port === "10100";
      } catch {
        isMagnitude = false;
      }
    }
  }
  if (isMagnitude) {
    return Math.min(maxChars, MAGNITUDE_MAX_INPUT_TOKENS * 3);
  }
  return maxChars;
}

/**
 * Deterministic token estimator (~4 chars/token for text, ~768 tokens/image).
 */
export function estimateTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

export function estimatePayloadTokens({ task = "", content = "", context = "", images = [] } = {}) {
  const textTokens =
    estimateTokens(String(task)) +
    estimateTokens(String(content)) +
    estimateTokens(String(context));
  const imageCount = Array.isArray(images) ? images.length : 0;
  return textTokens + imageCount * 768;
}

/**
 * Classifies a file path into priority tier (4 = security/critical, 3 = source, 2 = test/doc, 1 = lockfile/generated).
 */
export function classifyFilePriority(filePath = "") {
  const cleaned = String(filePath).replace(/^"+|"+$/g, "").replace(/\\/g, "/").trim();
  const base = path.posix.basename(cleaned).toLowerCase();

  if (LOW_PRIORITY_BASENAMES.has(base) || LOW_PRIORITY_PATH_RE.test(cleaned)) {
    return { priority: 1, category: "generated_or_lockfile", path: cleaned };
  }
  if (SECURITY_PATH_RE.test(cleaned)) {
    return { priority: 4, category: "security_or_policy", path: cleaned };
  }
  if (SOURCE_EXT_RE.test(cleaned) && !TEST_OR_DOC_RE.test(cleaned)) {
    return { priority: 3, category: "source", path: cleaned };
  }
  if (TEST_OR_DOC_RE.test(cleaned)) {
    return { priority: 2, category: "test_or_config", path: cleaned };
  }
  return { priority: 2, category: "other", path: cleaned };
}

function splitUnifiedDiffHunks(text) {
  const parts = text.split(/(?=^diff --git\s+)/m);
  const hunks = [];
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i];
    if (!raw) continue;
    const firstNewline = raw.indexOf("\n");
    const headerLine = (firstNewline === -1 ? raw : raw.slice(0, firstNewline)).trim();
    const match = headerLine.match(DIFF_HEADER_RE);
    if (!match) {
      hunks.push({
        index: i,
        path: "(preamble)",
        priority: 3,
        category: "preamble",
        score: 300,
        text: raw,
      });
      continue;
    }
    const filePath = match[2] || match[1];
    const cls = classifyFilePriority(filePath);
    const hasSecuritySignal = cls.priority >= 2 && SECURITY_CONTENT_RE.test(raw);
    const isBinary = /GIT binary patch|Binary files .+ differ/.test(raw);
    const baseScore = isBinary ? 50 : cls.priority * 100 + (hasSecuritySignal ? 40 : 0);
    hunks.push({
      index: i,
      path: cls.path,
      priority: isBinary ? 1 : cls.priority,
      category: isBinary ? "binary" : cls.category,
      score: baseScore,
      text: raw,
    });
  }
  return hunks;
}

function truncatePlainText(text, maxChars) {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const marker = "\n\n...[TRUNCATED_MIDDLE_TO_FIT_CONTEXT_WINDOW]...\n\n";
  if (maxChars <= marker.length + 32) {
    return { text: text.slice(0, Math.max(0, maxChars)), truncated: true };
  }
  const budget = maxChars - marker.length;
  const headLen = Math.floor(budget * 0.72);
  const tailLen = budget - headLen;
  return {
    text: `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`,
    truncated: true,
  };
}

/**
 * Smart context packer (G4): prioritizes security & source hunks over lockfiles/generated assets.
 */
export function packContent(content, { maxChars = 48000, preserveOrder = true } = {}) {
  const raw = String(content ?? "");
  const originalChars = raw.length;
  if (originalChars <= maxChars) {
    return {
      text: raw,
      truncated: false,
      originalChars,
      packedChars: originalChars,
      keptFiles: [],
      droppedFiles: [],
    };
  }

  if (!raw.includes("diff --git ")) {
    const plain = truncatePlainText(raw, maxChars);
    return {
      text: plain.text,
      truncated: plain.truncated,
      originalChars,
      packedChars: plain.text.length,
      keptFiles: [],
      droppedFiles: [],
    };
  }

  const hunks = splitUnifiedDiffHunks(raw);
  const ranked = [...hunks].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  // Reserve room for omitted-files summary footer
  const footerReserve = Math.min(600, Math.floor(maxChars * 0.1));
  const hunkBudget = Math.max(256, maxChars - footerReserve);

  const selected = [];
  const dropped = [];
  let usedChars = 0;

  for (const hunk of ranked) {
    if (usedChars + hunk.text.length <= hunkBudget) {
      selected.push(hunk);
      usedChars += hunk.text.length;
    } else if (selected.length === 0 || (hunk.priority >= 3 && hunkBudget - usedChars >= 512)) {
      const remaining = hunkBudget - usedChars;
      if (remaining >= 128) {
        const sliced = truncatePlainText(hunk.text, remaining);
        selected.push({ ...hunk, text: sliced.text });
        usedChars += sliced.text.length;
      } else {
        dropped.push(hunk);
      }
    } else {
      dropped.push(hunk);
    }
  }

  if (preserveOrder) {
    selected.sort((a, b) => a.index - b.index);
  }

  let packed = selected.map((h) => h.text).join("");
  const droppedFiles = dropped.map((h) => h.path).filter((p) => p !== "(preamble)");
  const keptFiles = selected.map((h) => h.path).filter((p) => p !== "(preamble)");

  if (droppedFiles.length > 0) {
    const shown = droppedFiles.slice(0, 20).join(", ");
    const extra = droppedFiles.length > 20 ? ` (+${droppedFiles.length - 20} more)` : "";
    const footer = `\n\n[SMART_PACK_OMITTED_${droppedFiles.length}_LOW_PRIORITY_FILES: ${shown}${extra}]`;
    if (packed.length + footer.length <= maxChars) {
      packed += footer;
    }
  }

  return {
    text: packed,
    truncated: dropped.length > 0 || packed.length < originalChars,
    originalChars,
    packedChars: packed.length,
    keptFiles,
    droppedFiles,
  };
}

/**
 * Deterministically deduplicates identical `diff --git` hunks and `=== File: <path> ===` blocks
 * across content/context before budget checks. Never drops a diff hunk against a raw file block.
 */
export function deduplicateDiffAndFileBlocks({ content = "", context = "" } = {}) {
  const seenDiffPaths = new Set();
  const seenFileBlocks = new Set();
  let deduplicatedCount = 0;

  const dedupeText = (rawText) => {
    const str = String(rawText ?? "");
    if (!str) return "";

    let out = str;
    if (out.includes("diff --git ")) {
      // Split at diff --git OR === File: boundaries so a trailing file block is never swallowed by a dropped diff hunk
      const parts = out.split(/(?=^(?:diff --git\s+|=== File: .+ ===$))/m);
      out = parts
        .filter((part) => {
          const firstNl = part.indexOf("\n");
          const header = (firstNl === -1 ? part : part.slice(0, firstNl)).trim();
          const m = header.match(DIFF_HEADER_RE);
          if (!m) return true;
          const key = `${m[1]}->${m[2]}`;
          if (seenDiffPaths.has(key)) {
            deduplicatedCount += 1;
            return false;
          }
          seenDiffPaths.add(key);
          return true;
        })
        .join("");
    }

    if (out.includes("=== File: ")) {
      const fileParts = out.split(/(?=^(?:diff --git\s+|=== File: .+ ===$))/m);
      out = fileParts
        .filter((part) => {
          const firstNl = part.indexOf("\n");
          const header = (firstNl === -1 ? part : part.slice(0, firstNl)).trim();
          const fm = header.match(/^=== File: (.+?) ===$/);
          if (!fm) return true;
          const fileKey = fm[1].trim();
          if (seenFileBlocks.has(fileKey)) {
            deduplicatedCount += 1;
            return false;
          }
          seenFileBlocks.add(fileKey);
          return true;
        })
        .join("")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }

    return out;
  };

  return {
    content: dedupeText(content),
    context: dedupeText(context),
    deduplicatedCount,
  };
}

/**
 * Packs content and context together to fit within a combined character budget while keeping task intact.
 */
export function packRequestContext({ task = "", content = "", context = "", maxChars = 48000 } = {}) {
  const taskStr = String(task ?? "");
  const deduped = deduplicateDiffAndFileBlocks({ content, context });
  const contentStr = deduped.content;
  const contextStr = deduped.context;
  const totalLen = taskStr.length + contentStr.length + contextStr.length;

  if (totalLen <= maxChars) {
    return {
      task: taskStr,
      content: contentStr,
      context: contextStr,
      packed: false,
      keptFiles: [],
      droppedFiles: [],
      originalChars: totalLen,
      packedChars: totalLen,
    };
  }

  const remaining = Math.max(512, maxChars - taskStr.length);
  const contextBudget = contextStr.length > 0
    ? Math.min(contextStr.length, Math.floor(remaining * 0.25))
    : 0;
  const contentBudget = Math.max(256, remaining - contextBudget);

  const packedContent = packContent(contentStr, { maxChars: contentBudget });
  const packedContext = contextStr.length > 0
    ? packContent(contextStr, { maxChars: contextBudget })
    : { text: "", truncated: false, keptFiles: [], droppedFiles: [] };

  const packedChars = taskStr.length + packedContent.text.length + packedContext.text.length;
  return {
    task: taskStr,
    content: packedContent.text,
    context: packedContext.text,
    packed: packedContent.truncated || packedContext.truncated,
    keptFiles: [...packedContent.keptFiles, ...packedContext.keptFiles],
    droppedFiles: [...packedContent.droppedFiles, ...packedContext.droppedFiles],
    originalChars: totalLen,
    packedChars,
  };
}
