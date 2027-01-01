// The parts of a setup that are the same for every app.
import { redactSensitiveContent } from "../../safety/redact.mjs";

export const SERVER_NAME = "fusion-bridge";
export const SERVER_COMMAND = "npx";
export const SERVER_ARGS = Object.freeze(["-y", "fusion-bridge@latest"]);

/**
 * Checks a --llama-url value. It goes into a settings file or a command, so it may hold no password,
 * key or character that a shell would act on.
 * @param {string | undefined} value
 * @returns {string | null} what is wrong, or null
 */
export function llamaUrlProblem(value) {
  if (value === undefined || value === null) {
    return null;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return "--llama-url must be a full address, such as http://127.0.0.1:8080/v1.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "--llama-url must start with http:// or https://.";
  }
  if (url.username || url.password || url.search || url.hash || redactSensitiveContent(value).secretDetected) {
    return "--llama-url must not hold a user name, password, key or query. Setup writes no secrets.";
  }
  if (!/^[A-Za-z0-9:/._~[\]-]+$/.test(value)) {
    return "--llama-url holds a character that is not safe in a command.";
  }
  return null;
}

/** The environment for the server. Empty by default: the server is local-only and free without it. */
export function serverEnv({ llamaUrl, offline } = {}) {
  return {
    ...(llamaUrl ? { FUSION_LLAMA_BASE_URL: llamaUrl } : {}),
    ...(offline ? { FUSION_OFFLINE: "1" } : {}),
  };
}

export function serverEntry(env) {
  return {
    command: SERVER_COMMAND,
    args: [...SERVER_ARGS],
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

/** Repeats an environment flag: ["-e", "A=1", "-e", "B=2"]. */
export function envFlags(flag, env) {
  return Object.entries(env).flatMap(([name, value]) => [flag, `${name}=${value}`]);
}

/** One line for any shell. PowerShell drops a bare "--" when it starts an app installed with npm. */
export function commandLine(argv) {
  return argv.map((arg) => (arg === "--" ? '"--"' : arg)).join(" ");
}

export function mcpServersJson(entry) {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2);
}
