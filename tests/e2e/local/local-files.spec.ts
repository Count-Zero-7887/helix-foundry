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
    "Feed notes: 3 candidate files, 1 left out (1 pdf_off).",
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

test("rejects a bad PDF streams entry before Test and Save", async ({
  page,
}) => {
  let testCalls = 0;
  let createCalls = 0;
  await page.route("**/foundry/connectors:test", async (route) => {
    testCalls++;
    await route.continue();
  });
  await page.route("**/foundry/connectors", async (route) => {
    const url = route.request().url();
    if (
      route.request().method() === "POST" &&
      !url.includes("connectors:test")
    ) {
      createCalls++;
    }
    await route.continue();
  });

  await openPicker(page);
  await dialog(page)
    .getByRole("button", { name: "Local files", exact: true })
    .click();
  const form = dialog(page);
  await form.getByLabel("Name").first().fill("notes");
  const pdf = form.getByLabel("PDF streams");
  const message = "PDF streams must be a whole number from 0 to 8.";

  await pdf.fill("9");
  await form.getByRole("button", { name: "Test connection" }).click();
  await expect(form.getByText(message)).toBeVisible();
  await expect(pdf).toHaveAttribute("aria-invalid", "true");
  expect(testCalls).toBe(0);

  await pdf.fill("two");
  await form.getByRole("button", { name: "Test connection" }).click();
  await expect(form.getByText(message)).toBeVisible();
  await expect(pdf).toHaveAttribute("aria-invalid", "true");
  expect(testCalls).toBe(0);

  await pdf.fill("2");
  await form.getByRole("button", { name: "Test connection" }).click();
  await expect(form).toContainText(/candidate files/i);
  expect(testCalls).toBe(1);

  await pdf.fill("9");
  await form.getByRole("button", { name: "Test connection" }).click();
  await expect(form.getByText(message)).toBeVisible();
  await expect(
    form.getByRole("button", { name: /Connect and sync/ }),
  ).toHaveCount(0);
  expect(createCalls).toBe(0);
});
