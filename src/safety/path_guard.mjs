import fs from "node:fs";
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

// Credential-store directories: any path segment matching one of these is blocked.
const SENSITIVE_DIR_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".password-store",
  ".terraform.d",
]);

// Credential files that are not covered by the .env* / key / cert rules in redact.mjs.
const SENSITIVE_FILE_NAMES = new Set([
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".htpasswd",
  ".dockercfg",
  ".boto",
  ".s3cfg",
  ".vault-token",
  ".gemrc",
  "kubeconfig",
  "credentials.db",
  "access_tokens.db",
  "application_default_credentials.json",
]);

// Credential directories that live under a parent (e.g. ~/.config/gcloud), matched as consecutive segments.
const SENSITIVE_NESTED_DIRS = [
  [".config", "gcloud"],
  [".config", "gh"],
  [".config", "op"],
  [".config", "pip"],
  [".config", "helm"],
  [".config", "doctl"],
  [".config", "stripe"],
  [".gem", "credentials"],
];

// `.native` returns the full long name on Windows, which is the form the name checks expect.
function resolveWithExistingAncestor(targetAbsPath) {
  if (fs.existsSync(targetAbsPath)) {
    return fs.realpathSync.native(targetAbsPath);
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
      const realAncestor = fs.realpathSync.native(current);
      return path.join(realAncestor, ...tailSegments);
    }
  }
}

function isFilesystemRoot(absPath) {
  return path.dirname(absPath) === absPath;
}

function hasSensitiveSegment(filePath) {
  if (isSensitiveFilePath(filePath)) {
    return true;
  }
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const lowerSegments = segments.map((seg) => seg.toLowerCase());
  for (const lower of lowerSegments) {
    if (
      SENSITIVE_DIR_NAMES.has(lower) ||
      SENSITIVE_FILE_NAMES.has(lower) ||
      isSensitiveFilePath(lower)
    ) {
      return true;
    }
  }
  for (let i = 0; i < lowerSegments.length - 1; i += 1) {
    for (const [parent, child] of SENSITIVE_NESTED_DIRS) {
      if (lowerSegments[i] === parent && lowerSegments[i + 1] === child) {
        return true;
      }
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

  // Default to the workspace only. The system temp directory is shared with other applications
  // (screenshots, caches, other users' files), so it must be opted into explicitly via allowedRoots.
  const rawRoots = options.allowedRoots === undefined ? [process.cwd()] : options.allowedRoots;
  if (!Array.isArray(rawRoots) || rawRoots.length === 0) {
    return { ok: false, reason: "No allowedRoots directories configured." };
  }

  const resolvedRoots = [];
  for (const root of rawRoots) {
    if (typeof root !== "string" || root.trim().length === 0) {
      continue;
    }
    const absRoot = path.resolve(root.trim());
    let resolvedRoot;
    try {
      resolvedRoot = resolveWithExistingAncestor(absRoot);
    } catch {
      continue;
    }
    // Check both forms: the root of a subst or mapped drive can resolve to an ordinary folder.
    if (options.allowedRoots === undefined && (isFilesystemRoot(absRoot) || isFilesystemRoot(resolvedRoot))) {
      return {
        ok: false,
        reason: "Refusing filesystem root as implicit workspace directory; pass explicit allowedRoots.",
      };
    }
    resolvedRoots.push(resolvedRoot);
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

  let resolvedPath;
  try {
    resolvedPath = resolveWithExistingAncestor(lexicalTarget);
  } catch {
    return { ok: false, reason: "Unable to resolve the file path." };
  }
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
      resolvedRoots,
      mimeType: imageMime,
    };
  }

  const mimeType = GENERAL_MIME_BY_EXT[ext] ?? "application/octet-stream";
  return {
    ok: true,
    resolvedPath,
    resolvedRoots,
    mimeType,
  };
}

export const MAX_OFFLOAD_FILES = 32;
export const MAX_SINGLE_FILE_BYTES = 512 * 1024;
export const MAX_TOTAL_FILES_BYTES = 2 * 1024 * 1024;

function isProbablyBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function guardError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Opens a validated file once and reads it through the same file descriptor, closing the
 * check-then-read (TOCTOU) window. After opening, the path is re-validated and must still
 * resolve to the same inode that the descriptor holds; a symlink or file swap between
 * validation and read is rejected instead of followed.
 *
 * @param {typeof fs} fsImpl
 * @param {string} resolvedPath
 * @param {{ label: string, maxFileBytes: number, remainingTotalBytes: number, maxTotalBytes: number, resolvedRoots?: string[], revalidate: () => { ok: boolean, resolvedPath?: string, reason?: string } }} opts
 * @returns {Buffer}
 */
export function readVerifiedFile(fsImpl, resolvedPath, opts) {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = fsImpl.openSync(resolvedPath, fs.constants.O_RDONLY | noFollow);
  } catch (err) {
    throw guardError(
      `${opts.label} rejected: unable to open file safely (${err?.code || "open failed"}).`,
      "PATH_GUARD_BLOCKED"
    );
  }

  try {
    const fdStat = fsImpl.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw guardError(`${opts.label} rejected: target is not a regular file.`, "PATH_GUARD_BLOCKED");
    }

    if (process.platform === "linux" && fsImpl === fs) {
      let fdPath = null;
      try {
        fdPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
      } catch {
        fdPath = null;
      }
      if (fdPath) {
        if (hasSensitiveSegment(fdPath)) {
          throw guardError(
            `${opts.label} rejected: open file descriptor resolves to sensitive target.`,
            "PATH_GUARD_BLOCKED"
          );
        }
        if (
          Array.isArray(opts.resolvedRoots) &&
          opts.resolvedRoots.length > 0 &&
          !opts.resolvedRoots.some((root) => isPathInsideRoot(fdPath, root))
        ) {
          throw guardError(
            `${opts.label} rejected: open file descriptor resolves outside approved workspace roots.`,
            "PATH_GUARD_BLOCKED"
          );
        }
      }
    }

    const recheck = opts.revalidate();
    if (!recheck?.ok || !recheck.resolvedPath) {
      throw guardError(
        `${opts.label} rejected: ${recheck?.reason || "path failed re-validation after open"}`,
        "PATH_GUARD_BLOCKED"
      );
    }
    let pathStat;
    try {
      pathStat = fsImpl.statSync(recheck.resolvedPath);
    } catch {
      pathStat = null;
    }
    const sameResolvedPath =
      process.platform === "win32"
        ? recheck.resolvedPath.toLowerCase() === resolvedPath.toLowerCase()
        : recheck.resolvedPath === resolvedPath;
    if (
      !sameResolvedPath ||
      !pathStat ||
      pathStat.dev !== fdStat.dev ||
      pathStat.ino !== fdStat.ino
    ) {
      throw guardError(
        `${opts.label} rejected: file changed between validation and read.`,
        "PATH_GUARD_BLOCKED"
      );
    }

    if (fdStat.size > opts.maxFileBytes) {
      throw guardError(
        `${opts.label} exceeds max single-file size of ${opts.maxFileBytes} bytes.`,
        "FILE_OFFLOAD_LIMIT_EXCEEDED"
      );
    }
    if (fdStat.size > opts.remainingTotalBytes) {
      throw guardError(
        `Aggregate file_paths size exceeds maximum of ${opts.maxTotalBytes} bytes.`,
        "FILE_OFFLOAD_LIMIT_EXCEEDED"
      );
    }

    // Read at most limit + 1 bytes so growth after fstat is detected without unbounded reads.
    const limit = Math.min(opts.maxFileBytes, opts.remainingTotalBytes);
    const buf = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fsImpl.readSync(fd, buf, offset, buf.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset > limit) {
      throw guardError(
        `${opts.label} grew beyond the allowed size while being read.`,
        "FILE_OFFLOAD_LIMIT_EXCEEDED"
      );
    }
    return buf.subarray(0, offset);
  } finally {
    fsImpl.closeSync(fd);
  }
}

/**
 * Validates, deduplicates, size-caps, and reads local text files for fusion_delegate / fusion_critique.
 * Rejects traversal, sensitive files, binary/image files, and oversized payloads.
 *
 * @param {string[]} filePaths
 * @param {{ allowedRoots?: string[], baseDir?: string, maxFiles?: number, maxFileBytes?: number, maxTotalBytes?: number, fs?: typeof fs }} options
 * @returns {{ loadedFiles: Array<{ requestedPath: string, resolvedPath: string, displayPath: string, bytes: number, text: string }>, mergedText: string, totalBytes: number }}
 */
export function loadGuardedFilePaths(filePaths = [], options = {}) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { loadedFiles: [], mergedText: "", totalBytes: 0 };
  }

  const maxFiles = options.maxFiles ?? MAX_OFFLOAD_FILES;
  const maxFileBytes = options.maxFileBytes ?? MAX_SINGLE_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_FILES_BYTES;
  const fsImpl = options.fs || fs;
  const baseDir =
    typeof options.baseDir === "string" && options.baseDir.trim().length > 0
      ? path.resolve(options.baseDir.trim())
      : process.cwd();
  let canonicalBaseDir = baseDir;
  try {
    canonicalBaseDir = fsImpl.realpathSync.native(baseDir);
  } catch {
    canonicalBaseDir = baseDir;
  }
  if (options.allowedRoots === undefined && (isFilesystemRoot(baseDir) || isFilesystemRoot(canonicalBaseDir))) {
    throw guardError(
      "Refusing filesystem root as implicit workspace directory; pass explicit allowedRoots.",
      "PATH_GUARD_BLOCKED"
    );
  }
  const allowedRoots =
    options.allowedRoots !== undefined ? options.allowedRoots : [baseDir];

  if (filePaths.length > maxFiles) {
    const err = new Error(`file_paths exceeds maximum count of ${maxFiles} file(s).`);
    err.code = "FILE_OFFLOAD_LIMIT_EXCEEDED";
    throw err;
  }

  const seenResolved = new Set();
  const loadedFiles = [];
  let totalBytes = 0;

  for (let i = 0; i < filePaths.length; i += 1) {
    const rawPath = filePaths[i];
    const check = validateLocalFilePath(rawPath, {
      allowedRoots,
      baseDir,
      allowImagesOnly: false,
      mustExist: true,
    });
    if (!check.ok || !check.resolvedPath) {
      const err = new Error(`file_paths[${i}] rejected: ${check.reason || "invalid path"}`);
      err.code = "PATH_GUARD_BLOCKED";
      throw err;
    }

    const ext = path.extname(check.resolvedPath).toLowerCase();
    if (IMAGE_MIME_BY_EXT[ext] || ext === ".pdf" || ext === ".zip" || ext === ".gz" || ext === ".exe" || ext === ".dll" || ext === ".bin") {
      const err = new Error(`file_paths[${i}] rejected: binary/non-text extension "${ext}" is not supported for text offload.`);
      err.code = "BINARY_FILE_REJECTED";
      throw err;
    }

    const dedupeKey = process.platform === "win32" ? check.resolvedPath.toLowerCase() : check.resolvedPath;
    if (seenResolved.has(dedupeKey)) {
      continue;
    }
    seenResolved.add(dedupeKey);

    const rawBuf = readVerifiedFile(fsImpl, check.resolvedPath, {
      label: `file_paths[${i}] ("${rawPath}")`,
      maxFileBytes,
      remainingTotalBytes: maxTotalBytes - totalBytes,
      maxTotalBytes,
      resolvedRoots: check.resolvedRoots,
      revalidate: () =>
        validateLocalFilePath(rawPath, {
          allowedRoots,
          baseDir,
          allowImagesOnly: false,
          mustExist: true,
        }),
    });
    if (isProbablyBinaryBuffer(rawBuf)) {
      const err = new Error(`file_paths[${i}] ("${rawPath}") appears to be binary (contains null bytes).`);
      err.code = "BINARY_FILE_REJECTED";
      throw err;
    }

    totalBytes += rawBuf.length;
    const rel = path.relative(canonicalBaseDir, check.resolvedPath).replace(/\\/g, "/");
    const displayPath = rel && !rel.startsWith("..") ? rel : String(rawPath).replace(/\\/g, "/").trim();
    const text = rawBuf.toString("utf8");

    loadedFiles.push({
      requestedPath: rawPath,
      resolvedPath: check.resolvedPath,
      displayPath,
      bytes: rawBuf.length,
      text,
    });
  }

  const mergedText = [...loadedFiles]
    .sort((a, b) => (a.displayPath < b.displayPath ? -1 : a.displayPath > b.displayPath ? 1 : 0))
    .map((f) => `=== File: ${f.displayPath} ===\n${f.text}`)
    .join("\n\n");

  return { loadedFiles, mergedText, totalBytes };
}
