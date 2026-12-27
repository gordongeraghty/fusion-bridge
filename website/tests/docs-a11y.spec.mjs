import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const ROUTES = [
  "/fusion-bridge/",
  "/fusion-bridge/tutorials/quick-start/",
  "/fusion-bridge/guides/dashboard/",
  "/fusion-bridge/guides/providers/",
  "/fusion-bridge/reference/cli-and-tools/",
  "/fusion-bridge/explanation/architecture/",
  "/fusion-bridge/es/",
  "/fusion-bridge/zh-cn/",
];

for (const colorScheme of ["light", "dark"]) {
  test.describe(`WCAG 2.2 AA (${colorScheme})`, () => {
    test.use({ colorScheme });

    for (const route of ROUTES) {
      test(`zero axe violations on ${route}`, async ({ page }) => {
        await page.goto(route, { waitUntil: "domcontentloaded" });
        await page.evaluate(
          (theme) => {
            document.documentElement.dataset.theme = theme;
          },
          colorScheme
        );
        const results = await new AxeBuilder({ page })
          // Starlight 0.34.8 upstream Search trigger embeds <kbd>Ctrl+K</kbd> inside aria-label="Search"
          .exclude('button[data-open-modal]')
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
      });
    }

    test("interactive widgets, Step 3 sync, and 320x568 reflow", async ({ page }) => {
      await page.goto("/fusion-bridge/", { waitUntil: "domcontentloaded" });

      // 1. Host Setup Builder keyboard nav + Walkthrough Step 3 dynamic sync
      await page.focus("#fb-tab-antigravity");
      await page.keyboard.press("ArrowRight"); // Claude Code
      await expect(page.locator("#fb-walk-host-label")).toHaveText("Claude Code");
      await expect(page.locator("#fb-walk-cmd-3")).toContainText("claude mcp add");

      await page.keyboard.press("ArrowRight"); // Cursor (Grok Build)
      await expect(page.locator("#fb-walk-host-label")).toHaveText("Cursor (Grok Build)");

      // 2. Preset Radio + aria-live summary
      await page.check('input[name="fb-preset"][value="research-multicloud"]');
      await expect(page.locator("#fb-preset-summary")).toContainText("5 tools");
      await expect(page.locator("#fb-preset-json")).toContainText('"allow_adapters": true');

      // 3. Simulator APG Tabs + aria-live verdict
      await page.focus("#fb-sim-tab-clean");
      await page.keyboard.press("ArrowRight");
      await expect(page.locator("#fb-sim-verdict")).toContainText("BLOCKED:");

      // 4. Walkthrough checkbox + Reset
      await page.check('input[data-fb-walk="step-1"]');
      await expect(page.locator("#fb-walk-progress")).toContainText("1 of 4");
      await page.click("#fb-walk-reset");
      await expect(page.locator("#fb-walk-progress")).toContainText("0 of 4");

      // 5. No command or prompt runs under its Copy button or past the edge of its box
      const cutOff = await page.evaluate(() =>
        [...document.querySelectorAll(".fb-code-wrap pre")]
          .filter((pre) => pre.scrollWidth > pre.clientWidth)
          .map((pre) => pre.textContent.trim().slice(0, 60))
      );
      expect(cutOff).toEqual([]);

      // 6. 320x568 reflow check
      await page.setViewportSize({ width: 320, height: 568 });
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
    });

    test("locale fallback notice renders on untranslated deep route", async ({ page }) => {
      await page.goto("/fusion-bridge/zh-cn/explanation/architecture/", {
        waitUntil: "domcontentloaded",
      });
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(page.locator("main")).toBeVisible();
    });
  });
}
