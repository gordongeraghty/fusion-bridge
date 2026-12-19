import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { STARTER_PRESETS } from "../src/contracts/config_schema.mjs";
import { TOOL_SCHEMAS } from "../src/contracts/tool_schemas.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

test("docs_sync: tool readOnlyHint annotations match TOOL_SCHEMAS", () => {
  const cliRef = readRepoFile("docs/cli-reference.md");
  const webCliRef = readRepoFile("website/src/content/docs/reference/cli-and-tools.md");

  for (const [toolName, spec] of Object.entries(TOOL_SCHEMAS)) {
    const expected = `readOnlyHint: ${spec.annotations.readOnlyHint}`;
    const cliIdx = cliRef.indexOf(`### \`${toolName}\``);
    assert.notEqual(cliIdx, -1, `docs/cli-reference.md missing section for ${toolName}`);
    const cliNextSectionIdx = cliRef.indexOf("\n## ", cliIdx + 5);
    const cliNextSubIdx = cliRef.indexOf("### `", cliIdx + 5);
    const candidates = [cliNextSectionIdx, cliNextSubIdx].filter((i) => i !== -1);
    const cliNextIdx = candidates.length > 0 ? Math.min(...candidates) : -1;
    const cliSection = cliNextIdx === -1 ? cliRef.slice(cliIdx) : cliRef.slice(cliIdx, cliNextIdx);
    assert.ok(
      cliSection.includes(expected),
      `docs/cli-reference.md ${toolName} must declare ${expected}`
    );

    const webRowRe = new RegExp(`\\|\\s*\\\`${toolName}\\\`\\s*\\|([^\\n]+)\\|`);
    const webMatch = webCliRef.match(webRowRe);
    assert.ok(webMatch, `website cli-and-tools.md missing table row for ${toolName}`);
    assert.ok(
      webMatch[1].includes(expected),
      `website cli-and-tools.md ${toolName} must declare ${expected}`
    );
  }
});

test("docs_sync: preset max_cost_usd values match STARTER_PRESETS", () => {
  const docsCfg = readRepoFile("docs/configuration.md");
  const webCfg = readRepoFile("website/src/content/docs/reference/configuration.md");
  const widget = readRepoFile("website/src/components/SetupAndPresetBuilder.astro");

  assert.equal(docsCfg.includes("%APPDATA%"), false, "docs/configuration.md must not cite %APPDATA%");
  assert.equal(webCfg.includes("%APPDATA%"), false, "website configuration.md must not cite %APPDATA%");

  for (const [presetName, preset] of Object.entries(STARTER_PRESETS)) {
    const capNum = Number(preset.max_cost_usd);
    const capStr = capNum.toFixed(1);
    const capDollar = `$${capNum.toFixed(2)}`;

    const docsRowRe = new RegExp(`\\|\\s*\\\`${presetName}\\\`[^\\n]*\\|\\s*\\\`${capStr.replace(".", "\\.")}\\\`\\s*\\|`);
    assert.ok(docsRowRe.test(docsCfg), `docs/configuration.md ${presetName} must list max_cost_usd ${capStr}`);

    const webRowRe = new RegExp(`\\|\\s*\\\`${presetName}\\\`[^\\n]*\\|\\s*\\\`${capStr.replace(".", "\\.")}\\\`\\s*\\|`);
    assert.ok(webRowRe.test(webCfg), `website configuration.md ${presetName} must list max_cost_usd ${capStr}`);

    const widgetRe = new RegExp(
      `"${presetName}":\\s*\\{\\s*config:\\s*\\{[^}]*?max_cost_usd:\\s*${capNum === 0 ? "0(?:\\.0)?" : capStr.replace(".", "\\.")}[^}]*?\\},\\s*summary:\\s*"[^"]*?Spend Cap:\\s*\\${capDollar.replace(".", "\\.")}`
    );
    assert.ok(
      widgetRe.test(widget),
      `SetupAndPresetBuilder.astro ${presetName} must match max_cost_usd=${capNum} and ${capDollar}`
    );
  }
});

test("docs_sync: benchmark figures match docs/data/benchmark.json", () => {
  const benchmark = JSON.parse(readRepoFile("docs/data/benchmark.json"));
  const readme = readRepoFile("README.md");
  const designDoc = readRepoFile("website/src/content/docs/explanation/design-decisions-and-roadmap.md");

  for (const docText of [readme, designDoc]) {
    assert.equal(docText.includes("$0.40"), false, "Benchmark doc contains stale $0.40 total");
    assert.equal(docText.includes("+$0.25"), false, "Benchmark doc contains stale +$0.25 total");
    assert.ok(docText.includes(benchmark.context_tokens_avoided));
    assert.ok(docText.includes(benchmark.context_avoided_pct));
    assert.ok(docText.includes(benchmark.totals.single_pass.standard_3_15));
    for (const model of benchmark.models) {
      assert.ok(docText.includes(model.effective_prompt_tokens), `Missing ${model.effective_prompt_tokens}`);
      assert.ok(docText.includes(model.saved_standard), `Missing ${model.saved_standard}`);
    }
  }
});

test("docs_sync: localized READMEs use path-based lowercase locale links and legacy dead docs are absent", () => {
  const expectedLocales = [
    ["docs/i18n/README.es.md", "/fusion-bridge/es/"],
    ["docs/i18n/README.fr.md", "/fusion-bridge/fr/"],
    ["docs/i18n/README.ja.md", "/fusion-bridge/ja/"],
    ["docs/i18n/README.ko.md", "/fusion-bridge/ko/"],
    ["docs/i18n/README.zh-CN.md", "/fusion-bridge/zh-cn/"],
  ];

  for (const [filePath, expectedSuffix] of expectedLocales) {
    const content = readRepoFile(filePath);
    assert.equal(/\?lang=/.test(content), false, `${filePath} must not contain ?lang= links`);
    assert.ok(
      content.includes(`https://gordongeraghty.github.io${expectedSuffix}`),
      `${filePath} must link to https://gordongeraghty.github.io${expectedSuffix}`
    );
  }

  for (const removedPath of [
    "docs/index.html",
    "docs/sitemap.xml",
    "docs/gemini-decision-2-optional-pre-triage-spec.md",
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, removedPath)), false, `${removedPath} must be removed`);
  }
});

test("docs_sync: PRIVACY.md and Starlight privacy page are synced, accurate, and free of en/em dashes", () => {
  const rootPrivacyPath = path.join(REPO_ROOT, "PRIVACY.md");
  const webPrivacyPath = path.join(REPO_ROOT, "website", "src", "content", "docs", "reference", "privacy.md");
  assert.equal(fs.existsSync(rootPrivacyPath), true, "PRIVACY.md must exist at repo root");
  assert.equal(fs.existsSync(webPrivacyPath), true, "website/src/content/docs/reference/privacy.md must exist");

  const rootPrivacy = readRepoFile("PRIVACY.md");
  const webPrivacy = readRepoFile("website/src/content/docs/reference/privacy.md");
  const astroCfg = readRepoFile("website/astro.config.mjs");

  for (const [label, text] of [
    ["PRIVACY.md", rootPrivacy],
    ["website/src/content/docs/reference/privacy.md", webPrivacy],
  ]) {
    assert.equal(text.includes("%APPDATA%"), false, `${label} must not cite %APPDATA%`);
    assert.equal(text.includes("FUSION_NO_UPDATE_CHECK"), false, `${label} must not cite FUSION_NO_UPDATE_CHECK`);
    assert.equal(/[\u2013\u2014]/.test(text), false, `${label} must not contain en/em dashes`);
    assert.ok(text.includes("FUSION_DISABLE_UPDATE_CHECK"), `${label} must document FUSION_DISABLE_UPDATE_CHECK`);
    assert.ok(text.includes("~/.config/fusion-bridge/"), `${label} must document ~/.config/fusion-bridge/`);
  }

  assert.ok(
    astroCfg.includes("reference/privacy"),
    "website/astro.config.mjs must register reference/privacy in sidebar"
  );
});

test("docs_sync: Issue #10 robots sitemaps, README badge links, and lychee exclude remain fixed", () => {
  for (const robotsPath of ["docs/robots.txt", "website/public/robots.txt"]) {
    const robots = readRepoFile(robotsPath);
    assert.ok(robots.includes("sitemap-index.xml"), `${robotsPath} must reference sitemap-index.xml`);
    assert.equal(robots.includes("sitemap.xml"), false, `${robotsPath} must not reference sitemap.xml`);
  }

  const readme = readRepoFile("README.md");
  assert.equal(readme.includes("/stargazers"), false, "README.md must not link to /stargazers");

  const docsQuality = readRepoFile(".github/workflows/docs-quality.yml");
  assert.ok(
    docsQuality.includes("--exclude '^(file://)?/fusion-bridge/'"),
    ".github/workflows/docs-quality.yml must preserve lychee --exclude '^(file://)?/fusion-bridge/'"
  );
});
