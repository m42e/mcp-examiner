import { expect, test, type Page } from "@playwright/test";
import { connect, httpProfile, mockBackend, openRecent, snapshot } from "./backend";

type SaveRequest = {
  path: string;
  replaceExisting: boolean;
  removed: { name: string; scope: string | null }[];
  servers: { name: string; previousName: string | null; scope: string | null; entry: Record<string, unknown> }[];
  inputs: { id: string }[];
};

async function mockConfigFiles(page: Page) {
  const saves: SaveRequest[] = [];
  const region = { id: "region", kind: "prompt", description: "Region", secret: false, defaultValue: null, options: [] };
  const url = (name: string) => `https://${name}.test/\${input:region}`;
  await mockBackend(page, {
    configs: {
      "/tmp/a.json": {
        profiles: [httpProfile("a-one", url("a-one")), httpProfile("a-two", url("a-two"), "/project")],
        inputs: [region],
      },
      "/tmp/b.json": { profiles: [httpProfile("b-one", url("b-one"))], inputs: [region] },
    },
    commands: {
      save_server_config: ({ request }) => {
        saves.push(request as SaveRequest);
        return "saved";
      },
      "plugin:dialog|open": () => "/tmp/b.json",
      "plugin:dialog|save": () => "/tmp/new.json",
    },
  });
  return saves;
}

async function editServer(page: Page, name: string, field: string, value: string) {
  await page.locator(".server-row").filter({ hasText: name }).click();
  await page.getByRole("button", { name: "Edit MCP server" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit MCP server" });
  await dialog.getByLabel(field, { exact: true }).fill(value);
  await dialog.getByRole("button", { name: "Save server" }).click();
  await expect(dialog).toHaveCount(0);
}

test("saves only changed servers, each to the file it came from", async ({ page }) => {
  const saves = await mockConfigFiles(page);
  const saveButton = page.getByRole("button", { name: "Save MCP configuration", exact: true });

  await openRecent(page, "a.json");
  await expect(page.locator(".server-row")).toHaveCount(2);
  await expect(saveButton).not.toHaveClass(/rail-save-button-dirty/);
  await saveButton.click();
  await expect(saveButton).toHaveClass(/rail-save-button-saved/);
  expect(saves).toEqual([]);

  await editServer(page, "a-two", "URL", "https://edited.test/mcp");
  await openRecent(page, "b.json");
  await expect(page.locator(".server-row")).toHaveCount(3);
  await expect(saveButton).toHaveClass(/rail-save-button-dirty/);
  await editServer(page, "b-one", "Name", "b-renamed");
  await saveButton.click();
  await expect(saveButton).not.toHaveClass(/rail-save-button-dirty/);

  expect(saves).toEqual([
    {
      path: "/tmp/a.json",
      replaceExisting: false,
      removed: [],
      inputs: [],
      servers: [{
        name: "a-two",
        previousName: "a-two",
        scope: "/project",
        entry: { type: "http", url: "https://edited.test/mcp" },
      }],
    },
    {
      path: "/tmp/b.json",
      replaceExisting: false,
      removed: [],
      inputs: [expect.objectContaining({ id: "region" })],
      servers: [{
        name: "b-renamed",
        previousName: "b-one",
        scope: null,
        entry: { type: "http", url: "https://b-one.test/${input:region}" },
      }],
    },
  ]);
});

test("saves all servers to the file chosen with save as", async ({ page }) => {
  const saves = await mockConfigFiles(page);
  await openRecent(page, "a.json");
  await page.getByRole("button", { name: "Save MCP configuration options" }).click();
  await page.getByRole("menuitem", { name: "Save as..." }).click();
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0]).toMatchObject({ path: "/tmp/new.json", replaceExisting: true, inputs: [{ id: "region" }] });
  expect(saves[0].servers.map(({ name, previousName, scope }) => ({ name, previousName, scope }))).toEqual([
    { name: "a-one", previousName: null, scope: null },
    { name: "a-two", previousName: null, scope: null },
  ]);
});

test("does not retarget saving when an import is cancelled, and previews edited JSON again", async ({ page }) => {
  const saves = await mockConfigFiles(page);
  await openRecent(page, "a.json");
  await page.getByRole("button", { name: "Paste MCP JSON" }).click();
  const dialog = page.getByRole("dialog", { name: "Import servers" });
  await dialog.getByRole("button", { name: "Open" }).click();
  await expect(dialog.getByText("/tmp/b.json", { exact: true }).first()).toBeVisible();
  await dialog.getByRole("button", { name: "Preview" }).click();
  await expect(dialog.getByRole("button", { name: "Import 1" })).toBeVisible();
  await dialog.getByRole("textbox").fill("{}");
  await expect(dialog.getByRole("button", { name: "Preview" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("button", { name: "Add MCP server" }).click();
  const editor = page.getByRole("dialog", { name: "Add MCP server" });
  await editor.getByLabel("Name", { exact: true }).fill("added");
  await editor.getByLabel("URL", { exact: true }).fill("https://added.test/mcp");
  await editor.getByRole("button", { name: "Save server" }).click();
  await page.getByRole("button", { name: "Save MCP configuration", exact: true }).click();
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].path).toBe("/tmp/a.json");
  expect(saves[0].servers.map((server) => server.name)).toEqual(["added"]);
});

test("deletes removed servers from their file with the next save", async ({ page }) => {
  const saves = await mockConfigFiles(page);
  const saveButton = page.getByRole("button", { name: "Save MCP configuration", exact: true });
  await openRecent(page, "a.json");
  await page.locator(".server-row").filter({ hasText: "a-two" }).click();
  const remove = page.getByRole("button", { name: "Remove MCP server" });
  const question = page.getByRole("alertdialog");
  await remove.click();
  await expect(question).toContainText("deleted from /tmp/a.json when you save");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator(".server-row")).toHaveCount(2);

  await remove.click();
  await question.getByRole("button", { name: "Remove" }).click();
  await expect(page.locator(".server-row")).toHaveCount(1);
  expect(saves).toEqual([]);

  // Also when nothing is left.
  await remove.click();
  await question.getByRole("button", { name: "Remove" }).click();
  await expect(page.locator(".server-row")).toHaveCount(0);
  await saveButton.click();
  await expect(saveButton).toBeDisabled();
  expect(saves).toEqual([{
    path: "/tmp/a.json",
    replaceExisting: false,
    servers: [],
    removed: [{ name: "a-two", scope: "/project" }, { name: "a-one", scope: null }],
    inputs: [],
  }]);
});

test("asks before opening a file discards unsaved changes", async ({ page }) => {
  await mockConfigFiles(page);
  const rowUrl = page.locator(".server-identity p");
  const question = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await openRecent(page, "a.json");
  await editServer(page, "a-two", "URL", "https://edited.test/mcp");
  await openRecent(page, "a.json");
  await expect(question).toContainText("a-two");
  await expect(question).not.toContainText("a-one");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(rowUrl).toHaveText("https://edited.test/mcp");

  await openRecent(page, "a.json");
  await question.getByRole("button", { name: "Discard" }).click();
  await page.locator(".server-row").filter({ hasText: "a-two" }).click();
  await expect(rowUrl).toHaveText("https://a-two.test/${input:region}");
  // Nothing is lost any more.
  await openRecent(page, "a.json");
  await expect(question).toHaveCount(0);
});

test("keeps unchanged servers connected when their file is opened again", async ({ page }) => {
  const disconnected: unknown[] = [];
  const configs = { "/tmp/a.json": { profiles: [httpProfile("same"), httpProfile("other")] } };
  await mockBackend(page, {
    configs,
    commands: {
      connect_server: ({ profile }) => snapshot((profile as { name: string }).name),
      disconnect_server: ({ request }) => { disconnected.push(request); return null; },
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  await expect(page.locator(".status-dot-connected")).toHaveCount(1);
  await page.locator(".server-row").filter({ hasText: "other" }).click();
  await connect(page);
  await expect(page.locator(".status-dot-connected")).toHaveCount(2);
  configs["/tmp/a.json"].profiles[1] = httpProfile("other", "https://changed.test/mcp");
  await openRecent(page, "a.json");
  await expect(page.locator(".status-dot-connected")).toHaveCount(1);
  expect(disconnected).toEqual([{ serverName: "other" }]);
});
