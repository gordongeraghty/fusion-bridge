import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSensitiveFilePath } from "./redact.mjs";

const IMAGE_MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".ico": "image/x-icon",
});

const GENERAL_MIME_BY_EXT = Object.freeze({
  ...IMAGE_MIME_BY_EXT,
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/plain",
  ".py": "text/plain",
  ".yaml": "text/plain",
  ".yml": "text/plain",
  ".toml": "text/plain",
  ".ini": "text/plain",
});

const SENSITIVE_DIR_NAMES = new Set([".ssh", ".gnupg", ".aws"]);

function resolveWithExistingAncestor(targetAbsPath) {
  if (fs.existsSync(targetAbsPath)) {
    return fs.realpathSync(targetAbsPath);
  }

  const tailSegments = [];
  let current = targetAbsPath;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return path.normalize(targetAbsPath);
    }
    tailSegments.unshift(path.basename(current));
    current = parent;
    if (fs.existsSync(current)) {
      const realAncestor = fs.realpathSync(current);
      return path.join(realAncestor, ...tailSegments);
    }
  }
}

function hasSensitiveSegment(filePath) {
  if (isSensitiveFilePath(filePath)) {
    return true;
  }
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIR_NAMES.has(lower) || isSensitiveFilePath(lower)) {
      return true;
    }
  }
  return false;
}

function isPathInsideRoot(resolvedTarget, resolvedRoot) {
  const isWin = process.platform === "win32";
  const lhsRoot = isWin ? resolvedRoot.toLowerCase() : resolvedRoot;
  const lhsTarget = isWin ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(lhsRoot, lhsTarget);

  if (!rel || rel.length === 0) {
    // Target equals the root directory itself, not a file inside root
    return false;
  }
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

/**
 * Validates a local file/image path against approved root directories.
 * Blocks `..` traversal, symlink escapes outside allowedRoots, UNC network shares,
 * and sensitive credential files (.env*, *.pem, *.key, id_rsa, id_ed25519, etc.).
 *
 * @param {string} targetPath
 * @param {{ allowedRoots?: string[], allowImagesOnly?: boolean, mustExist?: boolean, baseDir?: string }} options
 * @returns {{ ok: boolean, resolvedPath?: string, mimeType?: string, reason?: string }}
 */
export function validateLocalFilePath(targetPath, options = {}) {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    return { ok: false, reason: "Target file path must be a non-empty string." };
  }
  if (targetPath.includes("\0")) {
    return { ok: false, reason: "Target file path must not contain null bytes." };
  }

  const trimmed = targetPath.trim();
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    return { ok: false, reason: "URI schemes are not permitted; provide a local filesystem path." };
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    return { ok: false, reason: "UNC / network share paths are forbidden." };
  }
  const withoutDrive = /^[A-Za-z]:(?:[\\/]|$)/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (withoutDrive.includes(":")) {
    return {
      ok: false,
      reason: "Alternate data streams and colon characters in file paths are forbidden.",
    };
  }

  const hasExplicitTraversal = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed);
  const rawRoots =
    options.allowedRoots === undefined
      ? hasExplicitTraversal
        ? [process.cwd()]
        : [process.cwd(), os.tmpdir()]
      : options.allowedRoots;
  if (!Array.isArray(rawRoots) || rawRoots.length === 0) {
    return { ok: false, reason: "No allowedRoots directories configured." };
  }

  const resolvedRoots = [];
  for (const root of rawRoots) {
    if (typeof root !== "string" || root.trim().length === 0) {
      continue;
    }
    const absRoot = path.resolve(root.trim());
    resolvedRoots.push(resolveWithExistingAncestor(absRoot));
  }
  if (resolvedRoots.length === 0) {
    return { ok: false, reason: "No valid allowedRoots directories configured." };
  }

  if (hasSensitiveSegment(trimmed)) {
    return {
      ok: false,
      reason: `Access to sensitive file "${path.basename(trimmed)}" is blocked by Layer-1 path guard.`,
    };
  }

  const baseDir =
    typeof options.baseDir === "string" && options.baseDir.trim().length > 0
      ? path.resolve(options.baseDir.trim())
      : resolvedRoots[0];

  const lexicalTarget = path.resolve(baseDir, trimmed);
  if (hasSensitiveSegment(lexicalTarget)) {
    return {
      ok: false,
      reason: `Access to sensitive file "${path.basename(lexicalTarget)}" is blocked by Layer-1 path guard.`,
    };
  }

  const exists = fs.existsSync(lexicalTarget);
  if (options.mustExist && !exists) {
    return { ok: false, reason: `File does not exist: "${trimmed}".` };
  }

  const resolvedPath = resolveWithExistingAncestor(lexicalTarget);
  if (hasSensitiveSegment(resolvedPath)) {
    return {
      ok: false,
      reason: `Access to sensitive target "${path.basename(resolvedPath)}" is blocked by Layer-1 path guard.`,
    };
  }

  const withinApprovedRoot = resolvedRoots.some((root) => isPathInsideRoot(resolvedPath, root));
  if (!withinApprovedRoot) {
    return {
      ok: false,
      reason: "Path resolves outside approved workspace root directories.",
    };
  }

  if (exists) {
    let stat;
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      return { ok: false, reason: "Unable to stat resolved file path." };
    }
    if (!stat.isFile()) {
      return { ok: false, reason: "Target path must refer to a regular file, not a directory." };
    }
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const allowImagesOnly = Boolean(options.allowImagesOnly);

  if (allowImagesOnly) {
    const imageMime = IMAGE_MIME_BY_EXT[ext];
    if (!imageMime) {
      return {
        ok: false,
        reason: `File extension "${ext || "(none)"}" is not an allowed image format (allowImagesOnly=true).`,
      };
    }
    return {
      ok: true,
      resolvedPath,
      mimeType: imageMime,
    };
  }

  const mimeType = GENERAL_MIME_BY_EXT[ext] ?? "application/octet-stream";
  return {
    ok: true,
    resolvedPath,
    mimeType,
  };
}
