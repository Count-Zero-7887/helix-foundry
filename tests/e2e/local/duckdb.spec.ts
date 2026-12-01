import { expect, test } from "@playwright/test";
import { e2eLocalPorts } from "../../../mock/env";

test("discovers DuckDB tables, syncs a selection, and restores it on edit", async ({
  page,
}) => {
  await fetch(`http://127.0.0.1:${e2eLocalPorts.mock}/__mock/reset`, {
    method: "POST",
  });
  await page.goto("/data");
  await page.getByRole("button", { name: "Add data" }).first().click();
  const dialog = page.locator("dialog[open]");
  await dialog
    .getByRole("group", { name: "Or connect a database" })
    .getByRole("button", { name: "DuckDB", exact: true })
    .click();
  const alias = dialog.getByLabel("Database alias");
  await alias.fill("demo");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await dialog.getByRole("checkbox", { name: /^accounts/ }).uncheck();
  await dialog.getByRole("button", { name: "Connect and sync" }).click();
  await dialog.getByRole("button", { name: /^Open / }).click();
  await expect(
    page.getByRole("heading", { name: "demo", level: 1 }),
  ).toBeVisible();
  await expect(
    page
      .locator(".hf-kv-row")
      .filter({ has: page.getByText("Tables", { exact: true }) }),
  ).toContainText("invoices");
  await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled();
  const synced = page.getByRole("list", { name: "Synced tables" });
  await expect(synced.getByRole("listitem")).toHaveCount(1);
  await expect(synced.getByRole("link", { name: /^invoices/ })).toContainText(
    "3 rows",
  );
  await page.getByRole("button", { name: "Connection actions" }).click();
  await page.getByRole("menuitem", { name: "Edit connection" }).click();
  await expect(alias).toHaveValue("demo");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(
    dialog.getByRole("checkbox", { name: /^accounts/ }),
  ).not.toBeChecked();
  await expect(
    dialog.getByRole("checkbox", { name: /^invoices/ }),
  ).toBeChecked();
});
