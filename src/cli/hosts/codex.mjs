// https://learn.chatgpt.com/docs/extend/mcp
import { SERVER_ARGS, SERVER_COMMAND, SERVER_NAME, envFlags } from "./entry.mjs";

// JSON strings and lists of strings are valid TOML too.
function toml(env) {
  const pairs = Object.entries(env).map(([name, value]) => `${name} = ${JSON.stringify(value)}`);
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(SERVER_COMMAND)}`,
    `args = [${SERVER_ARGS.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    ...(pairs.length > 0 ? [`env = { ${pairs.join(", ")} }`] : []),
  ].join("\n");
}

export const codex = {
  id: "codex",
  aliases: [],
  label: "Codex",
  plan({ env, project }) {
    const paste = { file: project ? ".codex/config.toml" : "~/.codex/config.toml", text: toml(env) };
    if (project) {
      return { paste, note: "Codex reads a project file only in a project that you trust." };
    }
    return {
      command: [
        "codex", "mcp", "add", SERVER_NAME, ...envFlags("--env", env), "--", SERVER_COMMAND, ...SERVER_ARGS,
      ],
      check: ["codex", "mcp", "list"],
      undo: ["codex", "mcp", "remove", SERVER_NAME],
      note: "Codex waits 10 seconds for a server. If the first start is too slow, start Codex again.",
      paste,
    };
  },
};
