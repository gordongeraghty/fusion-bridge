import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomicWithBackup } from "./atomic_write.mjs";

export const SUPPORTED_HOSTS = Object.freeze(["opencode"]);
export const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";
export const DEFAULT_LLAMA_URL = "http://127.0.0.1:8080/v1";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolves the OpenCode config file path (.jsonc preferred, or existing .json).
 */
export function resolveOpenCodeConfigPath({
  project = false,
  cwd = process.cwd(),
  homeDir = os.homedir(),
} = {}) {
  const baseDir = project ? path.resolve(cwd) : path.join(path.resolve(homeDir), ".config", "opencode");
  const jsoncPath = path.join(baseDir, "opencode.jsonc");
  const jsonPath = path.join(baseDir, "opencode.json");
  if (!fs.existsSync(jsoncPath) && fs.existsSync(jsonPath)) {
    return jsonPath;
  }
  return jsoncPath;
}

/**
 * Strips // line comments, /* * / block comments, and trailing commas outside string literals.
 */
export function stripJsoncCommentsAndTrailingCommas(text) {
  const input = String(text ?? "");
  let stripped = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        stripped += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n" || ch === "\r") {
        stripped += ch;
      }
      continue;
    }

    if (inString) {
      stripped += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }

    if (ch === "\"") {
      inString = true;
      stripped += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    stripped += ch;
  }

  // Second pass: remove trailing commas before '}' or ']' outside string literals.
  let result = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) {
        j += 1;
      }
      if (stripped[j] === "}" || stripped[j] === "]") {
        continue;
      }
    }
    result += ch;
  }

  return result;
}

/**
 * Parses JSON or JSONC into a JS value.
 */
export function parseJsonc(text) {
  const cleaned = stripJsoncCommentsAndTrailingCommas(text);
  return JSON.parse(cleaned);
}

function hasJsoncComments(text) {
  const input = String(text ?? "");
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "/" && (next === "/" || next === "*")) {
      return true;
    }
  }
  return false;
}

/**
 * Builds the OpenCode MCP entry for fusion-bridge (v2 by default, legacy v1 when legacy: true).
 */
export function buildOpenCodeMcpEntry(options = {}) {
  const env = options.env ?? process.env;
  const legacy = Boolean(options.legacy);
  const offline = Boolean(options.offline);
  const llamaUrl =
    typeof options.llamaUrl === "string" && options.llamaUrl.trim()
      ? options.llamaUrl.trim()
      : typeof env?.FUSION_LLAMA_URL === "string" && env.FUSION_LLAMA_URL.trim()
        ? env.FUSION_LLAMA_URL.trim()
        : DEFAULT_LLAMA_URL;
  const environment = {
    FUSION_LLAMA_URL: llamaUrl,
    ...(offline ? { FUSION_OFFLINE: "1" } : {}),
  };

  if (legacy) {
    return {
      type: "local",
      command: ["npx", "-y", "fusion-bridge"],
      enabled: true,
      environment,
    };
  }

  return {
    type: "local",
    command: ["npx", "-y", "fusion-bridge"],
    disabled: false,
    environment,
  };
}

function skipWhitespaceAndComments(text, startIdx, limitIdx = text.length) {
  let i = startIdx;
  while (i < limitIdx) {
    const ch = text[i];
    const next = text[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < limitIdx && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < limitIdx && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function findRootOpenBrace(text) {
  const idx = skipWhitespaceAndComments(text, 0, text.length);
  return text[idx] === "{" ? idx : -1;
}

function findMatchingDelimiter(text, openIdx, openChar, closeChar) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findValueEnd(text, valStart, objCloseIdx) {
  const ch = text[valStart];
  if (ch === "{") {
    const end = findMatchingDelimiter(text, valStart, "{", "}");
    return end === -1 ? -1 : end + 1;
  }
  if (ch === "[") {
    const end = findMatchingDelimiter(text, valStart, "[", "]");
    return end === -1 ? -1 : end + 1;
  }
  if (ch === "\"") {
    let i = valStart + 1;
    let esc = false;
    while (i < objCloseIdx) {
      if (esc) esc = false;
      else if (text[i] === "\\") esc = true;
      else if (text[i] === "\"") return i + 1;
      i += 1;
    }
    return -1;
  }
  let i = valStart;
  while (i < objCloseIdx) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "," || c === "}" || /\s/.test(c) || (c === "/" && (next === "/" || next === "*"))) {
      return i;
    }
    i += 1;
  }
  return i;
}

function findTopLevelPropertyValueSpan(text, objOpenIdx, objCloseIdx, targetKey) {
  let depth = 0;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = objOpenIdx + 1; i < objCloseIdx; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    if (ch === "{" || ch === "[") {
      depth += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth -= 1;
      continue;
    }

    if (ch === "\"") {
      const strStart = i;
      i += 1;
      let esc = false;
      while (i < objCloseIdx) {
        const c = text[i];
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === "\"") break;
        i += 1;
      }
      const strEnd = i;
      if (depth === 0) {
        let keyName = null;
        try {
          keyName = JSON.parse(text.slice(strStart, strEnd + 1));
        } catch {
          keyName = null;
        }
        if (keyName === targetKey) {
          let j = skipWhitespaceAndComments(text, strEnd + 1, objCloseIdx);
          if (text[j] === ":") {
            j = skipWhitespaceAndComments(text, j + 1, objCloseIdx);
            const valEnd = findValueEnd(text, j, objCloseIdx);
            if (valEnd !== -1) {
              return { start: j, end: valEnd, isObject: text[j] === "{" };
            }
          }
        }
      }
    }
  }
  return null;
}

function indentMultiline(jsonText, baseIndent, eol) {
  return jsonText
    .split("\n")
    .map((line, idx) => (idx === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}

function findLastSignificantTokenIndex(text, openIdx, closeIdx) {
  let lastIdx = -1;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let escaped = false;

  for (let i = openIdx + 1; i < closeIdx; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      lastIdx = i;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      lastIdx = i;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastIdx = i;
    }
  }
  return lastIdx;
}

function insertPropertyIntoObjectSpan(text, openIdx, closeIdx, propKey, valueJson, indent, eol) {
  const entryText = `${indent}${JSON.stringify(propKey)}: ${indentMultiline(valueJson, indent, eol)}`;
  const lastTokenIdx = findLastSignificantTokenIndex(text, openIdx, closeIdx);

  if (lastTokenIdx === -1) {
    // Empty object (possibly containing comments): insert before closing brace without deleting comments.
    const beforeClose = text.slice(0, closeIdx).replace(/[ \t]+$/, "");
    const afterClose = text.slice(closeIdx);
    const needsLeadingNewline = beforeClose.length > 0 && !beforeClose.endsWith("\n");
    const closingIndent = indent.length >= 2 ? indent.slice(0, -2) : "";
    return `${beforeClose}${needsLeadingNewline ? eol : ""}${entryText}${eol}${closingIndent}${afterClose}`;
  }

  const needsComma = text[lastTokenIdx] !== ",";
  const commaPos = lastTokenIdx + 1;
  let lineEnd = commaPos;
  while (lineEnd < closeIdx && text[lineEnd] !== "\r" && text[lineEnd] !== "\n") {
    lineEnd += 1;
  }
  const prefix = text.slice(0, commaPos) + (needsComma ? "," : "") + text.slice(commaPos, lineEnd);
  const suffix = text.slice(lineEnd);
  return `${prefix}${eol}${entryText}${suffix}`;
}

function detectLegacyOpenCodeMcp(parsed) {
  if (!isPlainObject(parsed?.mcp)) return false;
  if (isPlainObject(parsed.mcp.servers)) return false;
  return Object.keys(parsed.mcp).some((key) => key !== "servers" && key !== "timeout");
}

function isPrebuiltOpenCodeEntry(value) {
  return (
    isPlainObject(value) &&
    typeof value.type === "string" &&
    Array.isArray(value.command)
  );
}

function resolveOpenCodeEntry(entryOrOptions, isLegacy) {
  if (!isPrebuiltOpenCodeEntry(entryOrOptions)) {
    const opts = isPlainObject(entryOrOptions) ? entryOrOptions : {};
    return buildOpenCodeMcpEntry({ ...opts, legacy: isLegacy });
  }
  const { enabled, disabled, ...rest } = entryOrOptions;
  const out = {};
  if (Object.hasOwn(rest, "type")) out.type = rest.type;
  if (Object.hasOwn(rest, "command")) out.command = rest.command;
  if (isLegacy) {
    out.enabled =
      typeof enabled === "boolean"
        ? enabled
        : typeof disabled === "boolean"
          ? !disabled
          : true;
  } else {
    out.disabled =
      typeof disabled === "boolean"
        ? disabled
        : typeof enabled === "boolean"
          ? !enabled
          : false;
  }
  for (const [k, v] of Object.entries(rest)) {
    if (k !== "type" && k !== "command") {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Merges fusion-bridge into existing OpenCode JSON or JSONC text without destroying comments.
 */
export function mergeOpenCodeConfigText(existingText, entryOrOptions) {
  if (existingText === null || existingText === undefined || String(existingText).trim() === "") {
    const entry = resolveOpenCodeEntry(entryOrOptions, false);
    const fresh = {
      $schema: OPENCODE_SCHEMA_URL,
      mcp: {
        servers: {
          "fusion-bridge": entry,
        },
      },
    };
    return {
      ok: true,
      content: `${JSON.stringify(fresh, null, 2)}\n`,
      config: fresh,
    };
  }

  let parsed;
  try {
    parsed = parseJsonc(existingText);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse existing OpenCode config as JSON/JSONC: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: "Existing OpenCode config root must be a JSON object.",
    };
  }

  if (parsed.mcp !== undefined && !isPlainObject(parsed.mcp)) {
    return {
      ok: false,
      error: 'Existing OpenCode config "mcp" field must be an object.',
    };
  }

  if (parsed.mcp?.servers !== undefined && !isPlainObject(parsed.mcp.servers)) {
    return {
      ok: false,
      error: 'Existing OpenCode config "mcp.servers" field must be an object.',
    };
  }

  const isLegacy = detectLegacyOpenCodeMcp(parsed);
  const entry = resolveOpenCodeEntry(entryOrOptions, isLegacy);

  if (!hasJsoncComments(existingText)) {
    const mergedMcp = isLegacy
      ? {
          ...(parsed.mcp ?? {}),
          "fusion-bridge": entry,
        }
      : {
          ...(parsed.mcp ?? {}),
          servers: {
            ...(parsed.mcp?.servers ?? {}),
            "fusion-bridge": entry,
          },
        };
    const merged = {
      ...parsed,
      ...(parsed.$schema ? {} : { $schema: OPENCODE_SCHEMA_URL }),
      mcp: mergedMcp,
    };
    return {
      ok: true,
      content: `${JSON.stringify(merged, null, 2)}\n`,
      config: merged,
    };
  }

  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  let nextText = existingText;
  let rootOpen = findRootOpenBrace(nextText);
  let rootClose = rootOpen !== -1 ? findMatchingDelimiter(nextText, rootOpen, "{", "}") : -1;
  if (rootOpen === -1 || rootClose === -1) {
    return {
      ok: false,
      error: "Malformed JSONC object boundaries; refusing destructive overwrite.",
    };
  }

  if (!Object.hasOwn(parsed, "$schema")) {
    nextText = insertPropertyIntoObjectSpan(
      nextText,
      rootOpen,
      rootClose,
      "$schema",
      JSON.stringify(OPENCODE_SCHEMA_URL),
      "  ",
      eol
    );
    rootOpen = findRootOpenBrace(nextText);
    rootClose = rootOpen !== -1 ? findMatchingDelimiter(nextText, rootOpen, "{", "}") : -1;
  }

  const entryJson = JSON.stringify(entry, null, 2);
  const mcpSpan = findTopLevelPropertyValueSpan(nextText, rootOpen, rootClose, "mcp");

  if (mcpSpan && mcpSpan.isObject) {
    if (isLegacy) {
      const fbSpan = findTopLevelPropertyValueSpan(
        nextText,
        mcpSpan.start,
        mcpSpan.end - 1,
        "fusion-bridge"
      );
      if (fbSpan) {
        nextText =
          nextText.slice(0, fbSpan.start) +
          indentMultiline(entryJson, "    ", eol) +
          nextText.slice(fbSpan.end);
      } else {
        nextText = insertPropertyIntoObjectSpan(
          nextText,
          mcpSpan.start,
          mcpSpan.end - 1,
          "fusion-bridge",
          entryJson,
          "    ",
          eol
        );
      }
    } else {
      const serversSpan = findTopLevelPropertyValueSpan(
        nextText,
        mcpSpan.start,
        mcpSpan.end - 1,
        "servers"
      );
      if (serversSpan && serversSpan.isObject) {
        const fbSpan = findTopLevelPropertyValueSpan(
          nextText,
          serversSpan.start,
          serversSpan.end - 1,
          "fusion-bridge"
        );
        if (fbSpan) {
          nextText =
            nextText.slice(0, fbSpan.start) +
            indentMultiline(entryJson, "      ", eol) +
            nextText.slice(fbSpan.end);
        } else {
          nextText = insertPropertyIntoObjectSpan(
            nextText,
            serversSpan.start,
            serversSpan.end - 1,
            "fusion-bridge",
            entryJson,
            "      ",
            eol
          );
        }
      } else {
        const serversBlockJson = JSON.stringify({ "fusion-bridge": entry }, null, 2);
        nextText = insertPropertyIntoObjectSpan(
          nextText,
          mcpSpan.start,
          mcpSpan.end - 1,
          "servers",
          serversBlockJson,
          "    ",
          eol
        );
      }
    }
  } else {
    const mcpBlock = isLegacy
      ? { "fusion-bridge": entry }
      : { servers: { "fusion-bridge": entry } };
    const mcpBlockJson = JSON.stringify(mcpBlock, null, 2);
    nextText = insertPropertyIntoObjectSpan(
      nextText,
      rootOpen,
      rootClose,
      "mcp",
      mcpBlockJson,
      "  ",
      eol
    );
  }

  let reparsed;
  try {
    reparsed = parseJsonc(nextText);
  } catch (err) {
    return {
      ok: false,
      error: `Refusing write because merged JSONC failed validation: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const hasEntry = isLegacy
    ? isPlainObject(reparsed?.mcp?.["fusion-bridge"])
    : isPlainObject(reparsed?.mcp?.servers?.["fusion-bridge"]);
  if (!hasEntry) {
    return {
      ok: false,
      error: isLegacy
        ? 'Refusing write because merged JSONC is missing mcp["fusion-bridge"].'
        : 'Refusing write because merged JSONC is missing mcp.servers["fusion-bridge"].',
    };
  }

  return {
    ok: true,
    content: nextText.endsWith("\n") ? nextText : `${nextText}${eol}`,
    config: reparsed,
  };
}

function resolveDefaultHomeDir(env = process.env) {
  return process.platform === "win32"
    ? env?.USERPROFILE ?? env?.HOME ?? os.homedir()
    : env?.HOME ?? env?.USERPROFILE ?? os.homedir();
}

function parseLlamaModelRef(ref) {
  if (typeof ref === "string") {
    const trimmed = ref.trim();
    if (trimmed.toLowerCase().startsWith("llamacpp/")) {
      return trimmed.slice("llamacpp/".length).trim() || null;
    }
    return null;
  }
  if (isPlainObject(ref) && String(ref.providerID ?? "").trim().toLowerCase() === "llamacpp") {
    const model = String(ref.model ?? "").trim();
    return model || null;
  }
  return null;
}

/**
 * Pure read-only validator for a single OpenCode JSON/JSONC config file.
 */
export function inspectOpenCodeConfig(filePath) {
  const resolved = path.resolve(filePath);
  const base = {
    exists: false,
    path: resolved,
    valid: false,
    schema_variant: "none",
    has_fusion_bridge: false,
    enabled: false,
    issues: [],
    warnings: [],
  };

  if (!fs.existsSync(resolved)) {
    return base;
  }
  base.exists = true;

  let rawText;
  try {
    rawText = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    base.issues.push(
      `Unable to read OpenCode config: ${err instanceof Error ? err.message : String(err)}`
    );
    return base;
  }

  let parsed;
  try {
    parsed = parseJsonc(rawText);
  } catch (err) {
    base.issues.push(
      `Malformed JSON/JSONC: ${err instanceof Error ? err.message : String(err)}`
    );
    return base;
  }

  if (!isPlainObject(parsed)) {
    base.issues.push("OpenCode config root must be a JSON object.");
    return base;
  }

  if (Object.hasOwn(parsed, "mcpServers") && !Object.hasOwn(parsed, "mcp")) {
    base.issues.push(
      'Found Claude-style "mcpServers" without OpenCode "mcp" block; run "fusion-bridge init --host opencode".'
    );
  }

  let fbEntry = null;
  if (parsed.mcp !== undefined) {
    if (!isPlainObject(parsed.mcp)) {
      base.issues.push('OpenCode "mcp" field must be an object.');
    } else if (parsed.mcp.servers !== undefined) {
      if (!isPlainObject(parsed.mcp.servers)) {
        base.issues.push('OpenCode "mcp.servers" field must be an object.');
      } else {
        base.schema_variant = "v2";
        if (Object.hasOwn(parsed.mcp.servers, "fusion-bridge")) {
          fbEntry = parsed.mcp.servers["fusion-bridge"];
        }
      }
    } else if (detectLegacyOpenCodeMcp(parsed)) {
      base.schema_variant = "legacy-v1";
      if (Object.hasOwn(parsed.mcp, "fusion-bridge")) {
        fbEntry = parsed.mcp["fusion-bridge"];
      }
    }
  }

  if (fbEntry !== null) {
    base.has_fusion_bridge = true;
    if (!isPlainObject(fbEntry)) {
      base.issues.push('OpenCode "fusion-bridge" MCP entry must be an object.');
    } else {
      if (fbEntry.type !== "local") {
        base.issues.push('OpenCode "fusion-bridge" entry must set type: "local".');
      }
      if (!Array.isArray(fbEntry.command) || fbEntry.command.length === 0) {
        base.issues.push(
          'OpenCode "fusion-bridge" entry must set "command" to a non-empty string array.'
        );
      }
      if (base.schema_variant === "legacy-v1") {
        base.enabled = fbEntry.enabled !== false;
        if (!base.enabled) {
          base.issues.push('OpenCode legacy "fusion-bridge" entry is disabled (enabled: false).');
        }
      } else {
        base.enabled = fbEntry.disabled !== true;
        if (!base.enabled) {
          base.issues.push('OpenCode v2 "fusion-bridge" entry is disabled (disabled: true).');
        }
      }
    }
  }

  // Advisory check for llama-server --models-max 1 VRAM swap thrashing
  const primaryLlama = parseLlamaModelRef(parsed.model);
  const auxRefs = [
    ["small_model", parsed.small_model],
    ["agents.title.model", parsed.agents?.title?.model],
  ];
  if (primaryLlama) {
    for (const [label, ref] of auxRefs) {
      const auxLlama = parseLlamaModelRef(ref);
      if (auxLlama && auxLlama !== primaryLlama) {
        base.warnings.push(
          `model ("llamacpp/${primaryLlama}") and ${label} ("llamacpp/${auxLlama}") differ; pin the same model ID when running llama-server --models-max 1 to avoid VRAM swap thrashing.`
        );
      }
    }
  }

  base.valid = base.issues.length === 0;
  return base;
}

/**
 * Detects existing host MCP config files deterministically with zero network calls.
 */
export function detectHostConfigs({
  cwd = process.cwd(),
  homeDir,
  env = process.env,
} = {}) {
  const effectiveHome = homeDir ?? resolveDefaultHomeDir(env);
  const candidates = [];

  if (typeof env?.OPENCODE_CONFIG === "string" && env.OPENCODE_CONFIG.trim()) {
    candidates.push({ scope: "env", filePath: path.resolve(env.OPENCODE_CONFIG.trim()) });
  }
  const resolvedCwd = path.resolve(cwd);
  candidates.push(
    { scope: "project", filePath: path.join(resolvedCwd, "opencode.jsonc") },
    { scope: "project", filePath: path.join(resolvedCwd, "opencode.json") },
    { scope: "global", filePath: path.join(path.resolve(effectiveHome), ".config", "opencode", "opencode.jsonc") },
    { scope: "global", filePath: path.join(path.resolve(effectiveHome), ".config", "opencode", "opencode.json") }
  );

  const seen = new Set();
  const configs = [];
  for (const cand of candidates) {
    const key = process.platform === "win32" ? cand.filePath.toLowerCase() : cand.filePath;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!fs.existsSync(cand.filePath)) continue;
    configs.push({
      scope: cand.scope,
      ...inspectOpenCodeConfig(cand.filePath),
    });
  }

  return {
    opencode: {
      detected: configs.length > 0,
      configs,
    },
  };
}

/**
 * Runs host-specific MCP onboarding (currently supports "opencode").
 */
export async function runHostInit(options = {}) {
  const host = String(options.host ?? "").trim().toLowerCase();
  const dryRun = Boolean(options.dryRun);
  const project = Boolean(options.project);
  const offline = Boolean(options.offline);
  const json = Boolean(options.json);
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? resolveDefaultHomeDir(env);

  if (!SUPPORTED_HOSTS.includes(host)) {
    const msg = `Unknown host "${options.host}". Supported hosts: ${SUPPORTED_HOSTS.join(", ")}.`;
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, error: msg, errors: [msg] }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${msg}\n`);
    }
    return { ok: false, exitCode: 1, errors: [msg] };
  }

  const targetPath = resolveOpenCodeConfigPath({ project, cwd, homeDir });
  const existed = fs.existsSync(targetPath);
  const existingText = existed ? fs.readFileSync(targetPath, "utf8") : null;
  const merged = mergeOpenCodeConfigText(existingText, {
    env,
    llamaUrl: options.llamaUrl,
    offline,
  });

  if (!merged.ok) {
    if (json) {
      stdout.write(
        `${JSON.stringify(
          { ok: false, error: merged.error, errors: [merged.error], target_path: targetPath },
          null,
          2
        )}\n`
      );
    } else {
      stderr.write(`Error: ${merged.error}\n`);
    }
    return { ok: false, exitCode: 1, targetPath, errors: [merged.error] };
  }

  if (!dryRun) {
    writeFileAtomicWithBackup(targetPath, merged.content);
  }

  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          host,
          dry_run: dryRun,
          project,
          target_path: targetPath,
          existed,
          wrote: !dryRun,
          config: merged.config,
        },
        null,
        2
      )}\n`
    );
  } else {
    const actionLabel = dryRun ? "Dry run (no files written)" : existed ? "Updated" : "Created";
    stdout.write(`${actionLabel} ${host} config at ${targetPath}\n${merged.content}`);
  }

  return {
    ok: true,
    exitCode: 0,
    host,
    dryRun,
    project,
    targetPath,
    existed,
    wrote: !dryRun,
    content: merged.content,
    config: merged.config,
  };
}
