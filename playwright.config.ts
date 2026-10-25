import { defineConfig } from "@playwright/test";

// Screenshots of the dashboard against the fixture in e2e/fixture.ts. `bb screenshots`
// rewrites the ones that changed; `bb screenshots-check` reports differences without writing.
const port = 8798;
const phone = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
};

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.pw.ts",
  workers: 1,
  reporter: [["list"]],
  snapshotPathTemplate: "docs/screenshots/{projectName}/{arg}{ext}",
  expect: {
    toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: "disabled", caret: "hide" },
  },
  use: {
    baseURL: `http://localhost:${port}`,
    timezoneId: "UTC",
    locale: "en-US",
    serviceWorkers: "block",
  },
  projects: [
    { name: "phone", use: { ...phone, colorScheme: "light" } },
    { name: "phone-dark", use: { ...phone, colorScheme: "dark" } },
    {
      name: "tablet",
      use: {
        viewport: { width: 820, height: 1180 },
        deviceScaleFactor: 1,
        hasTouch: true,
        colorScheme: "light",
      },
    },
    {
      name: "desktop",
      use: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: "light" },
    },
  ],
  webServer: {
    command: `npm run build && PORT=${port} node e2e/server.ts`,
    url: `http://localhost:${port}/api/status`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
