// Which project a request belongs to, for project_rules. One function, so that routing, compute
// adapters and adapter probes agree.

import fs from "node:fs";
import path from "node:path";
import { selectStrictestPolicyRepo } from "./airlock.mjs";

const clean = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");

// The path as written and where it really is (links, junctions and Windows short names).
function bothForms(target) {
  try {
    return [target, fs.realpathSync.native(target)];
  } catch {
    return [target];
  }
}

/** Paths of the images a request names, resolved the way the image loader resolves them. */
export function imageFilePaths(images, pathGuardOptions) {
  if (!Array.isArray(images)) return [];
  const base = pathGuardOptions?.baseDir || pathGuardOptions?.allowedRoots?.[0] || process.cwd();
  return images.filter((img) => clean(img?.path)).map((img) => path.resolve(base, clean(img.path)));
}

/** Paths of loaded files, as written and as resolved. */
export function loadedFilePaths(loadedFiles, pathGuardOptions) {
  const base = path.resolve(pathGuardOptions?.baseDir || process.cwd());
  return loadedFiles.flatMap((file) => [path.resolve(base, clean(file.requestedPath)), file.resolvedPath]);
}

/**
 * The name the project rules are checked against. The strictest rule of the server's folder, the
 * configured names and the folder of every file in the request wins. A caller's own name can add a
 * rule but never remove one.
 */
export function resolveProjectName({ config = {}, runtime = {}, requestName, filePaths = [] } = {}) {
  const rules = config.project_rules;
  const serverRoot = clean(runtime.repoRoot ?? runtime.pathGuardOptions?.baseDir);
  const caller = clean(requestName);
  const anchors = [serverRoot, runtime.repoName, config.repo_name];
  if (rules) {
    if (serverRoot) anchors.push(...bothForms(serverRoot));
    for (const file of [...filePaths, ...(runtime.projectFiles ?? [])]) {
      anchors.push(...bothForms(file).map((form) => path.dirname(form)));
    }
  }
  const strictest = selectStrictestPolicyRepo(anchors, rules);
  if (strictest) {
    return (caller && selectStrictestPolicyRepo([strictest, caller], rules)) || strictest;
  }
  return caller || serverRoot || clean(runtime.repoName) || clean(config.repo_name);
}
