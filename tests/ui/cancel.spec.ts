import { expect, test } from "@playwright/test";
import { connect, httpProfile, mockBackend, openRecent, selectServer, snapshot } from "./backend";

/** Commands that wait until the server is cancelled or answered. */
function pendingCommands() {
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
  return {
    wait: (name: string) => new Promise((resolve, reject) => pending.set(name, { resolve, reject })),
    answer: (name: string, value: unknown) => pending.get(name)?.resolve(value),
    cancel: (name: string) => pending.get(name)?.reject({ kind: "cancelled", summary: "Cancelled", hint: null, details: null }),
  };
}

test("cancels a connection attempt without reporting an error", async ({ page }) => {
  const pending = pendingCommands();
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha"), httpProfile("beta")] } },
    commands: {
      connect_server: ({ profile }) => pending.wait((profile as { name: string }).name),
      cancel_requests: ({ request }) => pending.cancel((request as { serverName: string }).serverName),
    },
  });
  await openRecent(page, "a.json");

  // Both servers connect at the same time and are tracked separately.
  await connect(page);
  await selectServer(page, "beta");
  await connect(page);
  await expect(page.getByRole("button", { name: "Connecting" })).toBeVisible();
  await page.getByRole("button", { name: "Network" }).click();

  // A connection that finishes in the background does not change the view.
  pending.answer("alpha", snapshot("alpha"));
  await expect(page.locator(".server-row").filter({ hasText: "alpha" }).locator(".status-dot-connected")).toBeVisible();
  await expect(page.getByRole("button", { name: "Network" })).toHaveClass(/active/);
  await expect(page.getByRole("button", { name: "Connecting" })).toBeVisible();

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("cancels a running tool", async ({ page }) => {
  const pending = pendingCommands();
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha")] } },
    commands: {
      connect_server: () => snapshot("alpha"),
      call_tool: () => pending.wait("alpha"),
      cancel_requests: () => pending.cancel("alpha"),
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  await page.getByRole("button", { name: "Run tool" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator(".tool-result")).toContainText("Cancelled");
  await expect(page.getByRole("button", { name: "Run tool" })).toBeEnabled();
});
