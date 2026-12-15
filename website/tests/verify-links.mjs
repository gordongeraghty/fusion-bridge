import fs from "node:fs";
import path from "node:path";

const DIST_DIR = path.resolve(import.meta.dirname, "..", "dist");
const BASE_PREFIX = "/fusion-bridge";

function collectHtmlFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectHtmlFiles(full));
    else if (entry.name.endsWith(".html")) out.push(full);
  }
  return out;
}

function resolveTarget(currentFile, rawRef) {
  if (!rawRef || rawRef.startsWith("#")) return null;
  if (/^(https?:|mailto:|tel:|data:|javascript:)/i.test(rawRef)) return null;
  const clean = rawRef.split("#")[0].split("?")[0];
  if (!clean) return null;

  let targetPath;
  if (clean.startsWith("/")) {
    const rel = clean.startsWith(BASE_PREFIX) ? clean.slice(BASE_PREFIX.length) : clean;
    targetPath = path.join(DIST_DIR, rel.replace(/^\/+/, ""));
  } else {
    targetPath = path.resolve(path.dirname(currentFile), clean);
  }

  if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
    targetPath = path.join(targetPath, "index.html");
  } else if (!fs.existsSync(targetPath) && fs.existsSync(path.join(targetPath, "index.html"))) {
    targetPath = path.join(targetPath, "index.html");
  }
  return targetPath;
}

const htmlFiles = collectHtmlFiles(DIST_DIR);
const broken = [];

for (const file of htmlFiles) {
  const html = fs.readFileSync(file, "utf8");
  const attrRe = /\b(?:href|src)="([^"]+)"/g;
  let match;
  while ((match = attrRe.exec(html)) !== null) {
    const ref = match[1].trim();
    const target = resolveTarget(file, ref);
    if (target && !fs.existsSync(target)) {
      broken.push({ from: path.relative(DIST_DIR, file), ref, resolved: path.relative(DIST_DIR, target) });
    }
  }
}

console.log(JSON.stringify({ checkedHtmlFiles: htmlFiles.length, brokenCount: broken.length, broken }, null, 2));
if (broken.length > 0) process.exit(1);
