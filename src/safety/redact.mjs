import path from "node:path";

const SENSITIVE_FILE_HEADER_RE = /^diff --git\s+"?a\/(.+?)"?\s+"?b\/(.+?)"?$/i;

const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const SENSITIVE_CREDENTIAL_FILENAMES = new Set([
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".htpasswd",
  ".dockercfg",
  ".vault-token",
  "application_default_credentials.json",
]);

// Escape sequences that can end right where a token begins, as in JSON-escaped text, URLs and
// terminal output. The letter or digit that ends one hides the word boundary.
// The \x60 forms are PowerShell's backtick escapes.
const ESCAPE = String.raw`\\[nrtbfv]|\x60[nrt]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|%(?:25){0,3}[0-9A-Fa-f]{2}|\[[0-9;]*[mK]`;
const ESCAPE_RE = new RegExp(ESCAPE);
// A line break written out, as it appears in a regex.
const BREAK = String.raw`(?:[nr]|u000[aAdD]|x0[aAdD])`;
// A name is read in two steps: look ahead once for the keyword, then take the whole name. Matching
// "parts, keyword, parts" directly tries every split, which takes seconds on a long hostile name.
// A length limit would also be fast, but would leave the value of a longer name in view.
const SECRET_NAME = String.raw`(?=(?:[A-Z0-9]+_)*?(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|AUTH_KEY)(?![A-Z0-9]))(?:[A-Z0-9]+_)*[A-Z0-9]+`;
// The same for names in any case, inside a longer word. It must be used with the "i" flag.
const KEYWORD_WORD = String.raw`\b(?=[A-Za-z0-9_]*?(?:secret|token(?!s\b|_type\b|_count\b|_limit\b|_budget\b)|password|passwd|api_?key|private_?key|access_?key|client_?secret|auth_?key))[A-Za-z0-9_]+(?![A-Za-z0-9_])`;

// The token rules, anchored by `start`.
function tokenRules(start) {
  const rule = (body, flags = "g") => new RegExp(start + body.source, flags);
  return {
    dbUri: rule(/(?:postgres(?:ql)?|mongodb(?:\+srv)?|mysql|rediss?):(?:\\{0,32}\/){2}[^\s'"`<>]+/, "gi"),
    jwt: rule(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/),
    stripe: rule(/(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/),
    slack: rule(/xox[bpars]-[A-Za-z0-9-]{10,}\b/),
    huggingface: rule(/hf_[A-Za-z0-9]{12,}\b/),
    anthropic: rule(/sk-ant-[A-Za-z0-9_-]{12,}\b/),
    openai: rule(/sk-(?!ant-)[A-Za-z0-9_-]{16,}\b/),
    github: rule(/gh[pousr]_[A-Za-z0-9]{16,}\b/),
    githubPat: rule(/github_pat_[A-Za-z0-9_]{16,}\b/),
    googleAiza: rule(/AIza[0-9A-Za-z_-]{20,}\b/),
    googleAq: rule(/AQ\.[0-9A-Za-z_-]{20,}\b/),
    aws: rule(/(?:AKIA|ASIA)[0-9A-Z]{16}\b/),
    nvidia: rule(/nvapi-[A-Za-z0-9_-]{16,}\b/),
    groq: rule(/gsk_[A-Za-z0-9]{16,}\b/),
    opencode: rule(/oc_[A-Za-z0-9]{2,8}_[A-Za-z0-9]{8,}_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/),
    bearer: rule(/(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/, "gi"),
    // The lookahead leaves an empty "\nNAME=\n" alone, so the next line is not taken as its value.
    envAssign: new RegExp(
      start +
        String.raw`(${SECRET_NAME}=)(?!(?<=(?<!\\)(\\+)${BREAK}[A-Z0-9_]{1,128}=)\2${BREAK})` +
        String.raw`([^\s'"\x60\r\n,;]{6,})`,
      "g"
    ),
  };
}
const AT_WORD_BOUNDARY = tokenRules(String.raw`\b`);
const AFTER_ESCAPE = tokenRules(`(?<=${ESCAPE})`);
// A forward match is much faster than a lookbehind, so most text skips the second set of rules.
const TOKEN_AFTER_ESCAPE_RE = new RegExp(
  String.raw`(?:${ESCAPE})(?:postgres|mongodb|mysql|redis|eyJ|sk|rk_|xox|hf_|gh|gi|AIza|AQ\.|AKIA|ASIA|nvapi-|gsk_|oc_|Bearer|[A-Z0-9_]*=)`,
  "i"
);
const SECRET_KEYWORD_RE = /SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY/;

// NAME: value or NAME = value right after an escaped line break (group 1 is its backslash run) or a
// double quote (group 2 is the run before it). `sign` matches what stands between name and value.
const lineAssign = (sign) =>
  new RegExp(
    String.raw`(?<=(?<!\\)(\\+)${BREAK}|(\\*)")(?:\s|\\+t)*(?:[+-]\s*)?(?:export\s+)?${SECRET_NAME}${sign}`,
    "g"
  );
const ESCAPED_LINE_ASSIGN_RE = lineAssign(String.raw`\s*[:=]\s*`);
// With a written tab before the sign.
const TAB_LINE_ASSIGN_RE = lineAssign(String.raw`\s*\\+t(?:\s|\\+t)*[:=]\s*`);

// NAME=value or NAME: value on a line of its own.
const ENV_LINE_RE = new RegExp(
  String.raw`(^|\n)([+-]?\s*(?:export\s+)?${SECRET_NAME}\s*[:=]\s*)(\S[^\r\n]*)`,
  "g"
);
// name = "value" in code and config.
const QUOTED_RE = new RegExp(
  String.raw`(${KEYWORD_WORD}['"\x60]?\s*[:=]\s*)(['"\x60])([^'"\x60\r\n]{8,})\2`,
  "gi"
);
// Quotes may carry backslashes, as in JSON inside a string. The cap keeps matching fast.
const escapedQuoted = (sign) =>
  new RegExp(
    String.raw`(${KEYWORD_WORD}(?:\\{0,32}['"\x60])?${sign})(\\{0,32}['"\x60])([^'"\x60\r\n]{8,})\2`,
    "gi"
  );
const ESCAPED_QUOTED_RE = escapedQuoted(String.raw`\s*[:=]\s*`);
// With a written tab before the sign, or a written tab or line break after it.
const TAB_QUOTED_RE = escapedQuoted(String.raw`(?:\s|\\{1,32}t)*[:=](?:\s|\\{1,32}[nrt])*`);
// "Bearer", a written tab, then the token.
const TAB_BEARER_RE = new RegExp(
  String.raw`((?:\b|(?<=${ESCAPE}))Bearer\s*\\{1,32}t(?:\s|\\{1,32}t)*)[A-Za-z0-9._~+/=-]{16,}`,
  "gi"
);

// A value that is nothing but an earlier placeholder.
const PLACEHOLDER_ONLY_RE =
  /^(?:\\*["'`])?(?:Bearer\s+)?\[REDACTED_[A-Z_]+\](?:\\*["'`])?[.,;)}\]]*\\*$/;

function countTrailingBackslashes(value) {
  let count = 0;
  while (value[value.length - 1 - count] === "\\") {
    count += 1;
  }
  return count;
}

// Before a quote, an odd run of backslashes escapes it. Keep the run so JSON still parses.
function escapingBackslashes(value, next) {
  const count = countTrailingBackslashes(value);
  return next === '"' && count % 2 === 1 ? "\\".repeat(count) : "";
}

// Whether the first escaped line of a value is only a placeholder.
const isPlaceholder = (value) => PLACEHOLDER_ONLY_RE.test(value.split(ESCAPE_RE, 1)[0]);

// Where a value in escaped text ends: an escaped or real line break, or the closing quote.
// `level` is the number of backslashes in one escape; more deeply escaped ones are value content.
function escapedValueEnd(text, from, level) {
  // A run of backslashes, then one character that may matter or a stretch of ones that do not.
  const step = /(\\*)([nrux"]|[^\\\r\nnrux"]*)/y;
  step.lastIndex = from;
  for (;;) {
    const at = step.lastIndex;
    const [, slashes, chunk] = step.exec(text);
    if (chunk === "") {
      return at + slashes.length;
    }
    // The lowest set bit of a run gives the nesting level of the escape it ends.
    const count = slashes.length;
    const isBreak =
      chunk === "n" ||
      chunk === "r" ||
      ((chunk === "u" || chunk === "x") &&
        /^(?:u000|x0)[ad]/i.test(text.slice(step.lastIndex - 1, step.lastIndex + 4)));
    const breakLevel = count & -count;
    // A less escaped break belongs to an outer string, so it ends the value too.
    if (isBreak && breakLevel > 0 && breakLevel <= level) {
      return at + count - breakLevel;
    }
    const quoteLevel = (count + 1) & -(count + 1);
    if (chunk === '"' && quoteLevel <= level) {
      return at + count - (quoteLevel - 1);
    }
  }
}

function redactEscapedLineAssignments(text, regex, onMatch) {
  let out = "";
  let done = 0;
  for (const match of text.matchAll(regex)) {
    const start = match.index + match[0].length;
    if (start < done) {
      continue;
    }
    const afterQuote = match[1] === undefined;
    const run = afterQuote ? match[2].length + 1 : match[1].length;
    // The lowest set bit: a literal backslash before the line break does not change the level.
    const end = escapedValueEnd(text, start, run & -run);
    const value = text.slice(start, end);
    // A quote also opens ordinary source strings, so there only one solid word counts.
    if (value === "" || PLACEHOLDER_ONLY_RE.test(value) || (afterQuote && !/^\S{6,}$/.test(value))) {
      continue;
    }
    const placeholder = "[REDACTED_SECRET]";
    onMatch(start, end, placeholder.length);
    out += text.slice(done, start) + placeholder;
    done = end;
  }
  return out + text.slice(done);
}

// Moves each owed position past the edits made before it. `edits` are [start, end, newLength] in
// text order. A position whose quote was itself replaced is dropped.
function moveOwed(owed, edits) {
  // Both lists are in text order, so one walk does it. Looking through every edit for every position
  // takes seconds on large hostile text.
  const moved = [];
  let next = 0;
  let shift = 0;
  for (const { at, count } of owed) {
    for (; next < edits.length && edits[next][1] <= at; next += 1) {
      const [start, end, length] = edits[next];
      shift += length - (end - start);
    }
    if (next === edits.length || edits[next][0] > at) {
      moved.push({ at: at + shift, count });
    }
  }
  return moved;
}

/**
 * Checks whether a file path refers to a sensitive secret/key/env file.
 * Allows safe template files (.env.example, .env.sample, .env.template).
 * @param {string} filePath
 * @returns {boolean}
 */
export function isSensitiveFilePath(filePath) {
  if (typeof filePath !== "string") {
    return false;
  }
  const cleaned = filePath.replace(/^"+|"+$/g, "").replace(/\\/g, "/").trim();
  if (cleaned.length === 0) {
    return false;
  }
  const base = path.posix.basename(cleaned).toLowerCase();
  if (ALLOWED_ENV_TEMPLATES.has(base)) {
    return false;
  }
  if (base === ".env" || base === ".envrc" || /^\.env[._-]/.test(base)) {
    return true;
  }
  if (SENSITIVE_CREDENTIAL_FILENAMES.has(base)) {
    return true;
  }
  if (/\.(pem|key|p12|pfx|kdbx|jks|keystore)$/i.test(base)) {
    return true;
  }
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i.test(base)) {
    return true;
  }
  return false;
}

function stripSensitiveDiffHunksInternal(text) {
  if (typeof text !== "string" || !text.includes("diff --git ")) {
    return { text: typeof text === "string" ? text : "", count: 0 };
  }
  let count = 0;
  const parts = text.split(/(?=^diff --git\s+)/m);
  const nextText = parts
    .map((part) => {
      const firstNewline = part.indexOf("\n");
      const headerLine = (firstNewline === -1 ? part : part.slice(0, firstNewline)).trim();
      const match = headerLine.match(SENSITIVE_FILE_HEADER_RE);
      if (match && (isSensitiveFilePath(match[1]) || isSensitiveFilePath(match[2]))) {
        const replacement = `${headerLine}\n[REDACTED_SENSITIVE_FILE_DIFF]\n`;
        if (part.trim() !== replacement.trim()) {
          count += 1;
        }
        return replacement;
      }
      return part;
    })
    .join("");

  return { text: nextText, count };
}

/**
 * Strips git diff hunks touching sensitive files (.env*, *.pem, *.key, *.p12, *.pfx, SSH keys).
 * @param {string} text
 * @returns {string}
 */
export function stripSensitiveDiffHunks(text) {
  return stripSensitiveDiffHunksInternal(text).text;
}

/**
 * Redacts sensitive diff hunks, private keys, DB connection URIs, JWTs, cloud/SaaS API keys,
 * Bearer tokens, and generic secret/password/token assignments.
 * @param {string} text
 * @returns {{ text: string, redactionsApplied: number, redactionTypes: string[], secretDetected: boolean }}
 */
export function redactSensitiveContent(text) {
  if (typeof text !== "string" || text.length === 0) {
    return {
      text: typeof text === "string" ? text : "",
      redactionsApplied: 0,
      redactionTypes: [],
      secretDetected: false,
    };
  }

  let redactionsApplied = 0;
  const seenTypes = new Set();

  const recordMatch = (type) => {
    redactionsApplied += 1;
    seenTypes.add(type);
  };

  const diffResult = stripSensitiveDiffHunksInternal(text);
  let out = diffResult.text;
  if (diffResult.count > 0) {
    redactionsApplied += diffResult.count;
    seenTypes.add("sensitive_diff_hunk");
  }

  // 1. PEM / OpenSSH / PGP Private Key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    () => {
      recordMatch("private_key");
      return "[REDACTED_PRIVATE_KEY]";
    }
  );

  const redactTokens = (rules) => {
    // 2. Database connection URIs (postgres, postgresql, mongodb, mongodb+srv, mysql, redis, rediss)
    out = out.replace(rules.dbUri, (full, offset, whole) => {
      const kept = escapingBackslashes(full, whole[offset + full.length]);
      const trailingMatch = full.slice(0, full.length - kept.length).match(/[.,;)]+$/);
      const trailing = trailingMatch ? trailingMatch[0] : "";
      recordMatch("db_uri");
      return `[REDACTED_DB_URI]${trailing}${kept}`;
    });

    // 3. JSON Web Tokens (eyJ...)
    out = out.replace(
      rules.jwt,
      () => {
        recordMatch("jwt");
        return "[REDACTED_TOKEN]";
      }
    );

    // 4. Stripe live/test secret & restricted keys
    out = out.replace(rules.stripe, () => {
      recordMatch("stripe_key");
      return "[REDACTED_TOKEN]";
    });

    // 5. Slack tokens (xoxb-, xoxp-, xoxa-, xoxr-, xoxs-)
    out = out.replace(rules.slack, () => {
      recordMatch("slack_token");
      return "[REDACTED_TOKEN]";
    });

    // 6. Hugging Face tokens (hf_)
    out = out.replace(rules.huggingface, () => {
      recordMatch("huggingface_token");
      return "[REDACTED_TOKEN]";
    });

    // 7. Anthropic keys (sk-ant-) — must run before generic sk- OpenAI rule
    out = out.replace(rules.anthropic, () => {
      recordMatch("anthropic_key");
      return "[REDACTED_TOKEN]";
    });

    // 8. OpenAI keys (sk-)
    out = out.replace(rules.openai, () => {
      recordMatch("openai_key");
      return "[REDACTED_TOKEN]";
    });

    // 9. GitHub classic & fine-grained PATs
    out = out.replace(rules.github, () => {
      recordMatch("github_token");
      return "[REDACTED_TOKEN]";
    });
    out = out.replace(rules.githubPat, () => {
      recordMatch("github_token");
      return "[REDACTED_TOKEN]";
    });

    // 10. Google API keys & OAuth tokens
    out = out.replace(rules.googleAiza, () => {
      recordMatch("google_key");
      return "[REDACTED_TOKEN]";
    });
    out = out.replace(rules.googleAq, () => {
      recordMatch("google_key");
      return "[REDACTED_TOKEN]";
    });

    // 11. AWS Access Key IDs
    out = out.replace(rules.aws, () => {
      recordMatch("aws_access_key");
      return "[REDACTED_TOKEN]";
    });

    // 11b. NVIDIA NIM keys (nvapi-) & Groq keys (gsk_)
    out = out.replace(rules.nvidia, () => {
      recordMatch("nvidia_key");
      return "[REDACTED_TOKEN]";
    });
    out = out.replace(rules.groq, () => {
      recordMatch("groq_key");
      return "[REDACTED_TOKEN]";
    });

    // 11c. OpenCode keys (oc_<tag>_<id>_<secret>). Both long parts are required, so names like oc_auto_mode stay.
    out = out.replace(rules.opencode, () => {
      recordMatch("opencode_key");
      return "[REDACTED_TOKEN]";
    });

    // 12. HTTP Authorization Bearer tokens
    out = out.replace(rules.bearer, (full, prefix, token) => {
      if (token.includes("REDACTED_")) {
        return full;
      }
      recordMatch("bearer_token");
      return `${prefix}[REDACTED_TOKEN]`;
    });
  };

  // Pass one: tokens at a word boundary. Pass two, further down, only adds the escaped forms, so it
  // can never leave visible what pass one hides.
  redactTokens(AT_WORD_BOUNDARY);

  // 13. Generic env / config / code secret assignments (skips values already redacted above)
  out = out.replace(ENV_LINE_RE, (full, lead, lhs, rhs) => {
    if (rhs.includes("[REDACTED_")) {
      return full;
    }
    recordMatch("generic_secret");
    return `${lead}${lhs}[REDACTED_SECRET]`;
  });

  out = out.replace(AT_WORD_BOUNDARY.envAssign, (full, lhs, run, rhs, offset, whole) => {
    if (rhs.includes("[REDACTED_")) {
      return full;
    }
    recordMatch("generic_secret");
    return `${lhs}[REDACTED_SECRET]${escapingBackslashes(rhs, whole[offset + full.length])}`;
  });

  out = out.replace(QUOTED_RE, (full, lhs, quote, rhs) => {
    if (rhs.includes("[REDACTED_")) {
      return full;
    }
    recordMatch("generic_secret");
    return `${lhs}${quote}[REDACTED_SECRET]${quote}`;
  });

  // Pass two: tokens right after an escape sequence, then assignments in escaped text.
  const hasEscapedToken = TOKEN_AFTER_ESCAPE_RE.test(out);
  if (hasEscapedToken) {
    redactTokens(AFTER_ESCAPE);
  }

  // Backslashes still to be added before closing quotes, so that JSON still parses. They go in last:
  // adding them now would move where the later rules think a value ends.
  let owed = [];
  // Replaces like String.replace, and moves the owed positions with the text.
  const replaceTracked = (regex, replacer) => {
    const edits = [];
    out = out.replace(regex, (...args) => {
      const full = args[0];
      const offset = args[args.length - 2];
      const next = replacer(...args);
      if (next !== full) {
        edits.push([offset, offset + full.length, next.length]);
      }
      return next;
    });
    owed = moveOwed(owed, edits);
  };

  // A quoted value. `lhsFilter` limits a later run to the forms that only that run can read.
  const redactQuoted = (regex, lhsFilter) => {
    const added = [];
    let grown = 0;
    replaceTracked(regex, (full, lhs, quote, rhs, offset) => {
      if ((lhsFilter && !lhsFilter.test(lhs)) || isPlaceholder(rhs)) {
        return full;
      }
      recordMatch("generic_secret");
      // The quote that ended the match may be escaped less or more than the opening one, as when it
      // belongs to an outer string or is a quote inside the text. Close the way it was escaped.
      let close = quote;
      let missing = 0;
      const run = countTrailingBackslashes(rhs) + quote.length - 1;
      const closeLevel = (run + 1) & -(run + 1);
      const openLevel = quote.length & -quote.length;
      if (closeLevel < openLevel) {
        close = "\\".repeat(closeLevel - 1) + quote.slice(-1);
      } else if (closeLevel > openLevel && quote.endsWith('"')) {
        missing = run - (quote.length - 1);
      }
      const next = `${lhs}${quote}[REDACTED_SECRET]${close}`;
      if (missing > 0) {
        added.push({ at: offset + grown + next.length - 1, count: missing });
      }
      grown += next.length - full.length;
      return next;
    });
    owed = owed.concat(added).sort((a, b) => a.at - b.at);
  };

  const redactLines = (regex) => {
    const edits = [];
    out = redactEscapedLineAssignments(out, regex, (start, end, length) => {
      recordMatch("generic_secret");
      edits.push([start, end, length]);
    });
    owed = moveOwed(owed, edits);
  };

  // This must run before the unquoted rules, which would cut a quoted value short.
  redactQuoted(ESCAPED_QUOTED_RE);

  // Escaped lines run before NAME=value, which would take the following lines with it.
  if (SECRET_KEYWORD_RE.test(out)) {
    redactLines(ESCAPED_LINE_ASSIGN_RE);
  }
  if (hasEscapedToken) {
    const { envAssign } = AFTER_ESCAPE;
    replaceTracked(envAssign, (full, lhs, run, rhs, offset, whole) => {
      if (isPlaceholder(rhs)) {
        return full;
      }
      recordMatch("generic_secret");
      return `${lhs}[REDACTED_SECRET]${escapingBackslashes(rhs, whole[offset + full.length])}`;
    });
  }

  // Last: written tabs and line breaks around "=", ":" and after "Bearer". These run after every
  // other rule, so they can only hide more. Run earlier, their placeholders would make the rules
  // above skip a whole value and leave the rest of it in view.
  if (out.includes("\\")) {
    redactQuoted(TAB_QUOTED_RE, /\\[nrt]/);
    if (SECRET_KEYWORD_RE.test(out)) {
      redactLines(TAB_LINE_ASSIGN_RE);
    }
    replaceTracked(TAB_BEARER_RE, (full, prefix) => {
      recordMatch("bearer_token");
      return `${prefix}[REDACTED_TOKEN]`;
    });
  }

  // Built from pieces in one go: copying the whole text once per position takes seconds.
  const pieces = [];
  let copied = 0;
  for (const { at, count } of owed) {
    pieces.push(out.slice(copied, at), "\\".repeat(count));
    copied = at;
  }
  out = pieces.join("") + out.slice(copied);

  return {
    text: out,
    redactionsApplied,
    redactionTypes: Array.from(seenTypes),
    secretDetected: redactionsApplied > 0,
  };
}
