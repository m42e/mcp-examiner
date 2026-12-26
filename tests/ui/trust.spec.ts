import { expect, test } from "@playwright/test";
import { connect, mockBackend, openRecent, snapshot, stdioProfile } from "./backend";

test("asks before an imported server is started for the first time", async ({ page }) => {
  let connections = 0;
  const profile = { ...stdioProfile("local"), trusted: false };
  profile.transport = { ...profile.transport, args: ["server.mjs", "--unsafe"] };
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [profile] } },
    commands: {
      connect_server: () => {
        connections += 1;
        return snapshot("local");
      },
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  const dialog = page.getByRole("dialog", { name: "Trust local?" });
  await expect(dialog).toContainText("node server.mjs --unsafe");
  await page.screenshot({ path: "test-results/trust.png" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(connections).toBe(0);

  await connect(page);
  await dialog.getByRole("button", { name: "Trust and connect" }).click();
  await expect(page.getByRole("button", { name: "Disconnect", exact: true })).toBeVisible();

  // The approval is remembered, but not for another command.
  await page.reload();
  await openRecent(page, "a.json");
  await connect(page);
  await expect(page.getByRole("button", { name: "Disconnect", exact: true })).toBeVisible();
  expect(connections).toBe(2);
  profile.transport = { ...profile.transport, args: ["other.mjs"] };
  await page.reload();
  await openRecent(page, "a.json");
  await connect(page);
  await expect(dialog).toContainText("node other.mjs");
  expect(connections).toBe(2);
});
