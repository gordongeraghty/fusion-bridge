import { isDeepStrictEqual } from "node:util";
import { SERVER_NAME } from "./entry.mjs";
import {
  findMatchingDelimiter,
  findRootOpenBrace,
  findTopLevelPropertyValueSpan,
  indentMultiline,
  insertPropertyIntoObjectSpan,
  isPlainObject,
  parseJsonc,
} from "./jsonc_text.mjs";

const KEY = "mcpServers";

/**
 * Adds the Fusion Bridge entry to the text of an { "mcpServers": {} } file. Everything outside that entry
 * stays as it was, comments included. An older entry keeps its own settings and gets the new command,
 * but loses the comments inside it.
 * @param {string | null} existing
 * @param {object} entry
 * @returns {{ ok: true, content: string, changed: boolean, replaced: boolean } | { ok: false, error: string }}
 */
export function addServerToJson(existing, entry) {
  const fail = (error) => ({ ok: false, error });
  const bom = existing?.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = (existing ?? "").slice(bom.length);
  if (text.trim() === "") {
    const content = `${JSON.stringify({ [KEY]: { [SERVER_NAME]: entry } }, null, 2)}\n`;
    return { ok: true, content, changed: true, replaced: false };
  }

  let config;
  try {
    config = parseJsonc(text);
  } catch (err) {
    return fail(`it is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!isPlainObject(config)) {
    return fail("it does not hold a JSON object");
  }
  const servers = config[KEY];
  if (servers !== undefined && !isPlainObject(servers)) {
    return fail(`its "${KEY}" setting is not an object`);
  }

  const old = servers?.[SERVER_NAME];
  const next = mergeEntry(old, entry);
  if (isDeepStrictEqual(old, next)) {
    return { ok: true, content: existing, changed: false, replaced: false };
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const json = JSON.stringify(next, null, 2);
  const open = findRootOpenBrace(text);
  const close = findMatchingDelimiter(text, open, "{", "}");
  const list = findTopLevelPropertyValueSpan(text, open, close, KEY);
  const current = list && findTopLevelPropertyValueSpan(text, list.start, list.end - 1, SERVER_NAME);
  let content;
  if (current) {
    content = text.slice(0, current.start) + indentMultiline(json, "    ", eol) + text.slice(current.end);
  } else if (list) {
    content = insertPropertyIntoObjectSpan(text, list.start, list.end - 1, SERVER_NAME, json, "    ", eol);
  } else {
    const block = JSON.stringify({ [SERVER_NAME]: next }, null, 2);
    content = insertPropertyIntoObjectSpan(text, open, close, KEY, block, "  ", eol);
  }

  // Read it back. Anything else that changed, such as one of two settings with the same name, means
  // that the edit was not safe.
  const wanted = { ...config, [KEY]: { ...servers, [SERVER_NAME]: next } };
  let written;
  try {
    written = parseJsonc(content);
  } catch {
    written = undefined;
  }
  if (!isDeepStrictEqual(written, wanted)) {
    return fail("its layout is too unusual to edit safely");
  }
  return { ok: true, content: bom + content, changed: true, replaced: old !== undefined };
}

function mergeEntry(old, entry) {
  if (!isPlainObject(old)) {
    return entry;
  }
  // An address belongs to a remote server, and would clash with the command.
  const { url, serverUrl, httpUrl, headers, ...kept } = old;
  const env = { ...(isPlainObject(old.env) ? old.env : {}), ...entry.env };
  return { ...kept, ...entry, ...(Object.keys(env).length > 0 ? { env } : {}) };
}
