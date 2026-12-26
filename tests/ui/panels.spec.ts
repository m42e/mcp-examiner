import { expect, test, type Page } from "@playwright/test";
import { connect, httpProfile, mockBackend, openRecent, selectServer, snapshot } from "./backend";

const openTab = (page: Page, name: RegExp) =>
  page.locator(".workspace-tabs").getByRole("button", { name }).click();

function tool(name: string, inputSchema: unknown) {
  return { name, title: null, description: null, inputSchema, outputSchema: null, annotations: null, metadata: null };
}

const messageSchema = { type: "object", properties: { message: { type: "string" } }, required: ["message"] };

test("keeps input and results when the view changes", async ({ page }) => {
  let finish: (value: unknown) => void = () => undefined;
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha"), httpProfile("beta")] } },
    commands: {
      connect_server: () => snapshot("alpha", { tools: [tool("echo", messageSchema), tool("other", messageSchema)] }),
      disconnect_server: () => null,
      call_tool: () => new Promise((resolve) => { finish = resolve; }),
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  const message = page.getByRole("textbox", { name: /^message/ });
  await message.fill("hello");
  await page.getByRole("button", { name: "Run tool" }).click();
  await expect(page.getByRole("button", { name: "Running" })).toBeVisible();

  // The call ends while another server is shown.
  await selectServer(page, "beta");
  finish({ content: [{ type: "text", text: "from the background" }] });
  await selectServer(page, "alpha");
  await openTab(page, /Tools/);
  await expect(message).toHaveValue("hello");
  await expect(page.locator(".tool-result")).toContainText("from the background");

  // Every tool has its own input and result.
  await page.locator(".tool-list").getByRole("button", { name: /other/ }).click();
  await expect(message).toHaveValue("");
  await expect(page.locator(".tool-result")).toHaveCount(0);
  await page.locator(".tool-list").getByRole("button", { name: /echo/ }).click();
  await expect(message).toHaveValue("hello");

  // A new connection keeps the input, but does not show old results.
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await connect(page);
  await expect(message).toHaveValue("hello");
  await expect(page.locator(".tool-result")).toHaveCount(0);
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(message).toHaveValue("");
  await expect(page.getByRole("button", { name: "Reset" })).toHaveCount(0);
});
