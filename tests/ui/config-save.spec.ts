import { expect, test, type Page } from "@playwright/test";

type SaveRequest = {
  path: string;
  replaceExisting: boolean;
  servers: { name: string; previousName: string | null; scope: string | null; entry: Record<string, unknown> }[];
  inputs: { id: string }[];
};

type Scope = string | null;

async function mockBackend(page: Page) {
  const saves: SaveRequest[] = [];
  await page.exposeFunction("recordSave", (request: SaveRequest) => void saves.push(request));
  await page.addInitScript(() => {
    localStorage.setItem(
      "mcp-examiner.recent-configs",
      JSON.stringify([{ path: "/tmp/a.json" }, { path: "/tmp/b.json" }]),
    );
    const profile = (name: string, scope: Scope = null) => ({
      formatVersion: 1,
      name,
      transport: { type: "http", url: `https://${name}.test/\${input:region}`, headers: {}, oauth: null },
      protocol: { mode: "auto", legacyVersion: "2025-11-25" },
      source: { kind: "claude", path: null, scope },
      timeoutMs: null,
      trusted: false,
    });
    const files: Record<string, unknown[]> = {
      "/tmp/a.json": [profile("a-one"), profile("a-two", "/project")],
      "/tmp/b.json": [profile("b-one")],
    };
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      runCallback: () => undefined,
      invoke: async (command: string, args: Record<string, unknown>) => {
        if (command === "read_document") return args.path;
        if (command === "import_config_preview") {
          return {
            formatVersion: 1,
            sourceKind: "claude",
            diagnostics: [],
            inputs: [{ id: "region", kind: "prompt", description: "Region", secret: false, defaultValue: null, options: [] }],
            profiles: files[args.content as string] ?? [profile("pasted")],
          };
        }
        if (command === "save_server_config") {
          await (window as unknown as { recordSave: (request: unknown) => Promise<void> }).recordSave(args.request);
          return "saved";
        }
        if (command === "plugin:dialog|open") return "/tmp/b.json";
        if (command === "plugin:dialog|save") return "/tmp/new.json";
        if (command === "list_secrets" || command === "list_oauth_credentials") return [];
        throw new Error(`Unexpected command: ${command}`);
      },
    };
  });
  await page.goto("/");
  return saves;
}

async function openRecent(page: Page, name: string) {
  await page.getByRole("button", { name: "Load configuration" }).click();
  await page.getByRole("menuitem", { name: new RegExp(name) }).click();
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
  const saves = await mockBackend(page);
  const saveButton = page.getByRole("button", { name: "Save MCP configuration", exact: true });

  await openRecent(page, "a\\.json");
  await expect(page.locator(".server-row")).toHaveCount(2);
  await expect(saveButton).not.toHaveClass(/rail-save-button-dirty/);
  await saveButton.click();
  await expect(saveButton).toHaveClass(/rail-save-button-saved/);
  expect(saves).toEqual([]);

  await editServer(page, "a-two", "URL", "https://edited.test/mcp");
  await openRecent(page, "b\\.json");
  await expect(page.locator(".server-row")).toHaveCount(3);
  await expect(saveButton).toHaveClass(/rail-save-button-dirty/);
  await editServer(page, "b-one", "Name", "b-renamed");
  await saveButton.click();
  await expect(saveButton).not.toHaveClass(/rail-save-button-dirty/);

  expect(saves).toEqual([
    {
      path: "/tmp/a.json",
      replaceExisting: false,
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
  const saves = await mockBackend(page);
  await openRecent(page, "a\\.json");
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
  const saves = await mockBackend(page);
  await openRecent(page, "a\\.json");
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
