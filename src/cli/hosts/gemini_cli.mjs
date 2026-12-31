// https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md
import { SERVER_ARGS, SERVER_COMMAND, SERVER_NAME, envFlags, mcpServersJson, serverEntry } from "./entry.mjs";

export const geminiCli = {
  id: "gemini-cli",
  aliases: ["gemini"],
  label: "Gemini CLI",
  plan({ env, project }) {
    const scope = project ? "project" : "user";
    return {
      // Here "--" stands after the command, before its arguments.
      command: [
        "gemini", "mcp", "add", "--scope", scope, ...envFlags("-e", env),
        SERVER_NAME, SERVER_COMMAND, "--", ...SERVER_ARGS,
      ],
      check: ["gemini", "mcp", "list"],
      undo: ["gemini", "mcp", "remove", "--scope", scope, SERVER_NAME],
      paste: {
        file: project ? ".gemini/settings.json" : "~/.gemini/settings.json",
        text: mcpServersJson(serverEntry(env)),
      },
    };
  },
};
