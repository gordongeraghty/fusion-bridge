import fs from "node:fs";
import { writeFileAtomicWithBackup } from "../atomic_write.mjs";
import { commandLine, llamaUrlProblem, mcpServersJson, serverEnv } from "./entry.mjs";
import { addServerToJson } from "./json_config.mjs";

const LAST_STEP = 'Last step: restart the app and ask it: "Check fusion_status".';

/**
 * Sets up one app: edits its file, or prints the app's own command and changes nothing.
 * @param {{ id: string, label: string, plan: Function }} app
 * @param {{ dryRun: boolean, project: boolean, offline: boolean, json: boolean, llamaUrl?: string,
 *   cwd: string, homeDir: string, stdout: { write: Function }, stderr: { write: Function } }} options
 */
export function runAppSetup(app, options) {
  const { dryRun, project, json, stdout, stderr } = options;
  const finish = (result, text) => {
    if (json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      (result.ok ? stdout : stderr).write(`${text}\n`);
    }
    return { ...result, exitCode: result.ok ? 0 : 1 };
  };
  const fail = (error, more = {}) => finish({ ok: false, host: app.id, error, errors: [error], ...more }, `Error: ${error}`);

  const problem = llamaUrlProblem(options.llamaUrl);
  if (problem) {
    return fail(problem);
  }
  const plan = app.plan({ ...options, env: serverEnv(options) });
  const base = { ok: true, host: app.id, dry_run: dryRun, project };

  if (!plan.write) {
    return finish(
      {
        ...base,
        action: plan.command ? "run_command" : "paste",
        wrote: false,
        ...(plan.command
          ? { command: commandLine(plan.command), check: commandLine(plan.check), undo: commandLine(plan.undo) }
          : {}),
        paste: plan.paste,
        ...(plan.note ? { note: plan.note } : {}),
      },
      printedSteps(app, plan)
    );
  }

  const { file, entry } = plan.write;
  const stop = (reason) =>
    fail(
      `Did not change ${file}: ${reason}. Fix the file, or add this entry to it yourself:\n${mcpServersJson(entry)}`,
      { target_path: file }
    );
  let existing = null;
  try {
    if (fs.existsSync(file)) {
      const bytes = fs.readFileSync(file);
      existing = bytes.toString("utf8");
      // Writing text back would change bytes that are not UTF-8.
      if (!Buffer.from(existing, "utf8").equals(bytes)) {
        return stop("it is not saved as UTF-8 text");
      }
      fs.accessSync(file, fs.constants.W_OK);
    }
  } catch (err) {
    return stop(existing === null ? `it cannot be read (${err.code ?? err.message})` : "it is read-only");
  }
  let added;
  try {
    added = addServerToJson(existing, entry);
  } catch {
    added = { ok: false, error: "its layout is too unusual to edit safely" };
  }
  if (!added.ok) {
    return stop(added.error);
  }

  const result = { ...base, action: "write_file", target_path: file, existed: existing !== null, wrote: false, backup_path: null };
  if (!added.changed) {
    return finish(result, `${app.label} is already set up in ${file}. Nothing was changed.\n${LAST_STEP}`);
  }
  if (dryRun) {
    return finish({ ...result, content: added.content }, `Dry run. Nothing was written. ${file} would become:\n${added.content}`);
  }
  try {
    result.backup_path = writeFileAtomicWithBackup(file, added.content, { keepFirstBackup: true }).backupPath;
  } catch (err) {
    return stop(err instanceof Error ? err.message : String(err));
  }
  result.wrote = true;
  return finish(
    result,
    [
      `${added.replaced ? "Updated the Fusion Bridge entry for" : "Connected"} ${app.label} in ${file}`,
      ...(result.backup_path ? [`The old file is saved as ${result.backup_path}`] : []),
      ...(result.backup_path?.endsWith(".bak2") ? [`An older one stays in ${file}.bak`] : []),
      `To undo this, ${result.backup_path ? "put the old file back" : "delete the file"}, or remove "fusion-bridge" from it.`,
      LAST_STEP,
    ].join("\n")
  );
}

function printedSteps(app, { command, check, undo, note, paste }) {
  if (!command) {
    return [`Add this to ${paste.file} for ${app.label}. Nothing was changed.`, "If the file already has other servers, add only the fusion-bridge part next to them.", "", paste.text, "", ...(note ? [note] : []), LAST_STEP].join("\n");
  }
  return [
    `${app.label} has its own setup command. Nothing was changed yet. Copy this line and run it:`,
    "",
    `  ${commandLine(command)}`,
    "",
    `Check it: ${commandLine(check)}`,
    `Undo it:  ${commandLine(undo)}`,
    ...(note ? [note] : []),
    "",
    `If "${command[0]}" is not found, open ${paste.file} (~ is your user folder), or create it, and add this.`,
    "If the file already has other servers, add only the fusion-bridge part next to them.",
    "",
    paste.text,
    "",
    LAST_STEP,
  ].join("\n");
}
