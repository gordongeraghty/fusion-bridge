// Project rules come from the user's own config (project_rules). The package names no project.

export const PROJECT_RULE_KEYS = Object.freeze(["local_only", "no_free_cloud", "no_qwen"]);

const MAX_ENTRIES = 100;
const MAX_ENTRY_LENGTH = 200;
// A separator would make an entry that can never match a folder name, so it is refused too.
const FORBIDDEN_RE = /[\r\n\u2028\u2029\\/|]/;

/** Returns a clean copy of project_rules, or undefined and one error for each thing that is wrong. */
export function validateProjectRules(raw, errors) {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push('"project_rules" must be a plain object.');
    return undefined;
  }
  const rules = {};
  for (const [key, list] of Object.entries(raw)) {
    if (!PROJECT_RULE_KEYS.includes(key)) {
      errors.push(`"project_rules" has an unknown key "${key}". Allowed: ${PROJECT_RULE_KEYS.join(", ")}.`);
      continue;
    }
    const valid =
      Array.isArray(list) &&
      list.length <= MAX_ENTRIES &&
      list.every(
        (entry) =>
          typeof entry === "string" &&
          entry.trim().length > 0 &&
          entry.length <= MAX_ENTRY_LENGTH &&
          !FORBIDDEN_RE.test(entry)
      );
    if (!valid) {
      errors.push(
        `"project_rules.${key}" must be an array of at most ${MAX_ENTRIES} folder names, each a non-empty string of at most ${MAX_ENTRY_LENGTH} characters with no line break, "/", "\\" or "|".`
      );
      continue;
    }
    rules[key] = [...list];
  }
  return rules;
}

const fold = (text) => text.normalize("NFC").toLowerCase();

// "*" stands for any run of characters. Plain string searches only, so no entry acts as a regular
// expression and a hostile name cannot cause backtracking.
function matchesWholeName(name, pattern) {
  const parts = pattern.split("*");
  const first = parts.shift();
  const last = parts.pop();
  const end = name.length - last.length;
  if (end < first.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  let from = first.length;
  for (const part of parts) {
    const at = name.indexOf(part, from);
    if (at === -1 || at + part.length > end) return false;
    from = at + part.length;
  }
  return true;
}

/**
 * True when a folder name in the path or name matches an entry. A plain word matches any folder name
 * that contains it; an entry with "*" must match a whole folder name. Case is ignored.
 */
export function matchesProjectRule(repoName, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  const names = fold(String(repoName || "")).split(/[\\/|]+/).filter(Boolean);
  return entries.some((entry) => {
    const rule = fold(String(entry).trim());
    if (!rule) return false;
    return names.some((name) =>
      rule.includes("*") ? matchesWholeName(name, rule) : name.includes(rule)
    );
  });
}
