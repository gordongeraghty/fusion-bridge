// https://antigravity.google/docs/mcp
import { SERVER_ARGS, SERVER_COMMAND, SERVER_NAME, envFlags, mcpServersJson, serverEntry } from "./entry.mjs";

export const antigravity = {
  id: "antigravity",
  aliases: ["agy"],
  label: "Antigravity",
  plan({ env, project }) {
    const paste = {
      file: project ? ".agents/mcp_config.json" : "~/.gemini/config/mcp_config.json",
      text: mcpServersJson(serverEntry(env)),
    };
    if (project) {
      return { paste, note: "Antigravity reads a workspace file only in a workspace that you trust." };
    }
    return {
      // Flags after the name are refused.
      command: ["agy", "mcp", "add", ...envFlags("-e", env), SERVER_NAME, "--", SERVER_COMMAND, ...SERVER_ARGS],
      check: ["agy", "mcp", "list"],
      undo: ["agy", "mcp", "remove", SERVER_NAME],
      paste,
    };
  },
};
