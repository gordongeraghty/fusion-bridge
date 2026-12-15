import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: /.*\.spec\.mjs/,
  timeout: 30000,
  use: {
    baseURL: "http://127.0.0.1:4321",
    ...(process.env.CI
      ? {}
      : { launchOptions: { executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" } }),
  },
  webServer: {
    command: "npx astro preview --port 4321 --host 127.0.0.1",
    url: "http://127.0.0.1:4321/fusion-bridge/",
    reuseExistingServer: !process.env.CI,
    timeout: 60000,
  },
});
