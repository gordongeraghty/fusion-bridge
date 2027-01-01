import path from "node:path";

const DIFF_HEADER_RE = /^diff --git\s+"?a\//i;
const DIFF_SECOND_PATH_RE = /\s"?b\//gi;

// The two paths of a "diff --git a/x b/y" line, found in one walk. One regex for both tries every
// split, which takes seconds on a long hostile line.
function diffHeaderPaths(line) {
  const first = DIFF_HEADER_RE.exec(line);
  if (!first) {
    return [];
  }
  DIFF_SECOND_PATH_RE.lastIndex = first[0].length + 1;
  const second = DIFF_SECOND_PATH_RE.exec(line);
  return second ? [line.slice(first[0].length, second.index), line.slice(DIFF_SECOND_PATH_RE.lastIndex)] : [];
}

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
const ESCAPE = String.raw`\\[nrtbfv]|\x60[nrt]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|%(?:25){0,3}[0-9A-Fa-f]{2}|\[(?:[0-9;?]+[A-Za-z]|[mK])`;
const ESCAPE_RE = new RegExp(ESCAPE);
// Octal too, as in "\\012", but only in front of a token: "\\4" can also be a part of a password.
const BEFORE_TOKEN = String.raw`${ESCAPE}|\\[0-7]{1,3}`;
// A line break written out, as it appears in a regex.
const BREAK = String.raw`(?:[nr]|u000[aAdD]|x0[aAdD])`;
// A name is read in two steps: look ahead once for the keyword, then take the whole name. Matching
// "parts, keyword, parts" directly tries every split, which takes seconds on a long hostile name.
// A length limit would also be fast, but would leave the value of a longer name in view.
const SECRET_NAME = String.raw`(?=(?:[A-Z0-9]+_)*?(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|AUTH_KEY)(?![A-Z0-9]))(?:[A-Z0-9]+_)*[A-Z0-9]+`;
// The same for names in any case, inside a longer word. It must be used with the "i" flag.
const KEYWORD_WORD = String.raw`\b(?=[A-Za-z0-9_]*?(?:secret|token(?!s\b|_type\b|_count\b|_limit\b|_budget\b)|password|passwd|api_?key|private_?key|access_?key|client_?secret|auth_?key))[A-Za-z0-9_]+(?![A-Za-z0-9_])`;

// More vendor tokens, as [type, prefix, rest]. Every one has a fixed prefix or structure.
const VENDOR_TOKENS = [
  ["gitlab_token", "gl(?:pat|oas|dt|rtr?|cbt|ptt|ft|imt|agent|wt|soat|ffct|jsrt|hcat)-", "[A-Za-z0-9_.=-]{16,}"],
  ["npm_token", "npm_", "[A-Za-z0-9]{30,}"],
  ["sendgrid_key", String.raw`SG\.`, String.raw`[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`],
  ["shopify_token", "shp(?:at|ss|ca|pa|ua|ut)_", "[A-Za-z0-9]{24,}"],
  ["digitalocean_token", "do[opr]_v1_", "[A-Za-z0-9]{32,}"],
  ["pypi_token", "pypi-", "[A-Za-z0-9_-]{32,}"],
  ["docker_token", "dckr_(?:pat|oat)_", "[A-Za-z0-9_-]{20,}"],
  ["slack_token", String.raw`(?:xapp-|xwfp-|xoxe[.-])`, "[A-Za-z0-9.-]{16,}"],
  ["webhook_url", String.raw`hooks\.slack\.com\/(?:services|workflows|triggers)\/`, "[A-Za-z0-9/_-]{20,}"],
  ["webhook_url", String.raw`discord(?:app)?\.com\/api\/webhooks\/`, "[0-9]{5,}/[A-Za-z0-9_-]{20,}"],
  ["webhook_url", String.raw`webhook\.office\.com\/webhookb2\/`, "[A-Za-z0-9@/_-]{20,}"],
  ["webhook_url", String.raw`hooks\.zapier\.com\/hooks\/catch\/`, "[A-Za-z0-9/_-]{8,}"],
  ["telegram_token", "(?:bot)?[0-9]{8,10}:AA", "[A-Za-z0-9_-]{30,}"],
  ["stripe_key", "(?:whsec_|sk_org_(?:live|test)_)", "[A-Za-z0-9+/=]{20,}"],
  ["vault_token", String.raw`hv[sbr]\.`, "[A-Za-z0-9_-]{20,}"],
  ["google_key", String.raw`(?:GOCSPX-|ya29\.|1\/\/0)`, "[A-Za-z0-9_.-]{20,}"],
  ["cloudflare_token", "cf(?:ut|at|k|ast)_", "[A-Za-z0-9_-]{32,}"],
  ["vercel_token", "vc[piark]_", "[A-Za-z0-9]{24,}"],
  ["databricks_token", "dapi", "[a-f0-9]{32}(?:-[0-9])?"],
  ["linear_key", "lin_(?:api|oauth)_", "[A-Za-z0-9]{32,}"],
  ["notion_token", "ntn_", "[A-Za-z0-9]{32,}"],
  ["atlassian_token", "AT[AC]TT3", "[A-Za-z0-9_=-]{40,}"],
  ["airtable_token", "pat[A-Za-z0-9]{14}\\.", "[a-f0-9]{64}"],
  ["hubspot_token", "pat-(?:na|eu|ap)[0-9]-", "[a-f0-9-]{36}"],
  ["figma_token", "fig[dour]_", "[A-Za-z0-9_-]{32,}"],
  ["sentry_token", "sntry[su]_", "[A-Za-z0-9_+/=-]{32,}"],
  ["supabase_key", "(?:sbp|sb_secret)_", "[A-Za-z0-9_-]{20,}"],
  ["grafana_token", "glsa_", "[A-Za-z0-9]{32}_[A-Fa-f0-9]{8}"],
  ["grafana_token", "glc_", "[A-Za-z0-9+/=]{32,}"],
  ["resend_key", "re_", "[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}"],
  ["brevo_key", "xkeysib-", "[a-f0-9]{64}-[A-Za-z0-9]{16,}"],
  ["mailgun_key", "key-", "[a-f0-9]{32}"],
  ["mailchimp_key", "[a-f0-9]{32}-us", "[0-9]{1,2}"],
  ["posthog_key", "phx_", "[A-Za-z0-9]{32,}"],
  ["neon_key", "npg_", "[A-Za-z0-9]{12,}"],
  ["neon_key", "napi_", "[a-z0-9]{40,}"],
  ["netlify_token", "nfp_", "[A-Za-z0-9]{32,}"],
  ["heroku_key", "HRKU-", "[A-Za-z0-9_-]{30,}"],
  ["circleci_token", "CCIPAT_", "[A-Za-z0-9_]{30,}"],
  ["sonarqube_token", "sq[uap]_", "[a-f0-9]{40}"],
  ["terraform_token", String.raw`[A-Za-z0-9]{14}\.atlasv1\.`, "[A-Za-z0-9_-]{60,}"],
  ["pulumi_token", "pul-", "[a-f0-9]{40}"],
  ["doppler_token", String.raw`dp\.(?:pt|st|ct|sa|scim|audit)\.`, "[A-Za-z0-9_.-]{40,}"],
  ["planetscale_token", "pscale_(?:tkn|oauth|pw)_", "[A-Za-z0-9_.=-]{32,}"],
  ["pinecone_key", "pcsk_", "[A-Za-z0-9_]{40,}"],
  ["postman_key", "PMAK-", "[a-f0-9]{24}-[a-f0-9]{34}"],
  ["rubygems_key", "rubygems_", "[a-f0-9]{48}"],
  ["replicate_token", "r8_", "[A-Za-z0-9]{37,}"],
  ["perplexity_key", "pplx-", "[A-Za-z0-9]{40,}"],
  ["xai_key", "xai-", "[A-Za-z0-9]{60,}"],
  ["langsmith_key", "lsv2_(?:pt|sk)_", "[a-f0-9]{32}_[a-f0-9]{10}"],
  ["tavily_key", "tvly-", "[A-Za-z0-9-]{24,}"],
  ["firecrawl_key", "fc-", "[a-f0-9]{32}"],
  ["elevenlabs_key", "sk_", "[a-f0-9]{48}"],
  ["bedrock_key", "ABSK", "[A-Za-z0-9+/=]{60,}"],
  ["newrelic_key", "NRAK-", "[A-Z0-9]{27}"],
  ["age_key", "AGE-SECRET-KEY-1", "[0-9A-Z]{58}"],
].map(([type, prefix, rest]) => [type, new RegExp(`${prefix}${rest}(?![A-Za-z0-9])`, "g")]);

// The token rules, anchored by `start`.
function tokenRules(start) {
  const rule = (body, flags = "g") => new RegExp(start + body.source, flags);
  return {
    dbUri: rule(/(?:postgres(?:ql)?|mongodb(?:\+srv)?|mysql|rediss?):(?:\\{0,32}\/){2}[^\s'"`<>]+/, "gi"),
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
const AFTER_ESCAPE = tokenRules(`(?<=${BEFORE_TOKEN})`);
// An underscore counts as part of a word, so a key in "ERR_sk-..." has no word boundary before it.
const { dbUri: _uri, bearer: _bearer, envAssign: _assign, ...KEYS_AFTER_UNDERSCORE } = tokenRules("(?<=_)");
const KEY_AFTER_UNDERSCORE_RE = new RegExp(Object.values(KEYS_AFTER_UNDERSCORE).map((rule) => rule.source).join("|"), "g");
// A forward match is much faster than a lookbehind, so most text skips the second set of rules.
const TOKEN_AFTER_ESCAPE_RE = new RegExp(
  String.raw`(?:${BEFORE_TOKEN})(?:postgres|mongodb|mysql|redis|sk|rk_|xox|hf_|gh|gi|AIza|AQ\.|AKIA|ASIA|nvapi-|gsk_|oc_|Bearer|[A-Z0-9_]*=)`,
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

// NAME=value or NAME: value on a line of its own. The indent stops at a line break: every line break
// can start a match itself, so running on over blank lines takes time growing with their square.
const ENV_LINE_RE = new RegExp(
  String.raw`(^|\n)([+-]?[^\S\n]*(?:export\s+)?${SECRET_NAME}\s*[:=]\s*)(\S[^\r\n]*)`,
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
// "NAME=Bearer x" leaves two of them on one line.
const TWO_PLACEHOLDERS_RE = /^\[REDACTED_[A-Z_]+\] \[REDACTED_[A-Z_]+\]$/;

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
    if (value === "" || PLACEHOLDER_ONLY_RE.test(value) || TWO_PLACEHOLDERS_RE.test(value) || (afterQuote && !/^\S{6,}$/.test(value))) {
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

const KEY_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

// Where the body of a private key without an END line stops, or -1 if no body follows the header, as
// when prose or code only names it.
function openKeyBodyEnd(text, from) {
  const gap = /(?:\\+[nrt]|[\s>"'`,+|-]|(?:Proc-Type|DEK-Info|Version|Comment|Charset|Hash):(?:[^\r\n\\-]|-(?!-))*)*/y;
  const chunk = /[A-Za-z0-9+/=]+/y;
  let end = -1;
  for (let at = from; ; ) {
    gap.lastIndex = at;
    const between = gap.exec(text)[0];
    chunk.lastIndex = gap.lastIndex;
    const body = chunk.exec(text)?.[0];
    // A quote with no line break ends the string that held the key, and other fields follow.
    if (body === undefined || (/["'`]/.test(between) && !/\n|\\n|\+/.test(between))) {
      return end;
    }
    if (body.length < 20) {
      // A short last line, but not a word of the text that follows.
      const isLast =
        end !== -1 &&
        !/["'`,]/.test(between) &&
        /[0-9+/=]|.[A-Z]/.test(body) &&
        !/^[ \t]*[\w:]/.test(text.slice(chunk.lastIndex, chunk.lastIndex + 80));
      return isLast ? chunk.lastIndex : end;
    }
    end = chunk.lastIndex;
    at = end;
  }
}

// One walk over the text, from each header to the next END line. If another header comes first, the
// block is unclosed and stops at its own body, unless more of the key seems to follow. A regex from
// BEGIN to END reads to the end of the text for every unclosed header. `open` also finds blocks with no
// END line at all.
function* findPrivateKeys(text, open) {
  const placeholder = "[REDACTED_PRIVATE_KEY]";
  let done = 0;
  // The next END line: undefined before the first look, -1 when there is none.
  let close;
  for (const match of text.matchAll(KEY_BEGIN_RE)) {
    if (match.index < done) {
      continue;
    }
    const bodyStart = match.index + match[0].length;
    if (close === undefined || (close !== -1 && close.start < bodyStart)) {
      KEY_END_RE.lastIndex = bodyStart;
      const found = KEY_END_RE.exec(text);
      close = found ? { start: found.index, end: KEY_END_RE.lastIndex } : -1;
    }
    let end = close === -1 ? -1 : close.end;
    if (end !== -1) {
      const next = text.indexOf("-----BEGIN ", bodyStart);
      const own = next !== -1 && next < end && text.slice(next, next + 60).includes("PRIVATE KEY") ? openKeyBodyEnd(text, bodyStart) : -1;
      if (own !== -1 && !/[A-Za-z0-9+/=]{32}/.test(text.slice(own, next))) {
        end = own;
      }
    } else if (open) {
      end = openKeyBodyEnd(text, bodyStart);
    } else {
      return;
    }
    if (end !== -1) {
      done = end;
      yield { start: match.index, end, placeholder };
    }
  }
}

const ESCAPE_END_RE = new RegExp(`(?:${BEFORE_TOKEN})$`);
// Whether a token may begin at `at`: after a character that is not part of a word, or after an escape.
const startsToken = (text, at) =>
  at === 0 || /\W/.test(text[at - 1]) || ESCAPE_END_RE.test(text.slice(Math.max(0, at - 12), at));

// Where a run of token characters stops. A loop, as a regex runs out of stack on a run of several MB.
function tokenRunEnd(text, from) {
  let at = from;
  for (; at < text.length; at += 1) {
    const c = text.charCodeAt(at);
    const isWord = (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 45;
    if (!isWord) break;
  }
  return at;
}

// JSON Web Tokens: three dotted parts, the first starting with "eyJ". Each run is read once, which keeps
// it fast on text such as "-eyJ-eyJ-eyJ". `joined` also finds one after an escape or inside a longer word.
function* findJwts(text, joined) {
  let done = 0;
  let headerEnd = -1;
  let end = -1;
  for (let at = text.indexOf("eyJ"); at !== -1; at = text.indexOf("eyJ", Math.max(at + 3, done))) {
    if (at >= headerEnd) {
      headerEnd = tokenRunEnd(text, at);
      const payloadEnd = text[headerEnd] === "." ? tokenRunEnd(text, headerEnd + 1) : -1;
      end = payloadEnd - headerEnd > 6 && text[payloadEnd] === "." ? tokenRunEnd(text, payloadEnd + 1) : -1;
      if (end - payloadEnd <= 6) end = -1;
    }
    const starts =
      at === 0 ||
      /\W/.test(text[at - 1]) ||
      (joined && (startsToken(text, at) || text.startsWith("eyJ", headerEnd + 1)));
    if (end !== -1 && headerEnd - at >= 9 && starts) {
      done = end;
      yield { start: at, end, placeholder: "[REDACTED_TOKEN]" };
    }
  }
}

// scheme://user:password@host. The part before "@" cannot hold a slash, so a port and a path with "@"
// in it do not match.
const URL_USERINFO_RE = /(:(?:\\*\/){2})([^\s/?#'"`<>\\]+)@/g;
const URL_KEY_RE = /([?&](?:amp;)?(?:key|sig|signature|appid)=)([^&\s"'`#<>\\)]{20,})/gi;
// "Basic" and base64. Only text that decodes to "user:password" counts, so prose does not match.
const BASIC_AUTH_RE = /(Basic(?:\s|\\+t)+)([A-Za-z0-9+/_-]{4,}={0,2})/gi;
const AUTH_HEADER_RE =
  /(Authorization(?:\\*["'`])?\s*[:=,]\s*(?:\\*["'`])?(?:(?:Bearer|Token|ApiKey|Api-Key|Key|SSWS|Bot|GenieKey|Splunk)\s+)?)([^\s"'`\\,;<>]{8,})/gi;
const COOKIE_RE =
  /((?:(?<![A-Za-z0-9])(?:Set-)?Cookie2?(?:\\*["'`])?\s*[:=]\s*(?:\\*["'`])?|\s(?:-b|--cookie)[= ]\s*\^?["'`]))([^\s=:;,"'`\\]+=[^"'`\\\r\n]*)/gi;
const COOKIE_ATTRIBUTE_RE = /^(?:path|domain|expires|max-age|samesite|priority|version|comment)$/i;
const SQL_PASSWORD_RE = /(\b(?:IDENTIFIED\s+(?:WITH\s+\S+\s+)?BY|(?:USER|ROLE|LOGIN)\s[^\n;]{0,200}?\bPASSWORD)\s*(?:=\s*)?N?')([^'\r\n]+)(?=')/gi;
// user:password@tcp(host) in Go, "auth" in a Docker config, and a key file in base64, as in a kubeconfig.
const GO_DSN_RE = /(\b[\w.-]{1,64}:)([^\s:@"'`/]+)(?=@(?:tcp|unix)\()/g;
const DOCKER_AUTH_RE = /("auth"\s*:\s*")([A-Za-z0-9+/]{8,}={0,2})(?=")/g;
const BASE64_KEY_RE = /()(LS0tLS1CRUdJTi[A-Za-z0-9+/=]{20,})/g;
// The secret key that follows an AWS key id in a CSV file or a list.
const AWS_PAIR_RE = /(\[REDACTED_TOKEN\][\s,;:"'|]{1,12})([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/g;
const TERRAFORM_DEFAULT_RE =
  /(\bvariable\s+"[\w-]*(?:password|passwd|secret|token|api_?key|private_?key|access_?key)"\s*\{[^}]{0,400}?\bdefault\s*=\s*")([^"\r\n]+)(?=")/gi;
const PIPED_PASSWORD_RE =
  /(\becho\s+(?:-n\s+)?["']?)([^\s"'|]+)(?=["']?[^\S\n]*\|(?:[^\S\n]*sudo\s+-S|[^\n|]*--(?:password-stdin|pass(?:word|phrase)?(?:-stdin|-fd)?|with-token)(?![\w-])))/gi;
const PASS_ARGUMENT_RE = /((?:\s-pass(?:in|out)?\s+["']?pass:|\bConvertTo-SecureString\s+(?:-String\s+)?["']|\bauth\s*=\s*\(\s*["'][^"'\r\n]*["']\s*,\s*["']))((?:[^\s"'\\]|\\(?!\\*["']))+)/gi;

// Lists under a plural name: passwords: ["...", "..."], in JSON, code or YAML.
const SECRET_LIST_RE =
  /((?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?key|private[_-]?key|token|credential)s(?:\\*["'`])?\s*[:=]\s*)(\[(?:\\*"[^"\r\n]{0,400}"|\\*'[^'\r\n]{0,400}'|[^\]"']){0,1000}|(?:\r?\n[ \t]*-[ \t]+[^\r\n]{1,400})+)/gi;
const LIST_ITEM_RE = /(\\*["'`])((?:(?!\1)[^\r\n\\]){4,400})\1|(-[ \t]+|[[,]\s*)([^\s"'`\\#&*!|>{[\],](?:[^\r\n,\]"\\]|\\(?!\\*["nrt]))*)/g;
// { "value": "...", "name": "DB_PASSWORD" }: the value stands first.
const VALUE_THEN_NAME_RE =
  /(\bvalue(?:\\*["'])?\s*[:=]\s*(\\*["']))([^"'\r\n\\]{4,400})(?=\2\s*,\s*(?:\\*["'])?(?:name|key)(?:\\*["'])?\s*[:=]\s*\\*["'][\w.-]{0,100}?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|token)\\*["'])/gi;

// The same in YAML: "- value: x", then "name: DB_PASSWORD" on the next line.
const YAML_VALUE_THEN_NAME_RE =
  /(\bvalue:[ \t]+)([^\s"'`\\]{4,400})(?=[ \t]*\r?\n[ \t]*(?:name|key):[ \t]*["']?[\w.-]{0,100}?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|token)["']?[ \t]*(?:\r?\n|$))/gi;
// if ("..." === password): the value stands before the name.
const COMPARED_VALUE_RE =
  /(["'`])([^"'`\s\\]{4,200})(?=\1\s*[!=]==?\s*[\w$.]{0,100}?(?:password|passwd|pwd|secret|api_?key|token)(?![\w$(]))/gi;

// Text that stands for a value: <key>, ${VAR}, $VAR, $1, {{ x }}, %VAR%, ****1234, "...", your_key.
const STAND_IN_RE =
  /^(?:<|\{|\$(?:[({$]|\w+$|env:)|#\{|%\(|%[A-Za-z_]+%|[*xX.•_-]+$|[*•]{2,}|[xX.]{3,}|[@:][A-Za-z_][\w.]*$|.*(?:\$\{|\{\{|\.\.\.|…|\[REDACTED_))|(?:^|[-_])(?:your|example|placeholder|change-?_?(?:me|it)|replace-?_?me|redacted|dummy)(?:[-_]|$)/i;
// Words that documents use in place of a password.
const PASSWORD_WORD_RE =
  /^(?:(?:[a-z]+[_-]){0,2}(?:my|your|the)?(?:pass(?:word|wd|phrase|code)?|pwd?|secret|token|key|api_?key)|string|x-oauth-basic|x-access-token|changeit)$/i;

const isStandIn = (value) => STAND_IN_RE.test(value) || PASSWORD_WORD_RE.test(value);
const countDigits = (value) => value.replace(/[^0-9]+/g, "").length;

function isUrlCredential(userinfo) {
  if (userinfo.includes("[REDACTED_")) {
    return false;
  }
  const colon = userinfo.indexOf(":");
  if (colon === -1) {
    // A token used as the user name. 32 hex characters alone are a public Sentry key.
    return userinfo.length >= 20 && /[0-9]/.test(userinfo) && /[A-Za-z]/.test(userinfo) &&
      !/^[0-9a-f]{32}$/.test(userinfo) && !isStandIn(userinfo);
  }
  const user = userinfo.slice(0, colon);
  const password = userinfo.slice(colon + 1);
  // "guest:guest" and "admin:admin" are defaults that every manual prints.
  const hides = (part) => part.length >= 4 && !isStandIn(part);
  return (password !== user && hides(password)) || (user.length >= 16 && /[0-9]/.test(user) && hides(user));
}

function isBasicCredential(value) {
  // "Basic Options" decodes to text with a colon by chance.
  if (/^[A-Za-z]?[a-z]+$/.test(value)) {
    return false;
  }
  const decoded = Buffer.from(value, "base64").toString("latin1");
  const colon = decoded.indexOf(":");
  return colon !== -1 && /^[\x20-\x7e]*$/.test(decoded.slice(0, colon)) && !/[\x00-\x1f\x7f]/.test(decoded);
}

function redactCookiePairs(pairs) {
  return pairs
    .split(";")
    .map((pair) => {
      const sign = pair.indexOf("=");
      const name = pair.slice(0, sign).trim();
      const value = pair.slice(sign + 1).trim();
      if (sign === -1 || COOKIE_ATTRIBUTE_RE.test(name) || /^_(?:ga|gid|gcl|fbp|hj)|consent|locale|lang|theme/i.test(name) || value.includes("[REDACTED_") || isStandIn(value)) {
        return pair;
      }
      const isSession = /sess|sid|auth|token|jwt|csrf|xsrf|remember|login|secret|key/i.test(name);
      if (value.length < (isSession ? 4 : 12) || !/[0-9]/.test(value)) {
        return pair;
      }
      return `${pair.slice(0, sign + 1)}[REDACTED_SECRET]`;
    })
    .join(";");
}

// How sure a name makes us. Text after "token" is often a word or a number, after "password" rarely.
// OTHER is for names such as STRIPE_KEY and APP_AUTH, where only a long random value counts.
const PASS = 0;
const SECRET = 1;
const TOKEN = 2;
const OTHER = 3;
const MIN_UNQUOTED = [5, 8, 12, 20];
const MIN_QUOTED = [4, 5, 5, 20];

// A name that ends in a keyword, then what stands between the name and its value. It starts at the
// keyword, so a long name is read once.
const NAMED_VALUE_RE = new RegExp(
  String.raw`(?:(password|passwd|passwort|contrase(?:ñ|n)a|passphrase|passcode|requirepass|pwd|(?<![A-Za-z0-9])pw|pass)` +
    String.raw`|((?:api|private|access|auth|account|signing|encryption|master|secret)[ _-]?key|secret)` +
    "|(token)|(key|credentials?|salt|pepper|auth))" +
    String.raw`(?:[_-]?[0-9]{1,3}|[_-](?:prod|production|dev|test|staging|live|old|new|value))?(?![A-Za-z0-9_-])` +
    // A closing quote, bracket or Markdown mark.
    String.raw`((?:\\*["'\x60]|\*\*)?(?:\[\w*\]|\])?)` +
    "(?:" +
    // "value" in the next field, as in { name: "API_KEY", value: "..." }.
    String.raw`(\s*(?:,\s*)?(?:\\*["'])?\bvalue(?:\\*["'])?\s*[:=]\s*|<\/key>\s*<string>)` +
    // A sign, perhaps after a type as in "password: string = ".
    String.raw`|(?:[^\S\r\n]|\\+t)*(?::[^\S\r\n]*[A-Za-z&][A-Za-z0-9_.<>|?\[\]]*(?:[^\S\r\n]+(?==)|(?==["'\x60])))?` +
    String.raw`(:=|=>|\|\|=?|\?\?=?|[!=]==?|[:=](?![=~])|>|,|\()(?:[^\S\r\n]|\\+t)*(?:\*\*[^\S\r\n]*)?(?:[|>][+-]?[^\S\r\n]*\r?\n[^\S\r\n]+)?` +
    // Words in a sentence, or only space, as in "--password x".
    String.raw`|([^\S\r\n]+(?:is|to|provided)(?::|[^\S\r\n])[^\S\r\n]*)|([^\S\r\n]+))`,
  "gi"
);
// An unquoted value. It stops before a written escape, a separator, and a quote that closes something.
const PLAIN_VALUE_RE =
  /(?:[^\s"'`\\,;&<]{1,4096}|\\(?![nrtux"'`\\/])|["'`](?=[A-Za-z0-9])|,(?=[^\s"'`\\=,;])(?![A-Za-z0-9_-]*=)|&(?![A-Za-z0-9_-]*=))+/y;
const CONNECTION_VALUE_RE = /[^;"'`\\\r\n]+/y;
const CONNECTION_STRING_RE =
  /(?:server|data source|host(?:name)?|address|user(?: ?id|name)?|uid|endpoint|accountname|database|initial catalog|port|driver)\s*=[^;\r\n]*;(?:[^\r\n]*;)?[^\S\r\n]*$/i;
// An opening quote, perhaps with a string prefix or inside a wrapper such as []byte("...").
const OPEN_QUOTE_RE = /(?:(?:\[\]byte|Buffer\.from|SecretStr|bytes|String|String::from)\()?(?:[bfru@$]{0,2})(\\*)(["'`])/iy;
const LOGIN_PASS_RE =
  /(?:db|database|smtp|mail|email|imap|pop3?|user|usr|admin|root|mysql|pg|postgres|sql|mongo|redis|ftp|sftp|ssh|sudo|login|auth|api|proxy|http|ldap|wifi|vnc|rdp|app|svc|service|server|registry|docker|rabbit(?:mq)?)[_-]?$/i;
const PUBLIC_KEY_NAME_RE = /(?:public|publishable|site|anon|primary|foreign|cache|partition|sort|hash|host|integrity|index|group|object|s3|unique|storage|translation|file|message|search|query|event|route|error|lookup)[A-Za-z]*[_-]?$|(?:PUBLIC|VITE|REACT_APP|GATSBY)_\w*$/i;
const PAIR_CALL_RE = /(?:set\w*|put|define|append|add\w*|header|with\w*|env|get\w*|fetch|config)\s*\(\s*\\*["'`][\w.-]*$/i;

// Names from code and formats, numbers, sizes, colours, rules and types that hold a digit but are not
// secrets.
const TECHNICAL_RE = new RegExp(
  "^(?:" +
    [
      String.raw`(?:sha|md|aes|rs|hs|es|ps|utf|base|u?int|float|oauth|argon|ed|bcrypt|arg|param|val|value|str|tmp|var|ascii|iso|jwt|uuid)[_-]?v?[0-9]+(?:[_-]?[a-z]+)?=?`,
      String.raw`(?:pbkdf2|scrypt|bcrypt|argon2|ed25519|x25519|secp\d+)[\w-]*`,
      String.raw`[a-z_]+(?::\w+)?(?:\|[a-z_]+(?::[\w,]+)?)+`,
      String.raw`[a-z_]+:[0-9]+`,
      String.raw`\w+\([0-9, ]*\)`,
      String.raw`v?[0-9]+\.[0-9]+\.[0-9]+[-+(].*`,
      String.raw`[A-Za-z]+\$[0-9]+`,
      String.raw`(?:min|max|atleast)?[^A-Za-z0-9]*[0-9]+[-+_ ]*(?:char|digit|letter|byte|bit|symbol)\w*.*`,
      String.raw`[-+]?[0-9][0-9.,_]*[.,_][0-9]*(?:e[-+]?[0-9]+)?[a-z%]{0,3}`,
      String.raw`[-+]?[0-9]+(?:e[-+]?[0-9]+|[a-z%]{1,3})`,
      "0x[0-9a-f]{1,40}",
      String.raw`--[a-z][\w-]*`,
      "#[0-9a-f]{3,8}",
      String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}.*`,
      String.raw`[\w.+-]+@[\w-]+\.[a-z]+`,
    ].join("|") +
    ")$",
  "i"
);
const PATH_OR_REFERENCE_RE =
  /^(?:\.{0,2}~?\/[\w.@-]+(?:\/|$)|~\/|\/[\^[(\\]|[A-Za-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/|(?:env|file|vault|arn|ref|ssm|sha[0-9]+|md5)[:-])/i;
const NOT_A_VALUE_RE =
  /pass|pwd|token|secret|key|^(?:string|number|boolean|object|unknown|undefined|required|optional|expired|invalid|incorrect|missing|hidden|disabled|enabled|default|random|value|getpass|prompt|stdin|input|plain|plaintext|bearer|return|function|config|settings|request|response|forgotten|protected|encrypted|generated|provided|unchanged)$|^[A-Z][a-z]+$/;

// Whether an unquoted value is code: a call, an index, a comparison, or names joined by dots.
function isCode(value, digits, inSettings) {
  if (/^(?:[([{]|\/[*/]|(?:!?[01]|null|true|false|undefined|this|void 0)(?:[,)}\]:]|$)|[0-9]+[\])}])/.test(value)) {
    return true;
  }
  // In packed code the next item follows with no space, so look at the first one.
  const head = /[,})]/.test(value) && !inSettings ? value.split(/[,})]/, 1)[0] : "";
  if (head !== "" && /^[!&*~-]*[\w$.]+(?:[-+*/%][\w$.]+)?$/.test(head) && countDigits(head) < 3) {
    return true;
  }
  const code = /^[!&*~-]*[A-Za-z_$][\w$]*((?:(?:\??\.#?|::|->)[A-Za-z_$][\w$]*)*)!?(\(|\[|<|\{|\?|\|\||&&|\+|=|,|$)/.exec(value);
  if (!code) {
    return false;
  }
  const [, members, next] = code;
  return members !== "" ? next !== "" || digits < 3 : /[([<{|&]/.test(next) || (next !== "" && digits === 0);
}

// Whether a value next to a secret's name is the secret itself, not code, a word or a stand-in.
// `assigned` means NAME=value as in a settings file or a shell, where even plain words count.
function isLiteralSecret(value, tier, { quoted = false, assigned = false } = {}) {
  if (quoted && tier === PASS && /^[a-z]{4}(?: [a-z]{4}){3}$/.test(value)) {
    // A Google app password.
    return true;
  }
  if (/^[0-9]+$/.test(value)) {
    return tier === PASS && value.length >= (quoted ? 4 : 6);
  }
  if (
    value.length < (quoted ? MIN_QUOTED : MIN_UNQUOTED)[tier] ||
    /\s/.test(value) ||
    !/[A-Za-z]/.test(value) ||
    isStandIn(value) ||
    TECHNICAL_RE.test(value) ||
    PATH_OR_REFERENCE_RE.test(value)
  ) {
    return false;
  }
  const digits = countDigits(value);
  // "!showPassword", "!secret" and "*alias" in code and YAML, and "String!" in GraphQL.
  if (!quoted && digits < 2 && (/^[!&*]+[A-Za-z_$][\w$.]*[)\]}]*$/.test(value) || (!assigned && /^[A-Za-z_]\w*![)\]},:;!]*$/.test(value)))) {
    return false;
  }
  if (quoted ? /^(?:[,;)+\]}:]|\[[^\]]*\][+*{])/.test(value) : isCode(value, digits, assigned && tier === PASS)) {
    return false;
  }
  if (tier === OTHER) {
    const body = value.replace(/^base64:/, "");
    return digits >= 2 && /^[A-Za-z0-9+/=_-]+$/.test(body) && (/^[0-9a-f]{32,}$/.test(body) || (/[a-z]/.test(body) && /[A-Z]/.test(body)));
  }
  if (digits === 0) {
    if (/^[A-Za-z]+$/.test(value)) {
      return (assigned ? value.length >= 6 : quoted && tier === PASS && value.length >= 8) && !NOT_A_VALUE_RE.test(value);
    }
    if (/^[A-Za-z_.:/-]+$/.test(value)) {
      return assigned && tier === PASS && /^[a-z]+(?:-[a-z]+){2,}$/.test(value) && !NOT_A_VALUE_RE.test(value);
    }
    return tier === PASS && value.length >= 6 && /^[^@#$%^!~]*[@#$%^!~]/.test(value);
  }
  // Names such as "token2", "API_TOKEN_2", "newPassword1", "blue500", "db-creds-2026" and "app.token.v2".
  if (digits === 1 && /pass|pwd|token|secret|key/i.test(value) && /^(?:[a-z_$][\w$]*|[A-Z]\w*[a-z0-9][A-Z][a-z]+|[A-Z]{1,14}(?:_(?:[A-Z]{1,14}|[0-9]{1,3}))+)$/.test(value)) {
    return false;
  }
  if (tier === PASS) {
    return true;
  }
  const isShortWord = value.length < 20 && /^[A-Za-z]+[0-9]{1,3}$/.test(value);
  const isName = value.split(/[-_./:]/).every((part) => /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+|v?[0-9]{1,4})$/.test(part));
  return !(isShortWord && tier === TOKEN) && !(isName && value.length < 40);
}

// Commands that take a password or a login in a short argument, one group for each kind. Bounded names
// keep it fast on hostile text.
const COMMAND_RE =
  /(?<![\w-])(?:(mysql\w{0,20}|mariadb(?:-\w{1,20})?)|(docker|podman|helm|az|oc)|(twine|mongo\w{0,10}|sshpass|plink)|(7z)|(redis-cli)|(sqlcmd|bcp|zip|unzip)|(ldap\w{1,20})|(curl|wget|https?|xh)|(login))(?=\s)/gi;
const COMMAND_KINDS = ["mysql", "registry", "login", "archive", "redis", "sqlcmd", "ldap", "http", "word"];
// Which kinds take a password after which argument: joined to it, or after a space.
const PASSWORD_ARGUMENTS = {
  "-p": { joined: ["mysql", "archive"], apart: ["login"] },
  "-a": { joined: [], apart: ["redis"] },
  "-P": { joined: [], apart: ["sqlcmd"] },
  "-w": { joined: [], apart: ["ldap"] },
};

// Reads the text once, from front to back, and says which kinds of command the current one holds.
// Looking back from every argument takes seconds on a text full of them.
function commandReader(text) {
  const words = text.matchAll(COMMAND_RE);
  let word = words.next();
  let at = 0;
  let kinds = new Set();
  return (until) => {
    for (; at < until; at += 1) {
      while (!word.done && word.value.index === at) {
        const kind = COMMAND_KINDS[word.value.slice(1).findIndex(Boolean)];
        // "docker login", but not "docker run".
        if (kind !== "word") kinds.add(kind);
        else if (kinds.has("registry")) kinds.add("login");
        word = words.next();
      }
      const char = text[at];
      const goesOn = char === "\n" && (text[at - 1] === "\\" || (text[at - 1] === "\r" && text[at - 2] === "\\"));
      if (char === ";" || char === "|" || char === "&" || (char === "\n" && !goesOn)) kinds = new Set();
    }
    return kinds;
  };
}

// user:password after curl's -u, and the arguments above.
function* findUserArguments(text) {
  const argument = /(?<=[\s"'`])(-u|--user|--proxy-user|-p|-P|-a|-w)(?:(["'`]),?\s*|([^\S\r\n]*(?:=[^\S\r\n]*)?))((?:\\*["'`])?)([^\s"'`\\]+)/g;
  const kindsAt = commandReader(text);
  for (const match of text.matchAll(argument)) {
    const [full, flag, mark, gap, , value] = match;
    const end = match.index + full.length;
    // A quote after the flag that did not open before it closes the text around the command. What
    // follows is the next field: {"login": "docker login -u me -p", "build": "..."}.
    if (mark && text[match.index - 1] !== mark && /[\s,}\]]/.test(text[match.index + flag.length + 1] ?? "")) {
      continue;
    }
    const kinds = kindsAt(match.index);
    if (value.includes("[REDACTED_")) {
      continue;
    }
    const placeholder = "[REDACTED_SECRET]";
    if (/^-[pPaw]$/.test(flag) && !(flag === "-a" && /^[^:]+:./.test(value))) {
      // mysql reads "-p app" as a prompt and a database name.
      const { joined, apart } = PASSWORD_ARGUMENTS[flag];
      const known = (gap ? apart : gap === "" ? joined : [...joined, ...apart]).some((kind) => kinds.has(kind));
      if (known && value.length >= 4 && !isStandIn(value) && !/^[0-9]+(?::[0-9]+)*$/.test(value)) {
        yield { start: end - value.length, end, placeholder };
      }
      continue;
    }
    const colon = value.indexOf(":");
    const user = value.slice(0, colon);
    const password = value.slice(colon + 1);
    if (colon < 1 || password === "" || password === user || isStandIn(password) || password.startsWith("//")) {
      continue;
    }
    if (kinds.has("http") || (flag !== "-a" && isLiteralSecret(password, SECRET))) {
      yield { start: end - password.length, end, placeholder };
    }
  }
}

// Whether a keyword that is also an ordinary word names a secret here.
function isSecretName(word, before, after) {
  if (/^pass$/i.test(word)) {
    // "db_pass" and "smtpPass", not "bypass" or "tests_pass". Alone, only next to a user name.
    return LOGIN_PASS_RE.test(before) || (/[_-]$/.test(before) && !/(?:tests?|checks?|by|first|second|last|render|low|high|band|all|num|did)[_-]$/i.test(before)) || (/(?:^|[^A-Za-z0-9_-])$/.test(before) && /\buser(?:name)?\b/i.test(before + after));
  }
  if (/^(?:key|credentials?|salt|pepper|auth)$/i.test(word)) {
    const joined = /[_-]$/.test(before) || (/^[A-Z]/.test(word) && /[a-z0-9]$/.test(before)) || /^(?:credential|pepper)/i.test(word);
    return joined && !PUBLIC_KEY_NAME_RE.test(before);
  }
  return true;
}

// Where a quoted value ends: before the backslashes of the quote that closes it, or at a line break.
// The lowest set bit of a run of backslashes gives the nesting level of the quote it escapes, so an
// escaped quote inside the value does not close it, and one after an escaped backslash does.
function closingQuote(text, start, mark, openRun) {
  let run = 0;
  for (let at = start; at < text.length; at += 1) {
    const char = text[at];
    if (char === "\\") {
      run += 1;
      continue;
    }
    if (char === "\n" || char === "\r") {
      return at;
    }
    if (char === mark) {
      const level = (run + 1) & -(run + 1);
      if (level <= openRun + 1) {
        return at - (level - 1);
      }
    }
    run = 0;
  }
  return text.length;
}

// The start of a value is enough to tell what it is. Reading all of a long one for every name in it is slow.
const LOOK_AT = 200;

function* findNamedValues(text) {
  let done = 0;
  // The unquoted value read last, and its end without closing punctuation.
  let plainEnd = -1;
  let plainTrimmed = -1;
  const trim = (from, to) => {
    let end = to;
    while (end > from && ".,;)}]\\*".includes(text[end - 1])) end -= 1;
    return end;
  };
  NAMED_VALUE_RE.lastIndex = 0;
  for (let match; (match = NAMED_VALUE_RE.exec(text)); ) {
    const [full, pass, secret, token, other, nameClose, field, sign, words, space] = match;
    const from = match.index + full.length;
    // Go on from the sign, so that "token: password=..." reads both names.
    NAMED_VALUE_RE.lastIndex = Math.max(from, done);
    if (match.index < done) {
      continue;
    }
    const tier = pass ? PASS : secret ? SECRET : token ? TOKEN : OTHER;
    const before = text.slice(Math.max(0, match.index - 200), match.index);
    if (!isSecretName(pass ?? other ?? "", before, text.slice(from, from + 120))) {
      continue;
    }
    const line = before.slice(before.lastIndexOf("\n") + 1);
    const isFlag = /(?:^|[\s"'`=(,[])--?[A-Za-z0-9_-]*$/.test(before);
    // An account key is a long Azure value or a short account number.
    const longEnough = (value) => value.length >= 32 || !/^account/i.test(secret ?? "");
    OPEN_QUOTE_RE.lastIndex = from;
    const quote = OPEN_QUOTE_RE.exec(text);

    if (space) {
      // "--password x", "ENV NAME x", "#define NAME x", and "password x" on its own line as in .netrc.
      const isSetting =
        isFlag ||
        /(?:\bset|\bsetx|\bset -g?x|\bENV|#define)\s+[\w-]*$/i.test(line) ||
        (tier === PASS && /^\s*(?:(?:machine|login)\s[^\n]*)?$/.test(line) && /^\S+[^\S\n]*(?:\r?\n|$)/.test(text.slice(from, from + 200)));
      if (!isSetting) continue;
    }
    if (sign === ">" && !/<[A-Za-z0-9_:-]*$|<[^<>]*\s(?:name|key)\s*=\s*["'][\w.:-]*$/.test(before)) {
      continue;
    }
    // set("password", "..."), get("PASSWORD", "...") and ["--password", "..."], not any two strings.
    if (sign === "," && !(quote && /["'`]/.test(nameClose) && (isFlag || PAIR_CALL_RE.test(before)))) {
      continue;
    }
    if (sign === "(" && !(quote && /(?:set|with)\w*$/i.test(before))) {
      continue;
    }
    // A fallback or a comparison counts only with a quoted text.
    if (/^[|?!]|^==/.test(sign ?? "") && !quote) {
      continue;
    }

    if (quote) {
      // A text that ends inside a quoted value was cut off there.
      const isCutOff = (value, end) => end === text.length && countDigits(value) >= 1 && !/[()[\]{};\s]/.test(value);
      const start = OPEN_QUOTE_RE.lastIndex;
      const end = closingQuote(text, start, quote[2], quote[1].length);
      const value = text.slice(start, Math.min(end, start + LOOK_AT));
      const isClosed = end < text.length && !/[\r\n]/.test(text[end]);
      if (value !== "" && (isClosed || !/[()[\]{};,+]/.test(value) || isCutOff(value, end)) && longEnough(value) && isLiteralSecret(value, tier, { quoted: true })) {
        done = end;
        yield { start, end, placeholder: "[REDACTED_SECRET]" };
      }
      continue;
    }

    // .NET style: a value may hold spaces and runs to the next semicolon.
    const isConnection = sign === "=" && tier <= SECRET && /;[ \t]*[\w-]*$/.test(line.slice(-40)) && CONNECTION_STRING_RE.test(line);
    let end;
    if (isConnection) {
      CONNECTION_VALUE_RE.lastIndex = from;
      end = trim(from, CONNECTION_VALUE_RE.exec(text) ? CONNECTION_VALUE_RE.lastIndex : from);
    } else {
      // Inside a value already read, it ends at the same place. Reading it again for every name in it
      // takes time growing with the square of its length.
      if (from >= plainEnd) {
        PLAIN_VALUE_RE.lastIndex = from;
        plainEnd = PLAIN_VALUE_RE.exec(text) ? PLAIN_VALUE_RE.lastIndex : from;
        plainTrimmed = trim(from, plainEnd);
      }
      end = plainTrimmed;
    }
    const value = text.slice(from, Math.min(end, from + LOOK_AT));
    if (value === "") {
      continue;
    }
    // NAME=value as in a settings file or a shell, not name=value among the arguments of a call.
    const assigned =
      sign === "=" &&
      /=$/.test(full) &&
      (isFlag || /(?:^|\\n|["'`])[+-]?\s*(?:(?:export|set|env|-e)\s+)?[A-Za-z0-9_.-]*$/i.test(line)) &&
      !/[(,]\s*$/.test(before.slice(0, before.length - line.length)) &&
      !/^[,)]|^\s*\n\s*\)/.test(text.slice(end, end + 80));
    const isSecret = !longEnough(value)
      ? false
      : isConnection
      ? !isStandIn(value) && !isCode(value, countDigits(value), true)
      : isLiteralSecret(value, tier, { assigned });
    // After "is" or a space, only a value that no sentence would hold.
    if (isSecret && !((words || space) && !isFlag && !/[0-9@#$%^]/.test(value))) {
      done = end;
      // A bare number in JSON needs quotes around its placeholder.
      const jsonQuote = (sign === ":" || field) && nameClose.endsWith('"') && /^[0-9]+$/.test(value) ? nameClose : "";
      yield { start: from, end, placeholder: `${jsonQuote}[REDACTED_SECRET]${jsonQuote}` };
    }
  }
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
  let from = 0;
  let to = filePath.length;
  while (filePath[from] === '"') from += 1;
  while (to > from && filePath[to - 1] === '"') to -= 1;
  const cleaned = filePath.slice(from, to).replace(/\\/g, "/").trim();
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
      if (diffHeaderPaths(headerLine).some(isSensitiveFilePath)) {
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

export const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Redacts parsed JSON: every text and key on its own, and every value that is a secret because of the
 * name that belongs to it. The structure stays as it is.
 *
 * @param {unknown} root
 * @param {(text: string) => { text: string, redactionsApplied?: number, secretDetected?: boolean }} redactImpl
 * @param {boolean} [nameMustBeReason] hide a value for its name only if a plain name would leave it alone
 * @returns {{ value: unknown, redactionsApplied: number, secretDetected: boolean }}
 */
export function scanJsonValue(root, redactImpl, nameMustBeReason = false) {
  let redactionsApplied = 0;
  let secretDetected = false;

  const isFlagged = (scan) => Boolean(scan?.secretDetected || scan?.redactionsApplied > 0);
  const holdsSecret = (text, isReal = () => true) => {
    const scan = redactImpl(text);
    if (!isFlagged(scan) || !isReal()) {
      return false;
    }
    secretDetected = true;
    redactionsApplied += scan.redactionsApplied || 1;
    return true;
  };
  // Whether a value is a secret because it stands right after its name.
  // With nameMustBeReason, a value that is found under a plain name too was misread by a rule: the value
  // itself was redacted before.
  const isNamedSecret = (name, value) => {
    const field = (key, item) => `${JSON.stringify(key)}:${JSON.stringify(item)}`;
    return holdsSecret(
      field(name, value),
      () => !nameMustBeReason || !isFlagged(redactImpl(field("text", value))) || isFlagged(redactImpl(field(name, "Kq7wZ2mX9rT4")))
    );
  };
  // The same for a name in another field or list. There a value is often a word or a second name, as in
  // { key: "password", value: "required" }, so the text says what is a secret, or its length does.
  const isLinkedSecret = (name, value) =>
    // Without the braces, or this text would count as JSON and be taken apart again without end.
    holdsSecret(JSON.stringify({ name, value: String(value) }).slice(1, -1)) ||
    (/^[A-Za-z0-9+/=]{16,}$/.test(value) && isNamedSecret(name, value));
  const singular = (name) => name.replace(/([a-z])s$/i, "$1");
  const isScalar = (value) => typeof value === "string" || typeof value === "number";
  const PLACEHOLDER = "[REDACTED_SECRET]";

  const walk = (node) => {
    if (typeof node === "string") {
      const scan = redactImpl(node) || { text: node, redactionsApplied: 0, secretDetected: false };
      if (scan.redactionsApplied) {
        redactionsApplied += scan.redactionsApplied;
      }
      if (scan.secretDetected) {
        secretDetected = true;
      }
      return typeof scan.text === "string" ? scan.text : node;
    }
    if (Array.isArray(node)) {
      // ["DB_PASSWORD", "..."], as in a list of headers or settings.
      const isPair = node.length === 2 && typeof node[0] === "string";
      return node.map((item, index) => {
        const name = node[index - 1];
        // ["run", "--password", "..."]
        // A list of two names, such as ["password", "username"], is not a pair.
        const isNamed = index > 0 && isScalar(item) && ((isPair && !/^[A-Za-z]{1,15}$/.test(item)) || (typeof name === "string" && /^--?[A-Za-z][\w-]*$/.test(name)));
        return isNamed && isLinkedSecret(name, item) ? PLACEHOLDER : walk(item);
      });
    }
    if (node && typeof node === "object") {
      const out = {};
      for (const [key, val] of Object.entries(node)) {
        if (UNSAFE_OBJECT_KEYS.has(key)) continue;
        const keyScan = redactImpl(key) || { text: key, redactionsApplied: 0, secretDetected: false };
        if (keyScan.redactionsApplied) {
          redactionsApplied += keyScan.redactionsApplied;
        }
        if (keyScan.secretDetected) {
          secretDetected = true;
        }
        const safeKey = typeof keyScan.text === "string" && keyScan.text.length > 0 ? keyScan.text : key;
        if (UNSAFE_OBJECT_KEYS.has(safeKey)) continue;

        let redactedVal = walk(val);
        if (isScalar(val)) {
          // "pass" alone is mostly a count or a result, so its value must look like a password.
          const isPass = typeof val === "string" && /^pass$/i.test(key) && isLinkedSecret("password", redactedVal);
          if (isPass || isNamedSecret(key, redactedVal)) redactedVal = PLACEHOLDER;
        } else if (Array.isArray(val)) {
          // { passwords: ["...", "..."] }: each item belongs to the singular name.
          redactedVal = redactedVal.map((item) => (isScalar(item) && isLinkedSecret(singular(key), item) ? PLACEHOLDER : item));
        } else if (val && typeof val === "object") {
          // { password: { value: "..." } } and { passwords: { admin: "..." } }
          const isList = singular(key) !== key;
          for (const [field, item] of Object.entries(redactedVal)) {
            if (isScalar(item) && item !== PLACEHOLDER && (isList || /^value$/i.test(field)) && isLinkedSecret(singular(key), item)) {
              redactedVal[field] = PLACEHOLDER;
            }
          }
        }
        out[safeKey] = redactedVal;
      }
      // { name: "DB_PASSWORD", value: "..." }: the name and the value stand in two fields.
      const names = Object.entries(node).filter(([field, name]) => /^(?:name|key)$/i.test(field) && typeof name === "string");
      for (const field of Object.keys(out).filter((name) => /^value$/i.test(name))) {
        if (isScalar(out[field]) && out[field] !== PLACEHOLDER && names.some(([, name]) => isLinkedSecret(name, out[field]))) {
          out[field] = PLACEHOLDER;
        }
      }
      return out;
    }
    return node;
  };

  const value = walk(root);
  return { value, redactionsApplied, secretDetected };
}

/**
 * Redacts sensitive diff hunks, private keys, connection URIs and URL passwords, JWTs, cloud/SaaS API
 * keys, Bearer and Basic credentials, cookies, and secret/password/token assignments and arguments.
 * @param {string} text
 * @returns {{ text: string, redactionsApplied: number, redactionTypes: string[], secretDetected: boolean }}
 */
export function redactSensitiveContent(text) {
  try {
    const result = redactJoinedKeys(redactWritten(text, redactText(text)));
    return result.secretDetected ? keepJsonWhole(text, result) : result;
  } catch (error) {
    // A regex runs out of stack on one unbroken value of several MB. Nobody has checked this text, so
    // none of it may go on.
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return {
      text: "[REDACTED_UNCHECKED_TEXT]",
      redactionsApplied: 1,
      redactionTypes: ["unchecked_text"],
      secretDetected: true,
    };
  }
}

// Printable characters written as \u003d, \x3d, \075, %3D, &#61; or &quot;. JSON writers in .NET, Java and
// Go do this to quotes and signs, which the rules above need to see.
const WRITTEN_CHAR_RE =
  /(?<!\\)(\\{1,32})(?:u00([2-7][0-9a-f])|x([2-7][0-9a-f])|([01][0-7]{2}))|%(?:25){0,3}(22|27|3a|3d)|&(?:amp;){0,3}(?:#x0{0,4}(22|27|3a|3d)|#0{0,4}(34|39|58|61)|(quot|apos));/gi;

function writeOut(full, slashes, u, x, octal, percent, hex, decimal, name) {
  const code = octal ? parseInt(octal, 8) : decimal ? Number(decimal) : name ? (/quot/i.test(name) ? 34 : 39) : parseInt(u ?? x ?? percent ?? hex, 16);
  if (code < 32 || code > 126 || code === 92) {
    return full;
  }
  if (code !== 34) {
    return String.fromCharCode(code);
  }
  // \u0022 and \" mean the same in JSON, at each level of nesting. Elsewhere a double quote could end the
  // text around it, so a single one stands in for it.
  return slashes ? `${"\\".repeat(2 * slashes.length - 1)}"` : "'";
}

// Keys joined to a word by an underscore. Last, because a placeholder makes the other rules skip the rest
// of a value.
function redactJoinedKeys(result) {
  if (typeof result.text !== "string") {
    return result;
  }
  let count = 0;
  const text = result.text.replace(KEY_AFTER_UNDERSCORE_RE, () => {
    count += 1;
    return "[REDACTED_TOKEN]";
  });
  return count === 0
    ? result
    : {
        text,
        redactionsApplied: result.redactionsApplied + count,
        redactionTypes: Array.from(new Set([...result.redactionTypes, "joined_key"])),
        secretDetected: true,
      };
}

// Looks once more with those characters written out. The text keeps its own spelling when nothing is found.
function redactWritten(text, result) {
  if (typeof text !== "string") {
    return result;
  }
  const plain = result.text.replace(WRITTEN_CHAR_RE, writeOut);
  if (plain === result.text) {
    return result;
  }
  const again = redactText(plain);
  if (!again.secretDetected) {
    return result;
  }
  return {
    text: again.text,
    redactionsApplied: result.redactionsApplied + again.redactionsApplied,
    redactionTypes: Array.from(new Set([...result.redactionTypes, ...again.redactionTypes])),
    secretDetected: true,
  };
}

function parseJson(text) {
  if (!/^\s*[[{]/.test(text)) {
    return null;
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

// Whether two parsed values have the same fields and list lengths, also in JSON inside a text.
function hasSameShape(before, after) {
  if (typeof before === "string") {
    const inner = parseJson(before);
    const next = inner && typeof after === "string" && after !== before ? parseJson(after) : null;
    // A placeholder may stand for the whole text.
    return !inner || after === before || (next ? hasSameShape(inner.value, next.value) : /^\[REDACTED_[A-Z_]+\]$/.test(after));
  }
  if (before === null || typeof before !== "object") {
    return after === null || typeof after !== "object";
  }
  if (after === null || typeof after !== "object" || Array.isArray(before) !== Array.isArray(after)) {
    return false;
  }
  const [items, others] = [Object.values(before), Object.values(after)];
  return items.length === others.length && items.every((item, index) => hasSameShape(item, others[index]));
}

// The rules read text, so one of them can take a quote or a bracket too many. Text that was JSON must
// still be the same JSON: if it is not, each of its values is redacted on its own.
function keepJsonWhole(text, result) {
  const parsed = parseJson(text);
  if (!parsed) {
    return result;
  }
  const after = parseJson(result.text);
  if (after && hasSameShape(parsed.value, after.value)) {
    return result;
  }
  const types = new Set();
  const { value, redactionsApplied, secretDetected } = scanJsonValue(parsed.value, (part) => {
    // As it is written in JSON first, where a rule can see past an escaped line break, then as it is.
    const written = redactText(JSON.stringify([part]));
    const [first] = parseJson(written.text)?.value ?? [];
    const isUsable = typeof first === "string" && hasSameShape(part, first);
    const scans = [redactSensitiveContent(isUsable ? first : part)];
    if (isUsable) scans.push(written);
    for (const scan of scans) scan.redactionTypes.forEach((type) => types.add(type));
    return {
      text: scans[0].text,
      redactionsApplied: scans.reduce((sum, scan) => sum + scan.redactionsApplied, 0),
      secretDetected: scans.some((scan) => scan.secretDetected),
    };
  }, true);
  // A key split over the items of a list shows only in the whole text.
  const holdsKey = result.redactionTypes.includes("private_key") && redactText(JSON.stringify(value)).redactionTypes.includes("private_key");
  if (holdsKey) {
    return result;
  }
  const indent = /^\s*[[{]\r?\n([ \t]+)/.exec(text)?.[1];
  // When no value holds a secret, a rule has most likely read two fields as one, and the text stays as it
  // is. It still counts as found, so it does not leave the computer by default.
  return {
    text: secretDetected ? JSON.stringify(value, null, indent) : text,
    redactionsApplied: Math.max(redactionsApplied, 1),
    redactionTypes: secretDetected ? Array.from(types) : result.redactionTypes,
    secretDetected: true,
  };
}

// "NAME=value", "name: value" or "someName = value" on a new line, but not the lines that belong at the
// top of a key. A line of the key itself mixes capitals, small letters and digits.
const NEXT_SETTING_RE =
  /(?:\s|\\+(?:[nrt]|u000[ad]))+[+-]?[^\S\r\n]*(?:export\s+)?\\*["']?(?!(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID):)(?:[A-Z][A-Z0-9_]{1,60}|[a-z][a-z_.-]{1,60}|[a-z]{2,20}(?:[A-Z][a-z]{1,20}){1,4})\\*["']?[^\S\r\n]*(?::=|=>|[:=])[^\S\r\n]*[^\s=]/;

function redactText(text) {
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
  // Backslashes still to be added before closing quotes, so that JSON still parses. They go in last:
  // adding them now would move where the later rules think a value ends.
  let owed = [];
  const redactSpans = (spans, type) => {
    const edits = [];
    const parts = [];
    let done = 0;
    for (const { start, end, placeholder } of spans) {
      recordMatch(type);
      parts.push(out.slice(done, start), placeholder);
      edits.push([start, end, placeholder.length]);
      done = end;
    }
    out = parts.join("") + out.slice(done);
    owed = moveOwed(owed, edits);
  };
  if (diffResult.count > 0) {
    redactionsApplied += diffResult.count;
    seenTypes.add("sensitive_diff_hunk");
  }

  // 1. PEM / OpenSSH / PGP Private Key blocks, with or without their END line
  redactSpans(findPrivateKeys(out, false), "private_key");

  const redactTokens = (rules) => {
    // 2. Database connection URIs (postgres, postgresql, mongodb, mongodb+srv, mysql, redis, rediss)
    out = out.replace(rules.dbUri, (full, offset, whole) => {
      const kept = escapingBackslashes(full, whole[offset + full.length]);
      let end = full.length - kept.length;
      while (".,;)".includes(full[end - 1])) end -= 1;
      const trailing = full.slice(end, full.length - kept.length);
      recordMatch("db_uri");
      return `[REDACTED_DB_URI]${trailing}${kept}`;
    });

    // 3. JSON Web Tokens. The ones after an escape have their own step at the end.
    if (rules === AT_WORD_BOUNDARY) {
      redactSpans(findJwts(out, false), "jwt");
    }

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
  // A key without its END line. The rules for NAME=value would take its first word only, and leave the
  // rest in view. A placeholder would make those rules skip the line, so a plain word stands in for the
  // key until they are done.
  let keyWord = "";
  const openKeys = out.includes("PRIVATE KEY") ? Array.from(findPrivateKeys(out, true)) : [];
  if (openKeys.length > 0) {
    keyWord = "Kq7Wz2Mx9Rt4";
    while (out.includes(keyWord)) keyWord += "Vb8";
    // A JWT on the next line looks like more of the key. It has its own rule.
    const jwts = Array.from(findJwts(out, true));
    let next = 0;
    for (const key of openKeys) {
      while (next < jwts.length && jwts[next].start <= key.start) next += 1;
      if (next < jwts.length && jwts[next].start < key.end) key.end = jwts[next].start;
      // Nor may it take the name of the next setting, or the value of that one stays in view.
      const setting = NEXT_SETTING_RE.exec(out.slice(key.start, key.end + 80));
      if (setting && key.start + setting.index < key.end) key.end = key.start + setting.index;
      key.placeholder = keyWord;
    }
    redactSpans(openKeys, "private_key");
  }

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

  if (keyWord) {
    replaceTracked(new RegExp(keyWord, "g"), () => "[REDACTED_PRIVATE_KEY]");
  }

  // Everything from here on only hides more. The vendor tokens come after the rules above, as those
  // hide a whole line only if it holds no placeholder yet.
  // JWTs first, or the body of an unclosed key takes the first part of a JWT on the next line.
  redactSpans(findJwts(out, true), "jwt");
  redactSpans(findPrivateKeys(out, true), "private_key");
  for (const [type, regex] of VENDOR_TOKENS) {
    replaceTracked(regex, (full, offset, whole) => {
      if (!startsToken(whole, offset)) {
        return full;
      }
      recordMatch(type);
      return "[REDACTED_TOKEN]";
    });
  }
  // Rules that look at the value as well as the shape around it.
  const redactValue = (regex, type, isSecret, placeholder = "[REDACTED_SECRET]", after = "") =>
    replaceTracked(regex, (full, lead, value) => {
      if (value.includes("[REDACTED_") || !isSecret(value)) {
        return full;
      }
      recordMatch(type);
      return lead + placeholder + after;
    });
  redactValue(URL_USERINFO_RE, "url_credentials", isUrlCredential, "[REDACTED_SECRET]", "@");
  redactValue(URL_KEY_RE, "generic_secret", (value) => isLiteralSecret(value.replace(/%[0-9A-F]{2}/gi, ""), OTHER));
  redactValue(BASIC_AUTH_RE, "basic_auth", isBasicCredential, "[REDACTED_TOKEN]");
  redactValue(AUTH_HEADER_RE, "auth_header", (value) => isLiteralSecret(value, SECRET), "[REDACTED_TOKEN]");
  redactValue(GO_DSN_RE, "url_credentials", (value) => value.length >= 4 && !isStandIn(value));
  redactValue(DOCKER_AUTH_RE, "basic_auth", isBasicCredential, "[REDACTED_TOKEN]");
  redactValue(BASE64_KEY_RE, "private_key", (value) => Buffer.from(value.slice(0, 80), "base64").toString("latin1").includes("PRIVATE KEY"));
  if (seenTypes.has("aws_access_key")) {
    redactValue(AWS_PAIR_RE, "aws_secret_key", () => true);
  }
  for (const regex of [SQL_PASSWORD_RE, TERRAFORM_DEFAULT_RE, PIPED_PASSWORD_RE, PASS_ARGUMENT_RE]) {
    redactValue(regex, "generic_secret", (value) => value.length >= 4 && !isStandIn(value));
  }
  replaceTracked(SECRET_LIST_RE, (full, lead, list) => {
    const tier = /^(?:pass)/i.test(lead) ? PASS : /^(?:token|credential)/i.test(lead) ? TOKEN : SECRET;
    const next = list.replace(LIST_ITEM_RE, (item, quote, quoted, dash, plain) => {
      const value = (quoted ?? plain).trim();
      if (value.includes("[REDACTED_") || !isLiteralSecret(value, tier, { quoted: quoted !== undefined })) {
        return item;
      }
      recordMatch("generic_secret");
      return quoted === undefined ? `${dash}[REDACTED_SECRET]` : `${quote}[REDACTED_SECRET]${quote}`;
    });
    return lead + next;
  });
  replaceTracked(VALUE_THEN_NAME_RE, (full, lead, quote, value) => {
    if (value.includes("[REDACTED_") || !isLiteralSecret(value, PASS, { quoted: true })) {
      return full;
    }
    recordMatch("generic_secret");
    return `${lead}[REDACTED_SECRET]`;
  });
  redactValue(YAML_VALUE_THEN_NAME_RE, "generic_secret", (value) => isLiteralSecret(value, PASS));
  redactValue(COMPARED_VALUE_RE, "generic_secret", (value) => isLiteralSecret(value, PASS, { quoted: true }));
  replaceTracked(COOKIE_RE, (full, lead, pairs) => {
    const next = redactCookiePairs(pairs);
    if (next === pairs) {
      return full;
    }
    recordMatch("cookie");
    return lead + next;
  });
  redactSpans(findUserArguments(out), "generic_secret");
  redactSpans(findNamedValues(out), "generic_secret");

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
