import { expect, test } from "@playwright/test";
import { connect, httpProfile, mockBackend, openRecent, selectServer, snapshot, stdioProfile } from "./backend";

const summary = { total: 2, passed: 0, failed: 0, errors: 2 };

function failedRun(connectionError: string) {
  const call = {
    operation: "callTool",
    definition: { type: "callTool", name: "echo" },
    status: "error",
    durationMs: 0,
    response: null,
    assertions: [],
    error: "not run because the connection failed",
  };
  return {
    result: {
      name: "Smoke",
      status: "error",
      durationMs: 12,
      summary,
      calls: [{ ...call, index: 1, target: "echo" }, { ...call, index: 2, target: "ping" }],
      serverSnapshot: null,
      connectionError,
      shutdownError: null,
      console: [{ sequence: 1, elapsedMs: 3, source: "stderr", text: "FATAL: no database" }],
    },
    reportHtml: "",
    reportYaml: "",
  };
}

test("shows a connection error only for the server it belongs to", async ({ page }) => {
  const reason = {
    kind: "http",
    summary: "The server answered with HTTP 403 Forbidden",
    hint: "Check the credentials of the server.",
    details: "invalid api key",
  };
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha"), httpProfile("beta")] } },
    commands: { connect_server: () => { throw reason; } },
  });
  await openRecent(page, "a.json");
  await connect(page);

  const toast = page.getByRole("alert");
  await expect(toast).toContainText("Could not connect to alpha");
  await expect(toast).toContainText("HTTP 403 Forbidden. Check the credentials");
  await expect(page.locator(".problem-banner")).toContainText("invalid api key");
  await page.screenshot({ path: "test-results/connection-error.png" });

  await selectServer(page, "beta");
  await expect(page.locator(".problem-banner")).toHaveCount(0);
  await expect(page.locator(".tab-problem")).toHaveCount(0);

  // The message leads back to the server that failed.
  await toast.getByRole("button", { name: "Show details" }).click();
  await expect(page.getByRole("heading", { name: "alpha" })).toBeVisible();
  await expect(page.locator(".console-error")).toContainText("invalid api key");
  await expect(page.locator(".tab-problem")).toHaveCount(1);
  await page.getByRole("button", { name: "Clear" }).click();
  await expect(page.locator(".tab-problem")).toHaveCount(0);
});

test("tells failed discovery from a server without tools", async ({ page }) => {
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha")] } },
    commands: {
      connect_server: () => snapshot("alpha", { tools: [], discoveryErrors: { tools: "database offline" } }),
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  await expect(page.locator(".problem-banner")).toContainText("Could not list tools");
  await page.locator(".workspace-tabs").getByRole("button", { name: /Tools/ }).click();
  await expect(page.locator(".problem-banner")).toContainText("database offline");
  await expect(page.getByRole("heading", { name: "Tools could not be loaded" })).toBeVisible();
  await page.screenshot({ path: "test-results/discovery-error.png" });
});

test("explains why a test run could not connect", async ({ page }) => {
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha")] } },
    commands: { run_automated_test: () => failedRun("server exited") },
  });
  await openRecent(page, "a.json");
  await page.locator(".workspace-tabs").getByRole("button", { name: /Tests/ }).click();
  await page.getByLabel("Test set source").fill("name: Smoke");
  await page.getByRole("button", { name: "Run all" }).click();
  await expect(page.locator(".automation-results .problem-banner")).toContainText("server exited");
  await expect(page.locator(".run-calls summary")).toHaveCount(2);
  await page.getByText("Server output (1 lines)").click();
  await expect(page.locator(".run-output pre")).toHaveText("FATAL: no database");
  await expect(page.getByText(/^Valid test set/)).toHaveCount(0);
  await page.screenshot({ path: "test-results/run-connection-error.png" });
});

test("names servers that could not be loaded from a configuration", async ({ page }) => {
  const diagnostics = [
    { level: "error", server: "broken", field: "type", message: "missing type" },
    { level: "warning", server: "alpha", field: "dev", message: "not imported" },
  ];
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha")], diagnostics } },
    commands: { "plugin:dialog|open": () => "/tmp/a.json" },
  });
  await openRecent(page, "a.json");
  const toast = page.getByRole("alert");
  await expect(toast).toContainText("1 server in a.json could not be loaded");
  await expect(toast.getByRole("listitem")).toHaveText(["broken: missing type", "alpha: not imported"]);
  await toast.getByRole("button", { name: "Dismiss message" }).click();

  await page.getByRole("button", { name: "Paste MCP JSON" }).click();
  const dialog = page.getByRole("dialog", { name: "Import servers" });
  await dialog.getByRole("button", { name: "Open" }).click();
  await dialog.getByRole("button", { name: "Preview" }).click();
  await expect(dialog.locator(".import-message-error")).toHaveText("broken: missing type");
});

test("shows the output of a local server while it is running", async ({ page }) => {
  const lines = [{ sequence: 1, elapsedMs: 5, source: "stderr", text: "listening" }];
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [stdioProfile("local"), httpProfile("remote")] } },
    commands: { server_console: () => lines },
  });
  await openRecent(page, "a.json");
  await page.locator(".workspace-tabs").getByRole("button", { name: "Console" }).click();
  const output = page.getByRole("log");
  await expect(output).toContainText("listening");
  lines.push(
    { sequence: 2, elapsedMs: 900, source: "stderr", text: "FATAL: DATABASE_URL is not set" },
    { sequence: 3, elapsedMs: 910, source: "process", text: "Process ended: exit code 1" },
  );
  await expect(output).toContainText("exit code 1");
  await page.screenshot({ path: "test-results/console-output.png" });

  await selectServer(page, "remote");
  await page.locator(".workspace-tabs").getByRole("button", { name: "Console" }).click();
  await expect(page.getByText("Remote servers have no process output")).toBeVisible();
});

test("marks a result in which the tool reports an error", async ({ page }) => {
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [httpProfile("alpha")] } },
    commands: {
      connect_server: () => snapshot("alpha"),
      call_tool: () => ({ content: [{ type: "text", text: "disk full" }], isError: true }),
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  await page.getByRole("button", { name: "Run tool" }).click();
  await expect(page.locator(".tool-result-error")).toContainText("The tool reported an error");
  await expect(page.locator(".tool-result-error")).toContainText("disk full");
});

test("runs tests with the values that were entered for the connection", async ({ page }) => {
  const input = { kind: "prompt", defaultValue: null, options: [] };
  let context: unknown;
  await mockBackend(page, {
    configs: {
      "/tmp/a.json": {
        profiles: [httpProfile("alpha", "https://alpha.test/${input:region}?key=${input:pin}")],
        inputs: [
          { ...input, id: "region", description: "Region", secret: false },
          { ...input, id: "pin", description: "Pin", secret: true },
        ],
      },
    },
    commands: {
      set_secret: () => ({ id: "pin", label: "Pin", available: true }),
      connect_server: () => snapshot("alpha"),
      run_automated_test: ({ request }) => {
        context = (request as { context: unknown }).context;
        return failedRun("offline");
      },
    },
  });
  await openRecent(page, "a.json");
  await connect(page);
  const dialog = page.getByRole("dialog", { name: "Connect to alpha" });
  await dialog.getByLabel("Region").fill("eu");
  await dialog.getByLabel("Pin").fill("1234");
  await dialog.getByRole("button", { name: "Connect" }).click();
  await page.locator(".workspace-tabs").getByRole("button", { name: /Tests/ }).click();
  await page.getByLabel("Test set source").fill("name: Smoke");
  await page.getByRole("button", { name: "Run all" }).click();
  await expect(page.locator(".automation-results .problem-banner")).toContainText("offline");
  // The secret comes from the keychain.
  expect(context).toEqual({ inputs: { region: "eu" }, plainInputs: ["region"] });
});

test("tells that a transport is not supported before connecting", async ({ page }) => {
  const socket = { ...httpProfile("socket"), transport: { type: "websocket", url: "wss://a.test", headers: {} } };
  await mockBackend(page, { configs: { "/tmp/a.json": { profiles: [socket, httpProfile("remote")] } } });
  await openRecent(page, "a.json");
  await expect(page.locator(".problem-banner")).toContainText("WebSocket is not supported yet");
  await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeDisabled();
  await expect(page.locator(".server-row").filter({ hasText: "socket" })).toContainText("WebSocket");
  await selectServer(page, "remote");
  await page.getByRole("button", { name: "Edit MCP server" }).click();
  await expect(page.getByRole("option", { name: "WebSocket (not supported yet)" })).toHaveAttribute("disabled");
});

test("tells which transport was detected", async ({ page }) => {
  const auto = { ...httpProfile("alpha"), transport: { type: "auto", url: "https://a.test/sse", headers: {}, oauth: null } };
  await mockBackend(page, {
    configs: { "/tmp/a.json": { profiles: [auto] } },
    commands: { connect_server: () => snapshot("alpha", { transport: "sse" }) },
  });
  await openRecent(page, "a.json");
  await expect(page.locator(".connection-summary")).toContainText("Auto-detect");
  await expect(page.locator(".connection-summary")).not.toContainText("HTTP + SSE");
  await connect(page);
  await page.locator(".workspace-tabs").getByRole("button", { name: /Overview/ }).click();
  await expect(page.locator(".connection-summary")).toContainText("Auto-detect (HTTP + SSE)");
});
