// Reads and edits JSON and JSONC as text, so that comments, order and spacing stay as they were.

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

export function hasJsoncComments(text) {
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

export function findRootOpenBrace(text) {
  const idx = skipWhitespaceAndComments(text, 0, text.length);
  return text[idx] === "{" ? idx : -1;
}

export function findMatchingDelimiter(text, openIdx, openChar, closeChar) {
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

export function findTopLevelPropertyValueSpan(text, objOpenIdx, objCloseIdx, targetKey) {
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

export function indentMultiline(jsonText, baseIndent, eol) {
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

export function insertPropertyIntoObjectSpan(text, openIdx, closeIdx, propKey, valueJson, indent, eol) {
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
