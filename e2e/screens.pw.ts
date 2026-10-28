/**
 * The dashboard against the fixture in e2e/fixture.ts: home from the top, home one screen at
 * a time, the chat pane, and each filter. Every test starts from a fresh fixture with the
 * browser clock fixed at the fixture's NOW.
 */
import { expect, type Page, test } from "@playwright/test";
import { NOW } from "./fixture.ts";

function screen(name: string, body: (page: Page) => Promise<void>) {
  test(name, async ({ page }) => {
    await page.request.post("/__reset");
    await page.clock.setFixedTime(NOW);
    await page.goto("/");
    await expect(page.getByText("feat: workers panel").first()).toBeVisible();
    await expect(page.getByText("Loading")).toHaveCount(0);
    await body(page);
  });
}

const shot = (page: Page, name: string) =>
  expect(page).toHaveScreenshot(`${name}.png`, { fullPage: false });

/** The dashboard scrolls inside `main`, not the page, so a long capture is one per screen. */
const scroller = (page: Page) => page.locator("main > div.overflow-y-auto");

screen("home", async (page) => {
  await shot(page, "home");
});

screen("home-scrolled", async (page) => {
  const pane = scroller(page);
  const { height, total } = await pane.evaluate((el) => ({
    height: el.clientHeight,
    total: el.scrollHeight,
  }));
  const steps = Math.ceil(total / height) - 1;
  for (let i = 1; i <= steps; i++) {
    await pane.evaluate((el, top) => {
      el.scrollTop = top;
    }, i * height);
    await shot(page, `home-${i}`);
  }
});

screen("chat", async (page) => {
  const open = page.getByRole("button", { name: "Open the chat" });
  if (await open.isVisible()) await open.click();
  const chat = page.getByRole("complementary", { name: "Chat" });
  await expect(chat.getByText("Proposed the comment.")).toBeVisible();
  await shot(page, "chat");
});

const KINDS = [
  ["writes", "Writes"],
  ["questions", "Questions"],
  ["failures", "Failures"],
  ["proposals", "Proposals"],
  ["flight", "In flight"],
  ["releases", "Releases"],
  ["lately", "Lately"],
  ["research", "Research"],
] as const;

for (const [kind, label] of KINDS) {
  screen(`filter-${kind}`, async (page) => {
    await page.getByRole("button", { name: new RegExp(`^${label}\\s*\\d*$`) }).click();
    await shot(page, `filter-${kind}`);
  });
}

screen("filter-repo", async (page) => {
  await page.getByRole("button", { name: "parole", exact: true }).click();
  await shot(page, "filter-repo");
});

// The decision and its evidence remain readable and actionable in each viewport.
screen("proposal-details", async (page) => {
  await page.getByRole("button", { name: /^Proposals\s*\d*$/ }).click();
  const details = page.getByText("Decision details", { exact: true }).first();
  const card = details.locator("xpath=ancestor::div[contains(@class, 'rounded-xl')]");
  await expect(card.getByText(/Approve queues a job/)).toBeVisible();
  await expect(card.getByText("Dismiss hides this proposal for a week.")).toBeVisible();
  await details.click();
  await expect(card.getByText(/Author: josh/)).toBeVisible();
  await expect(card.getByText(/Linked PRs:/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await shot(page, "proposal-details");

  const requests: string[] = [];
  await page.route("**/api/work/*/*", async (route) => {
    requests.push(new URL(route.request().url()).pathname);
    await route.fulfill({ status: 200, json: {} });
  });
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(card.getByRole("button", { name: "Dismiss", exact: true })).toBeEnabled();
  await card.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[0]).toMatch(/\/api\/work\/work-[^/]+\/approve$/);
  expect(requests[1]).toBe(requests[0]?.replace(/approve$/, "dismiss"));
});

// A research document opens to its current revision, its links, revisions, and follow-up box.
screen("research-document", async (page) => {
  await page.getByRole("button", { name: /^Research$/ }).click();
  await page.getByRole("button", { name: /Can an OTP app on a Sprite wake/ }).click();
  await expect(page.getByText("five nodes idle at under a dollar a day")).toBeVisible();
  await expect(page.getByRole("list", { name: "Revisions" }).getByRole("listitem")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
  await shot(page, "research-document");
});
