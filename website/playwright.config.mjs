import fs from "node:fs";
import { defineConfig } from "@playwright/test";

const winChromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const useLocalWinChrome =
  !process.env.CI && process.platform === "win32" && fs.existsSync(winChromePath);

export default defineConfig({
  testDir: "./tests",
  testMatch: /.*\.spec\.mjs/,
  timeout: 30000,
  use: {
    baseURL: "http://127.0.0.1:4321",
    ...(useLocalWinChrome ? { launchOptions: { executablePath: winChromePath } } : {}),
  },
  webServer: {
    command: "npx astro preview --port 4321 --host 127.0.0.1",
    url: "http://127.0.0.1:4321/fusion-bridge/",
    reuseExistingServer: !process.env.CI,
    timeout: 60000,
  },
});
