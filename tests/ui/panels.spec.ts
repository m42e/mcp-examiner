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

test("sends optional arguments only when they are set", async ({ page }) => {
  const calls: unknown[] = [];
  const schema = {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string" },
      note: { type: "string" },
      limit: { type: "integer", default: 10 },
      order: { type: "string", enum: ["up", "down"] },
      strict: { type: "boolean" },
      filter: {
        type: "object",
        required: ["field"],
        properties: { field: { type: "string" }, value: { type: "string" } },
      },
    },
  };
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha")] } },
    commands: {
      connect_server: () => snapshot("alpha", { tools: [tool("search", schema)] }),
      call_tool: ({ request }) => {
        calls.push((request as { arguments: unknown }).arguments);
        return { content: [] };
      },
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  const run = async () => {
    const count = calls.length;
    await page.getByRole("button", { name: "Run tool" }).click();
    await expect.poll(() => calls.length).toBe(count + 1);
    return calls[count];
  };
  await page.getByRole("textbox", { name: /^query/ }).fill("cats");
  expect(await run()).toEqual({ query: "cats" });

  const limit = page.getByRole("spinbutton", { name: /^limit/ });
  await expect(limit).toHaveAttribute("placeholder", "Default: 10");
  await limit.fill("5");
  await page.getByRole("combobox", { name: /^order/ }).selectOption("down");
  await page.getByRole("checkbox", { name: /^strict/ }).check();
  await page.getByRole("textbox", { name: /^value/ }).fill("x");
  await page.screenshot({ path: "test-results/optional-arguments.png" });
  expect(await run()).toEqual({
    query: "cats", limit: 5, order: "down", strict: true, filter: { field: "", value: "x" },
  });

  // An emptied number used to be sent as null.
  await page.getByText("limit", { exact: true }).click();
  await expect(limit).toBeFocused();
  await limit.fill("");
  await page.getByRole("combobox", { name: /^order/ }).selectOption({ label: "Not sent" });
  await page.getByRole("button", { name: "Do not send strict" }).click();
  await page.getByRole("button", { name: "Do not send filter" }).click();
  expect(await run()).toEqual({ query: "cats" });

  // Invalid JSON stays editable, and the reason is shown.
  await page.locator(".schema-editor").getByRole("button", { name: "JSON" }).click();
  await page.getByLabel("Arguments JSON").fill("[1]");
  await page.locator(".schema-editor").getByRole("button", { name: "Formatted" }).click();
  await expect(page.getByRole("alert")).toContainText("Arguments must be a JSON object");
  await page.getByLabel("Arguments JSON").fill('{"query":"dogs"}');
  await page.locator(".schema-editor").getByRole("button", { name: "Formatted" }).click();
  await expect(page.getByRole("textbox", { name: /^query/ })).toHaveValue("dogs");
});

test("does not delete a secret before it is confirmed", async ({ page }) => {
  const deleted: unknown[] = [];
  await mockBackend(page, {
    commands: {
      list_secrets: () => [{ id: "token", label: "Token", available: true }],
      delete_secret: ({ id }) => { deleted.push(id); return null; },
    },
  });
  await page.getByRole("button", { name: "Manage secrets" }).click();
  const remove = page.getByRole("button", { name: "Delete Token" });
  await remove.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  expect(deleted).toEqual([]);
  await remove.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => deleted).toEqual(["token"]);
});
