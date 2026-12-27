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

  // 2. Database connection URIs (postgres, postgresql, mongodb, mongodb+srv, mysql, redis, rediss)
  out = out.replace(
    /\b(?:postgres(?:ql)?|mongodb(?:\+srv)?|mysql|rediss?):\/\/[^\s'"`<>]+/gi,
    (full) => {
      const trailingMatch = full.match(/[.,;)]+$/);
      const trailing = trailingMatch ? trailingMatch[0] : "";
      recordMatch("db_uri");
      return `[REDACTED_DB_URI]${trailing}`;
    }
  );

  // 3. JSON Web Tokens (eyJ...)
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
    () => {
      recordMatch("jwt");
      return "[REDACTED_TOKEN]";
    }
  );

  // 4. Stripe live/test secret & restricted keys
  out = out.replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, () => {
    recordMatch("stripe_key");
    return "[REDACTED_TOKEN]";
  });

  // 5. Slack tokens (xoxb-, xoxp-, xoxa-, xoxr-, xoxs-)
  out = out.replace(/\bxox[bpars]-[A-Za-z0-9-]{10,}\b/g, () => {
    recordMatch("slack_token");
    return "[REDACTED_TOKEN]";
  });

  // 6. Hugging Face tokens (hf_)
  out = out.replace(/\bhf_[A-Za-z0-9]{12,}\b/g, () => {
    recordMatch("huggingface_token");
    return "[REDACTED_TOKEN]";
  });

  // 7. Anthropic keys (sk-ant-) — must run before generic sk- OpenAI rule
  out = out.replace(/\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, () => {
    recordMatch("anthropic_key");
    return "[REDACTED_TOKEN]";
  });

  // 8. OpenAI keys (sk-)
  out = out.replace(/\bsk-(?!ant-)[A-Za-z0-9_-]{16,}\b/g, () => {
    recordMatch("openai_key");
    return "[REDACTED_TOKEN]";
  });

  // 9. GitHub classic & fine-grained PATs
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, () => {
    recordMatch("github_token");
    return "[REDACTED_TOKEN]";
  });
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, () => {
    recordMatch("github_token");
    return "[REDACTED_TOKEN]";
  });

  // 10. Google API keys & OAuth tokens
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, () => {
    recordMatch("google_key");
    return "[REDACTED_TOKEN]";
  });
  out = out.replace(/\bAQ\.[0-9A-Za-z_-]{20,}\b/g, () => {
    recordMatch("google_key");
    return "[REDACTED_TOKEN]";
  });

  // 11. AWS Access Key IDs
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, () => {
    recordMatch("aws_access_key");
    return "[REDACTED_TOKEN]";
  });

  // 11b. NVIDIA NIM keys (nvapi-) & Groq keys (gsk_)
  out = out.replace(/\bnvapi-[A-Za-z0-9_-]{16,}\b/g, () => {
    recordMatch("nvidia_key");
    return "[REDACTED_TOKEN]";
  });
  out = out.replace(/\bgsk_[A-Za-z0-9]{16,}\b/g, () => {
    recordMatch("groq_key");
    return "[REDACTED_TOKEN]";
  });

  // 11c. OpenCode keys (oc_<tag>_<id>_<secret>). Both long parts are required, so names like oc_auto_mode stay.
  out = out.replace(/\boc_[A-Za-z0-9]{2,8}_[A-Za-z0-9]{8,}_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/g, () => {
    recordMatch("opencode_key");
    return "[REDACTED_TOKEN]";
  });

  // 12. HTTP Authorization Bearer tokens
  out = out.replace(/\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi, (full, prefix, token) => {
    if (token.includes("REDACTED_")) {
      return full;
    }
    recordMatch("bearer_token");
    return `${prefix}[REDACTED_TOKEN]`;
  });

  // 13. Generic env / config / code secret assignments (skips values already redacted above)
  out = out.replace(
    /(^|\n)([+-]?\s*(?:export\s+)?(?:[A-Z0-9]+_)*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|AUTH_KEY)(?:_[A-Z0-9]+)*\s*[:=]\s*)(\S[^\r\n]*)/g,
    (full, lead, lhs, rhs) => {
      if (rhs.includes("[REDACTED_")) {
        return full;
      }
      recordMatch("generic_secret");
      return `${lead}${lhs}[REDACTED_SECRET]`;
    }
  );

  out = out.replace(
    /(\b(?:[A-Z0-9]+_)*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|AUTH_KEY)(?:_[A-Z0-9]+)*=)([^\s'"`\r\n,;]{6,})/g,
    (full, lhs, rhs) => {
      if (rhs.includes("[REDACTED_")) {
        return full;
      }
      recordMatch("generic_secret");
      return `${lhs}[REDACTED_SECRET]`;
    }
  );

  out = out.replace(
    /(\b[A-Za-z0-9_]*(?:secret|token(?!s\b|_type\b|_count\b|_limit\b|_budget\b)|password|passwd|api_?key|private_?key|access_?key|client_?secret|auth_?key)[A-Za-z0-9_]*['"`]?\s*[:=]\s*)(['"`])([^'"`\r\n]{8,})\2/gi,
    (full, lhs, quote, rhs) => {
      if (rhs.includes("[REDACTED_")) {
        return full;
      }
      recordMatch("generic_secret");
      return `${lhs}${quote}[REDACTED_SECRET]${quote}`;
    }
  );

  return {
    text: out,
    redactionsApplied,
    redactionTypes: Array.from(seenTypes),
    secretDetected: redactionsApplied > 0,
  };
}
