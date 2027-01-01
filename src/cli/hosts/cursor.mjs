// https://cursor.com/docs/mcp
import path from "node:path";
import { serverEntry } from "./entry.mjs";

// Cursor documents no command that adds a server, so its file is edited.
export const cursor = {
  id: "cursor",
  aliases: [],
  label: "Cursor (Grok Build)",
  plan({ env, project, cwd, homeDir }) {
    return {
      write: {
        file: path.join(path.resolve(project ? cwd : homeDir), ".cursor", "mcp.json"),
        entry: { type: "stdio", ...serverEntry(env) },
      },
    };
  },
};
