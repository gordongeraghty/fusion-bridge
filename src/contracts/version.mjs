import fs from "node:fs";
import { fileURLToPath } from "node:url";

let cachedVersion = null;

/**
 * Reads the package version from root package.json once and caches it.
 * @returns {string}
 */
export function readPackageVersion() {
  if (cachedVersion) {
    return cachedVersion;
  }
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (typeof parsed?.version === "string" && parsed.version.trim().length > 0) {
      cachedVersion = parsed.version.trim();
      return cachedVersion;
    }
  } catch {
    // Fallback to current release version if package.json cannot be read
  }
  cachedVersion = "2.3.0";
  return cachedVersion;
}
