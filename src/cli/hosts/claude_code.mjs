// https://code.claude.com/docs/en/mcp
import { SERVER_ARGS, SERVER_COMMAND, SERVER_NAME, envFlags, mcpServersJson, serverEntry } from "./entry.mjs";

export const claudeCode = {
  id: "claude-code",
  aliases: ["claude"],
  label: "Claude Code",
  plan({ env, project }) {
    const scope = project ? "project" : "user";
    return {
      // --env takes several values, so another flag must stand between it and the name.
      command: [
        "claude", "mcp", "add", ...envFlags("--env", env), "--transport", "stdio", "--scope", scope,
        SERVER_NAME, "--", SERVER_COMMAND, ...SERVER_ARGS,
      ],
      check: ["claude", "mcp", "list"],
      undo: ["claude", "mcp", "remove", "--scope", scope, SERVER_NAME],
      note: "If Claude Code says that the name already exists, run the undo command first.",
      paste: { file: project ? ".mcp.json" : "~/.claude.json", text: mcpServersJson(serverEntry(env)) },
    };
  },
};
