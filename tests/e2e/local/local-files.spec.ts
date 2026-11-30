import { expect, test as base, type Page } from "@playwright/test";
import { e2eLocalPorts } from "../../../mock/env";

// Local files connector form against the local mock: add from the picker and
// from a kind link, test, save, edit only allowEmpty.

const MOCK = `http://127.0.0.1:${e2eLocalPorts.mock}`;

const test = base.extend<{ fresh: void }>({
  fresh: [
    // Playwright fixtures must destructure their first argument.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      await fetch(`${MOCK}/__mock/reset`, { method: "POST" });
      await use();
    },
    { auto: true },
  ],
});

const dialog = (page: Page) => page.locator("dialog[open]");

async function openPicker(page: Page) {
  await page.goto("/data");
  await page.getByRole("button", { name: "Add data" }).first().click();
  await expect(dialog(page)).toHaveAttribute(
    "aria-label",
    "Where is your data?",
  );
}

test("reaches the form from the picker and from a kind link", async ({
  page,
}) => {
  await openPicker(page);
  await expect(
    dialog(page).getByRole("button", { name: "Local files", exact: true }),
  ).toBeVisible();
  await dialog(page)
    .getByRole("button", { name: "Local files", exact: true })
    .click();
  await expect(dialog(page)).toHaveAttribute("aria-label", "Local files");
  await expect(dialog(page).getByText(/sources base/i)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Close" }).click();

  await page.goto("/data?add=local_files");
  await expect(dialog(page)).toHaveAttribute("aria-label", "Local files");
});

test("adds a connector, tests it, saves, and edits only allow empty", async ({
  page,
}) => {
  await openPicker(page);
  await dialog(page)
    .getByRole("button", { name: "Local files", exact: true })
    .click();
  await dialog(page).getByLabel("Name").first().fill("notes");
  await dialog(page).getByRole("button", { name: "Test connection" }).click();
  await expect(dialog(page)).toContainText(
    "Feed notes: 3 candidate files, 1 left out (1 other_type).",
  );
  await dialog(page)
    .getByRole("button", { name: "Connect and sync", exact: true })
    .click();
  await dialog(page)
    .getByRole("button", { name: /^Open / })
    .click();
  await expect(page).toHaveURL(/\/data\/connections\//);
  await expect(
    page.getByRole("heading", { level: 1, name: "notes" }),
  ).toBeVisible();
  await expect(
    page
      .locator(".hf-kv-row")
      .filter({ has: page.locator("dt", { hasText: /^Connector$/ }) }),
  ).toHaveText(/Local files/);
  await expect(page.getByText(/1 bucket/i)).toBeVisible();

  await page.getByRole("button", { name: "Connection actions" }).click();
  await page.getByRole("menuitem", { name: "Edit connection" }).click();
  const edit = page.getByRole("dialog", { name: /Edit / });
  const feed = edit.getByRole("group", { name: "Feed 1" });
  await expect(feed.getByLabel("Name")).toBeDisabled();
  await expect(feed.getByLabel("Buckets")).toBeDisabled();
  await expect(
    edit.getByRole("checkbox", { name: "Include files made by a tool" }),
  ).toBeDisabled();
  await expect(
    edit.getByRole("button", { name: "Add feed", exact: true }),
  ).toHaveCount(0);
  const allow = edit.getByRole("checkbox", { name: /Allow an empty folder/i });
  await expect(allow).toBeEnabled();
  await allow.check();
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(
    page
      .locator(".hf-kv-row")
      .filter({ has: page.locator("dt", { hasText: /^Empty folder$/ }) }),
  ).toContainText("Allowed");
  await expect(page.getByText(/1 bucket/i)).toBeVisible();
});
