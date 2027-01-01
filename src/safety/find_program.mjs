import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// The server runs inside the user's project, so a program started by its bare name could be one that
// the project brought with it (Windows looks in the working folder first, and npx puts the project's
// node_modules/.bin first in PATH). Every program named that way is looked up here and started by its
// full path.

const isWin = process.platform === "win32";
const cache = new Map();

// Windows' own programs are taken from Windows, whatever PATH says.
const SYSTEM_PROGRAMS = Object.freeze({
  taskkill: ["System32", "taskkill.exe"],
  tasklist: ["System32", "tasklist.exe"],
  powershell: ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
});

function realPath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(target, folder) {
  const fold = (p) => (isWin ? p.toLowerCase() : p);
  const rel = path.relative(fold(folder), fold(target));
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Desktop apps often start the server in the home folder, in System32 or at the root of a drive. That is
// not a project, and it holds the user's own programs or those of Windows.
const holdsPrograms = (folder) => isInside(realPath(os.homedir()), folder) || path.dirname(folder) === folder;
const isWindowsFolder = (folder) => isWin && isInside(folder, realPath(process.env.SystemRoot || "C:\\Windows"));

// The folders themselves, and the node_modules/.bin of each of them and of every folder above.
function blockedFolders(folders) {
  const own = folders.flatMap((dir) => [path.resolve(dir), realPath(dir)]);
  const bins = [];
  for (let dir of own) {
    for (;;) {
      bins.push(path.join(dir, "node_modules", ".bin"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const projects = own.filter((dir) => !holdsPrograms(dir) && !isWindowsFolder(dir));
  return [...projects, ...bins];
}

// On Windows "\tools" is still relative to the current drive, so a drive or a share is required.
function isFullPath(entry) {
  return isWin ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(entry) : path.isAbsolute(entry);
}

function isRunnableFile(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!isWin) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (err) {
    // A Windows app execution alias (the Store's python, for one) cannot be followed, but it starts.
    if (!isWin || err.code === "ENOENT") return false;
    try {
      return !fs.lstatSync(file).isDirectory();
    } catch {
      return false;
    }
  }
}

// A name is tried the way a start without a shell tries it: .com and .exe are added, .bat and .cmd
// are not, so those run only when the name says so.
function candidateNames(name) {
  if (!isWin) return [name];
  const added = [`${name}.com`, `${name}.exe`];
  return path.extname(name) ? [name, ...added] : added;
}

/**
 * Finds a program. A path (absolute, or relative with a slash) is returned as given. A bare name is
 * looked up on PATH, ignoring empty and relative entries, anything inside a project folder or the
 * current folder, and the node_modules/.bin of those folders and of the folders above them. The home
 * folder, a drive root and the Windows folder do not count as a project.
 * Also returns the environment for the child, with only the kept PATH entries.
 *
 * @param {string} name
 * @param {{ env?: Record<string, string | undefined>, projectDirs?: string[], cwd?: string }} [options]
 * @returns {{ file: string | null, env: Record<string, string> }}
 */
export function findProgram(name, { env = process.env, projectDirs = [], cwd = process.cwd() } = {}) {
  const pathKeys = Object.keys(env).filter((key) => (isWin ? /^path$/i.test(key) : key === "PATH"));
  const rawPath = String(env[pathKeys.includes("PATH") ? "PATH" : pathKeys[0]] ?? "");
  const folders = [...projectDirs, cwd].map((dir) => path.resolve(dir));
  const cacheKey = JSON.stringify([rawPath, folders]);
  let search = cache.get(cacheKey);
  if (!search) {
    const blocked = blockedFolders(folders);
    const isBlocked = (target) => blocked.some((folder) => isInside(target, folder));
    const kept = rawPath
      .split(path.delimiter)
      .map((raw) => (isWin ? raw.replace(/"/g, "") : raw))
      .filter((entry) => isFullPath(entry) && !isBlocked(path.resolve(entry)) && !isBlocked(realPath(entry)));
    search = { kept, isBlocked, found: new Map() };
    cache.set(cacheKey, search);
  }

  const childEnv = { ...env };
  for (const key of pathKeys) delete childEnv[key];
  childEnv.PATH = search.kept.join(path.delimiter);
  childEnv.NoDefaultCurrentDirectoryInExePath = "1";

  const system = isWin ? SYSTEM_PROGRAMS[name.toLowerCase().replace(/\.exe$/, "")] : undefined;
  let file = null;
  if (/[\\/]/.test(name) && (isWin || name.includes("/"))) {
    file = name;
  } else if (system) {
    file = path.join(process.env.SystemRoot || "C:\\Windows", ...system);
  } else {
    file = search.found.get(name) ?? null;
    for (let i = 0; !file && i < search.kept.length; i += 1) {
      file =
        candidateNames(name)
          .map((candidate) => path.join(search.kept[i], candidate))
          .find((candidate) => isRunnableFile(candidate) && !search.isBlocked(realPath(candidate))) ?? null;
    }
    // Only a program that was found is remembered, so one installed later is still picked up.
    if (file) search.found.set(name, file);
  }
  return { file, env: childEnv };
}

/** findProgram for git, whose project folder is the one it is run in. */
export function findGit({ env = process.env, projectDir, cwd = process.cwd() }) {
  const found = findProgram("git", { env, projectDirs: [projectDir], cwd });
  return { gitPath: found.file, env: found.env };
}

/** Runs git in a folder. When no safe git is found, the result looks like a failed start. */
export function runGit(args, { cwd, ...options }) {
  const { gitPath, env } = findGit({ projectDir: cwd });
  if (!gitPath) return { status: null, stdout: null };
  return spawnSync(gitPath, args, { ...options, cwd, env, shell: false });
}

function notFound(command) {
  const err = new Error(`spawn ${command} ENOENT: no "${command}" on PATH outside the project folder`);
  Object.assign(err, { code: "ENOENT", syscall: `spawn ${command}`, path: command });
  return err;
}

function resolveStart(command, options) {
  const { file, env } = findProgram(command, { env: options.env ?? process.env });
  if (!file) throw notFound(command);
  return [file, { ...options, env }];
}

/** child_process.spawn by full path. A missing program is reported by an "error" event, as spawn does. */
export function safeSpawn(command, args, options = {}) {
  let start;
  try {
    start = resolveStart(command, options);
  } catch (err) {
    const child = new EventEmitter();
    process.nextTick(() => child.emit("error", err));
    return child;
  }
  return spawn(start[0], args, start[1]);
}

/** child_process.execFileSync by full path. */
export function safeExecFileSync(command, args, options = {}) {
  const [file, resolved] = resolveStart(command, options);
  return execFileSync(file, args, resolved);
}

/** The promise form of child_process.execFile, by full path. */
export async function safeExecFileAsync(command, args, options = {}) {
  const [file, resolved] = resolveStart(command, options);
  return promisify(execFile)(file, args, resolved);
}
