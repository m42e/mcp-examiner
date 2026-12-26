import { expect, test } from "@playwright/test";

test("renders the desktop workbench and import dialog", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.goto("/");

  await expect(page.getByText("MCP Examiner", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "No servers configured" })).toBeVisible();
  await expect(page.getByText("5 revisions")).toBeVisible();

  await page.getByRole("button", { name: "Import config" }).click();
  const importDialog = page.getByRole("dialog", { name: "Import servers" });
  await expect(importDialog).toBeVisible();
  await expect(importDialog.getByRole("button", { name: "Open" })).toBeDisabled();
  await expect(importDialog.getByRole("button", { name: "Save" })).toBeDisabled();

  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);

  await page.screenshot({ path: "test-results/workbench-desktop.png" });
});

test("keeps the default font size and persists the selected setting", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.removeItem("mcp-examiner.font-scale"));
  await page.reload();

  await expect(page.locator(".app-shell")).toHaveAttribute("data-font-scale", "1");
  await page.getByRole("button", { name: "Open settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("button", { name: "Default" })).toHaveAttribute("aria-pressed", "true");

  await settings.getByRole("button", { name: "Large 115%" }).click();
  await expect(page.locator(".app-shell")).toHaveAttribute("data-font-scale", "1.15");
  await expect(settings.getByRole("button", { name: "Large 115%" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".app-shell")).toHaveCSS("zoom", "1.15");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await expect(page.evaluate(() => localStorage.getItem("mcp-examiner.font-scale"))).resolves.toBe("1.15");

  await page.reload();
  await expect(page.locator(".app-shell")).toHaveAttribute("data-font-scale", "1.15");
});

test("keeps primary controls inside a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 820 });
  await page.goto("/");

  const importButton = page.getByRole("button", { name: "Import config" });
  await expect(importButton).toBeVisible();
  await importButton.click();
  await expect(page.getByRole("dialog", { name: "Import servers" })).toBeVisible();

  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);

  await page.screenshot({ path: "test-results/workbench-narrow.png" });
});

test("keeps the server editor scrollable and confirms abandoning changes", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("mcp-examiner.font-scale", "1.3"));
  await page.setViewportSize({ width: 1200, height: 620 });
  await page.goto("/");
  await page.getByRole("button", { name: "Add MCP server" }).click();

  const serverDialog = page.getByRole("dialog", { name: "Add MCP server" });
  await expect(serverDialog).toBeVisible();
  await expect(serverDialog.getByRole("button", { name: "Save server" })).toBeVisible();

  const dialogBox = await serverDialog.boundingBox();
  if (!dialogBox) throw new Error("Server dialog did not have a layout box");
  expect(dialogBox.y).toBeGreaterThanOrEqual(0);
  expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(620);

  const formMetrics = await serverDialog.locator(".server-form").evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(formMetrics.scrollHeight).toBeGreaterThan(formMetrics.clientHeight);

  await serverDialog.getByLabel("Name", { exact: true }).fill("unfinished-server");
  const question = page.getByRole("alertdialog", { name: "Discard unsaved server changes?" });
  await serverDialog.getByRole("button", { name: "Cancel" }).click();
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(serverDialog).toBeVisible();

  // Escape only answers the question, and leaves the editor open.
  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(serverDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await question.getByRole("button", { name: "Discard" }).click();
  await expect(serverDialog).toHaveCount(0);
});

test("offers OAuth login only after the MCP server requires authorization", async ({ page }) => {
  await page.addInitScript(() => {
    const runtime = window as typeof window & {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
        transformCallback: (callback: (payload: unknown) => void) => number;
        unregisterCallback: (id: number) => void;
        runCallback: (id: number, payload: unknown) => void;
      };
      __cancelOAuthLogin?: () => void;
    };
    let httpObservationReads = 0;
    runtime.__TAURI_INTERNALS__ = {
      invoke: async (command) => {
        if (command === "app_info") {
          return {
            name: "MCP Examiner",
            version: "0.1.0",
            formatVersion: 1,
            protocolVersions: ["2025-11-25"],
          };
        }
        if (command === "list_secrets") return [];
        if (command === "list_oauth_credentials") return [];
        if (command === "http_observations") {
          httpObservationReads += 1;
          if (httpObservationReads === 1) return [];
          return [
            {
              sequence: 1,
              elapsedMs: 12,
              method: "POST",
              url: "https://mcp.atlassian.com/v1/mcp/authv2",
              responseKind: "error",
              responseBody: null,
            },
            {
              sequence: 2,
              elapsedMs: 164,
              method: "GET",
              url: "https://mcp.atlassian.com/.well-known/oauth-protected-resource/v1/mcp/authv2",
              responseKind: "oauth 200 OK",
              responseBody: {
                resource: "https://mcp.atlassian.com/v1/mcp/authv2",
                authorization_servers: ["https://auth.atlassian.com/tenant"],
                scopes_supported: ["read:me", "offline_access"],
              },
            },
            {
              sequence: 3,
              elapsedMs: 246,
              method: "GET",
              url: "https://auth.atlassian.com/.well-known/oauth-authorization-server/tenant",
              responseKind: "oauth 200 OK",
              responseBody: {
                issuer: "https://auth.atlassian.com/tenant",
                authorization_endpoint: "https://auth.atlassian.com/authorize",
                token_endpoint: "https://auth.atlassian.com/oauth/token",
                registration_endpoint: "https://auth.atlassian.com/tenant/register",
                client_id_metadata_document_supported: true,
              },
            },
          ];
        }
        if (command === "import_config_preview") {
          return {
            formatVersion: 1,
            sourceKind: "generic",
            diagnostics: [],
            inputs: [],
            profiles: [
              {
                formatVersion: 1,
                name: "public-http-server",
                transport: {
                  type: "http",
                  url: "https://example.test/mcp",
                  headers: {},
                  oauth: {
                    clientName: null,
                    clientId: null,
                    clientMetadataUrl: "https://example.test/client-metadata.json",
                    callbackPort: null,
                    scopes: null,
                    authServerMetadataUrl: null,
                    enterpriseManaged: false,
                  },
                },
                protocol: { mode: "auto", legacyVersion: null },
                source: { kind: "generic", path: null, scope: null },
                timeoutMs: 5000,
                trusted: false,
              },
            ],
          };
        }
        if (command === "connect_server") {
          throw { kind: "authorizationRequired", summary: "The server requires an OAuth login", hint: null, details: null };
        }
        if (command === "oauth_login") {
          await new Promise<void>((_, reject) => {
            runtime.__cancelOAuthLogin = () => reject({ kind: "cancelled", summary: "The OAuth login was cancelled", hint: null, details: null });
          });
        }
        if (command === "oauth_cancel") {
          runtime.__cancelOAuthLogin?.();
          runtime.__cancelOAuthLogin = undefined;
          return null;
        }
        throw new Error(`Unexpected command: ${command}`);
      },
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      runCallback: () => undefined,
    };
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Paste MCP JSON" }).click();
  const importDialog = page.getByRole("dialog", { name: "Import servers" });
  await importDialog.getByRole("button", { name: "Preview" }).click();
  await importDialog.getByRole("button", { name: "Import 1" }).click();

  await expect(page.getByRole("heading", { name: "public-http-server" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Log in" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "OAuth discovery" })).toBeVisible();

  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: "Trust and connect" }).click();
  await expect(page.getByRole("button", { name: "Cancel login" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel login" }).click();
  await expect(page.getByRole("button", { name: "Retry with DCR" })).toBeVisible();
  await expect(page.locator(".authorization-summary")).toContainText("Protected resource metadata");
  await expect(page.locator(".authorization-summary")).toContainText("https://auth.atlassian.com/tenant");
  await expect(page.locator(".authorization-summary")).toContainText("read:me offline_access");

  await page.getByRole("button", { name: "Retry with DCR" }).click();
  await expect(page.getByRole("button", { name: "Cancel login" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel login" }).click();
  await expect(page.getByRole("button", { name: "Retry with DCR" })).toBeVisible();
});

test("loads a recent config from the empty workspace and titlebar menu", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "mcp-examiner.recent-configs",
      JSON.stringify([{ path: "/tmp/previous.mcp.json" }]),
    );
    const runtime = window as typeof window & {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
        transformCallback: (callback: (payload: unknown) => void) => number;
        unregisterCallback: (id: number) => void;
        runCallback: (id: number, payload: unknown) => void;
      };
    };
    runtime.__TAURI_INTERNALS__ = {
      invoke: async (command) => {
        if (command === "app_info") {
          return {
            name: "MCP Examiner",
            version: "0.1.0",
            formatVersion: 1,
            protocolVersions: ["2025-11-25"],
          };
        }
        if (command === "list_secrets") return [];
        if (command === "list_oauth_credentials") return [];
        if (command === "read_document") return '{"mcpServers":{"recent-server":{"command":"node"}}}';
        if (command === "import_config_preview") {
          return {
            formatVersion: 1,
            sourceKind: "generic",
            diagnostics: [],
            inputs: [],
            profiles: [
              {
                formatVersion: 1,
                name: "recent-server",
                transport: {
                  type: "stdio",
                  command: "node",
                  args: [],
                  cwd: null,
                  env: {},
                  envFile: null,
                },
                protocol: { mode: "auto", legacyVersion: null },
                source: { kind: "generic", path: "/tmp/previous.mcp.json", scope: null },
                timeoutMs: 5000,
                trusted: false,
              },
            ],
          };
        }
        throw new Error(`Unexpected command: ${command}`);
      },
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      runCallback: () => undefined,
    };
  });

  await page.goto("/");
  await expect(page.getByRole("button", { name: /previous\.mcp\.json/ })).toBeVisible();
  await page.getByRole("button", { name: /previous\.mcp\.json/ }).click();
  await expect(page.getByRole("heading", { name: "recent-server" })).toBeVisible();

  await page.getByRole("button", { name: "Load configuration" }).click();
  const configMenu = page.getByRole("menu", { name: "Configurations" });
  await expect(configMenu).toBeVisible();
  await expect(configMenu.getByRole("menuitem", { name: /previous\.mcp\.json/ })).toBeVisible();
});

test("opens the managed secrets dialog from the server rail", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 820 });
  await page.goto("/");

  await page.getByRole("button", { name: "Manage secrets" }).click();
  const secretsDialog = page.getByRole("dialog", { name: "Managed secrets" });
  await expect(secretsDialog).toBeVisible();
  await expect(secretsDialog.getByText("No managed secrets")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "test-results/secrets-narrow.png" });
});

test("imports, connects, and exercises manual server primitives", async ({ page }) => {
  await page.addInitScript(() => {
    const runtime = window as typeof window & {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
        transformCallback: (callback: (payload: unknown) => void) => number;
        unregisterCallback: (id: number) => void;
        runCallback: (id: number, payload: unknown) => void;
      };
    };
    let configWriteCount = 0;
    let failNextConnection = false;
    let nextCallbackId = 1;
    let oauthTokenStored = true;
    let dynamicClientRegistered = true;
    const storedSecrets = new Map<string, { label: string; value: string }>();
    const callbacks = new Map<number, (payload: unknown) => void>();
    (window as typeof window & { failNextConnection: () => void }).failNextConnection = () => {
      failNextConnection = true;
    };
    runtime.__TAURI_INTERNALS__ = {
      transformCallback: (callback) => {
        const id = nextCallbackId++;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback: (id) => callbacks.delete(id),
      runCallback: (id, payload) => callbacks.get(id)?.(payload),
      invoke: async (command, args) => {
        if (command === "plugin:dialog|open") {
          const filters = (args?.options as { filters?: { name: string }[] } | undefined)?.filters;
          return filters?.[0]?.name === "MCP test set"
            ? "/tmp/loaded.mcp-test.yaml"
            : "/tmp/loaded.mcp.json";
        }
        if (command === "plugin:dialog|save") {
          const filters = (args?.options as { filters?: { name: string }[] } | undefined)?.filters;
          return filters?.[0]?.name === "MCP test set"
            ? "/tmp/saved.mcp-test.yaml"
            : "/tmp/saved.mcp.json";
        }
        if (command === "read_document") {
          const path = args?.path as string;
          return path.endsWith(".json")
            ? '{"mcpServers":{"fixture":{"command":"node","args":["fixture.mjs"]}}}'
            : "name: Loaded test\ncalls:\n  - type: readResource\n    uri: fixture://readme\n";
        }
        if (command === "write_document") {
          return (args?.request as { path: string }).path;
        }
        if (command === "save_server_config") {
          const request = args?.request as {
            path: string;
            replaceExisting: boolean;
            servers: { name: string; entry: { url: string; headers: Record<string, string>; oauth: { clientName: string } } }[];
          };
          configWriteCount += 1;
          if (configWriteCount === 1 && request.path !== "/tmp/loaded.mcp.json") {
            throw new Error("Save should update the opened configuration");
          }
          if (configWriteCount === 2 && (request.path !== "/tmp/saved.mcp.json" || !request.replaceExisting)) {
            throw new Error("Save As should write to the selected configuration path");
          }
          const server = request.servers.find((candidate) => candidate.name === "direct-server");
          if (server?.entry.url !== "https://edited.test/mcp" || server.entry.headers.Authorization !== "${secret:direct-server-authorization}") {
            throw new Error("Config save did not contain the edited server");
          }
          if (server.entry.oauth.clientName !== "My Custom Client") {
            throw new Error("Config save did not preserve the OAuth client name");
          }
          return "{}";
        }
        if (command === "app_info") {
          return {
            name: "MCP Examiner",
            version: "0.1.0",
            formatVersion: 1,
            protocolVersions: [
              "2024-11-05",
              "2025-03-26",
              "2025-06-18",
              "2025-11-25",
              "2026-07-28",
            ],
          };
        }
        if (command === "list_secrets") {
          return [...storedSecrets].map(([id, secret]) => ({
            id,
            label: secret.label,
            updatedAtUnixMs: 1,
            available: true,
          }));
        }
        if (command === "list_oauth_credentials") {
          if (!oauthTokenStored && !dynamicClientRegistered) return [];
          return [{
            id: "oauth-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            serverName: "fixture-oauth",
            endpoint: "https://auth.example.test/mcp",
            tokenStored: oauthTokenStored,
            dynamicClientRegistered,
          }];
        }
        if (command === "set_secret") {
          const request = args?.request as { id: string; label: string; value: string };
          storedSecrets.set(request.id, { label: request.label, value: request.value });
          return {
            id: request.id,
            label: request.label,
            updatedAtUnixMs: 1,
            available: true,
          };
        }
        if (command === "get_secret") {
          const secret = storedSecrets.get(args?.id as string);
          if (secret === undefined) throw new Error("Secret is unavailable");
          return secret.value;
        }
        if (command === "delete_secret") {
          storedSecrets.delete(args?.id as string);
          return null;
        }
        if (command === "delete_oauth_token") {
          oauthTokenStored = false;
          return null;
        }
        if (command === "delete_dynamic_client") {
          oauthTokenStored = false;
          dynamicClientRegistered = false;
          return null;
        }
        if (command === "import_config_preview") {
          return {
            formatVersion: 1,
            sourceKind: "claude",
            diagnostics: [],
            inputs: [
              {
                id: "api-token",
                kind: "prompt",
                description: "API token",
                secret: true,
                defaultValue: null,
                options: [],
              },
            ],
            profiles: [
              {
                formatVersion: 1,
                name: "fixture",
                transport: {
                  type: "stdio",
                  command: "node",
                  args: ["fixture.mjs"],
                  cwd: null,
                  env: { API_TOKEN: "${input:api-token}" },
                  envFile: null,
                },
                protocol: { mode: "exact", version: "2025-11-25" },
                source: { kind: "claude", path: null, scope: null },
                timeoutMs: 5000,
                trusted: false,
              },
            ],
          };
        }
        if (command === "connect_server") {
          if (failNextConnection) {
            failNextConnection = false;
            throw {
              kind: "http",
              summary: "The server answered with HTTP 404 Not Found",
              hint: "Check the path of the URL.",
              details: "server/discover: HTTP 404\ninitialize: HTTP 404",
            };
          }
          const context = args?.context as { inputs?: Record<string, string> } | undefined;
          if (context?.inputs?.["api-token"] !== "test-secret") {
            throw new Error("Connection input was not supplied through the resolution context");
          }
          return {
            serverName: "fixture",
            transport: "http",
            protocolVersion: "2025-11-25",
            authorization: {
              discoverySource: "protectedResourceMetadata",
              authorizationServer: "https://auth.example.test",
              registrationMethod: "clientIdMetadataDocument",
              clientIdMetadataDocumentSupported: true,
              dynamicClientRegistrationSupported: true,
              scopesSupported: ["mcp:read"],
            },
            serverInfo: { name: "fixture", version: "1.0.0" },
            capabilities: { tools: {}, resources: {}, prompts: {} },
            instructions: null,
            discoveryErrors: {},
            tools: [
              {
                name: "echo",
                title: "Echo",
                description: "Return the **supplied** message.\n\n    - Supports `echo` output.\n    - Keeps the response concise.",
                inputSchema: {
                  type: "object",
                  required: ["count"],
                  properties: {
                    message: {
                      type: "string",
                      description: "    The **message** to return in the tool response.",
                    },
                    mode: {
                      type: "string",
                      enum: ["fast", "thorough"],
                      description: "Choose how much processing the tool should perform.",
                    },
                    count: {
                      type: "integer",
                      exclusiveMinimum: 0,
                      description: "Maximum number of results to return in one pass.",
                    },
                    enabled: {
                      type: "boolean",
                      default: true,
                      description: "Include optional output in the response.",
                    },
                  },
                },
                outputSchema: null,
                annotations: null,
                metadata: null,
              },
              {
                name: "zeta",
                title: "Zeta",
                description: "Return the zeta value.",
                inputSchema: { type: "object", properties: {} },
                outputSchema: null,
                annotations: null,
                metadata: null,
              },
              {
                name: "alpha",
                title: "Alpha",
                description: "Return the alpha value.",
                inputSchema: { type: "object", properties: {} },
                outputSchema: null,
                annotations: null,
                metadata: null,
              },
            ],
            resources: [
              {
                uri: "fixture://readme",
                name: "Fixture Readme",
                mimeType: "text/plain",
              },
              {
                uri: "ui://fixture/app",
                name: "Fixture App",
                title: "Fixture App",
                mimeType: "text/html;profile=mcp-app",
                _meta: {
                  ui: {
                    csp: { resourceDomains: ["https://cdn.example.test"] },
                    permissions: { clipboardWrite: {} },
                  },
                },
              },
            ],
            resourceTemplates: [],
            prompts: [
              {
                name: "greeting",
                description: "Create a greeting",
                arguments: [{ name: "name", required: true }],
              },
            ],
          };
        }
        if (command === "call_tool") {
          return { content: [{ type: "text", text: "hello" }], isError: false };
        }
        if (command === "read_resource") {
          const request = args?.request as { uri?: string } | undefined;
          if (request?.uri === "ui://fixture/app") {
            return {
              contents: [
                {
                  uri: "ui://fixture/app",
                  mimeType: "text/html;profile=mcp-app",
                  text: "<!doctype html><html><body><h1>Fixture app</h1><script>window.addEventListener(\"message\", event => { if (event.data?.id === 1 && event.data.result?.hostCapabilities && event.data.result?.hostInfo) document.body.dataset.initialized = \"true\"; }); window.parent.postMessage({ jsonrpc: \"2.0\", id: 1, method: \"ui/initialize\", params: { appCapabilities: {} } }, \"*\");</script></body></html>",
                },
              ],
            };
          }
          return {
            contents: [
              { uri: "fixture://readme", mimeType: "text/plain", text: "Read me" },
            ],
          };
        }
        if (command === "get_prompt") {
          return {
            messages: [
              { role: "user", content: { type: "text", text: "Hello, Ada!" } },
            ],
          };
        }
        if (command === "validate_test_set") {
          const content = args?.content as string;
          try {
            return (JSON.parse(content) as { calls?: unknown[] }).calls?.length ?? 0;
          } catch {
            return [...content.matchAll(/^\s*-\s+type:/gm)].length;
          }
        }
        if (command === "run_automated_test") {
          const progress = args?.onProgress as { onmessage: (message: unknown) => void };
          const call = {
            index: 1,
            operation: "callTool",
            target: "echo",
            status: "passed",
            durationMs: 4,
            response: { content: [{ type: "text", text: "hello" }] },
            assertions: [
              { kind: "contains", passed: true, message: 'response contains "hello"' },
            ],
            error: null,
          };
          progress.onmessage({
            event: "started",
            name: "Server smoke test",
            total: 1,
            calls: [{ index: 1, operation: "callTool", target: "echo" }],
          });
          progress.onmessage({ event: "connected", protocolVersion: "2025-11-25" });
          progress.onmessage({ event: "callStarted", index: 1, operation: "callTool", target: "echo" });
          await new Promise((resolve) => setTimeout(resolve, 250));
          progress.onmessage({
            event: "callFinished",
            call,
            summary: { total: 1, passed: 1, failed: 0, errors: 0 },
          });
          return {
            result: {
              formatVersion: 1,
              name: "Server smoke test",
              description: null,
              serverName: "fixture",
              protocolVersion: "2025-11-25",
              status: "passed",
              startedAtUnixMs: 1,
              durationMs: 12,
              summary: { total: 1, passed: 1, failed: 0, errors: 0 },
              calls: [call],
              connectionError: null,
              console: [],
              shutdownError: null,
            },
            reportHtml: "<!doctype html><title>Server smoke test</title>",
            reportYaml: "name: Server smoke test\nstatus: passed\n",
          };
        }
        if (command === "save_report_bundle") {
          return {
            htmlPath: "/tmp/server-smoke-test.html",
            yamlPath: "/tmp/server-smoke-test.yaml",
          };
        }
        if (command === "server_console") return [];
        if (command === "session_events") {
          return [
            {
              sequence: 1,
              elapsedMs: 0,
              direction: "internal",
              method: "session/connect",
              payload: { protocolVersion: "2025-11-25" },
            },
            {
              sequence: 2,
              elapsedMs: 4,
              direction: "clientToServer",
              method: "tools/call",
              payload: { name: "echo" },
            },
          ];
        }
        if (command === "http_observations") {
          return [
            {
              sequence: 1,
              elapsedMs: 2,
              method: "POST",
              url: "https://example.test/mcp",
              requestHeaders: { authorization: "[REDACTED]" },
              requestBody: { method: "tools/call" },
              responseHeaders: { "content-type": "application/json", "mcp-session-id": "fixture-session" },
              responseKind: "json",
              responseBody: { jsonrpc: "2.0", result: { content: [{ text: "hello" }] } },
              sessionId: "fixture-session",
              error: null,
            },
          ];
        }
        if (command === "disconnect_server") return null;
        throw new Error(`Unexpected command: ${command} ${JSON.stringify(args)}`);
      },
    };
  });

  await page.setViewportSize({ width: 1440, height: 920 });
  await page.goto("/");

  await page.getByRole("button", { name: "Open MCP configuration" }).click();
  await expect(page.getByRole("heading", { name: "fixture" })).toBeVisible();

  await page.getByRole("button", { name: "Add MCP server" }).click();
  const addDialog = page.getByRole("dialog", { name: "Add MCP server" });
  await addDialog.getByLabel("Name", { exact: true }).fill("direct-server");
  await addDialog.getByLabel("URL", { exact: true }).fill("https://direct.test/mcp");
  const clientName = addDialog.getByLabel("Client name", { exact: true });
  await expect(clientName).toHaveAttribute("placeholder", "MCP Examiner");
  const clientNamesList = await clientName.getAttribute("list");
  expect(await addDialog.locator(`#${clientNamesList} option`).evaluateAll((options) => options.map((option) => option.getAttribute("value")))).toEqual(["MCP Examiner", "Claude Code", "Codex"]);
  await clientName.fill("Codex");
  await addDialog.getByRole("button", { name: "Add headers" }).click();
  await addDialog.getByLabel("Headers key 1").fill("Authorization");
  await addDialog.getByLabel("Headers value 1").fill("direct-secret");
  await addDialog.getByLabel("Mark Headers 1 as secret").check();
  await addDialog.getByRole("button", { name: "Save server" }).click();
  await expect(page.getByRole("heading", { name: "direct-server" })).toBeVisible();

  await page.getByRole("button", { name: "Edit MCP server" }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit MCP server" });
  await expect(editDialog.getByLabel("Client name", { exact: true })).toHaveValue("Codex");
  await editDialog.getByLabel("Client name", { exact: true }).fill("  My Custom Client  ");
  await editDialog.getByLabel("URL", { exact: true }).fill("https://edited.test/mcp");
  await editDialog.getByRole("button", { name: "Save server" }).click();
  await expect(page.getByRole("paragraph").filter({ hasText: "https://edited.test/mcp" })).toBeVisible();
  const saveConfigButton = page.getByRole("button", { name: "Save MCP configuration", exact: true });
  await expect(saveConfigButton).toHaveClass(/rail-save-button-dirty/);
  await saveConfigButton.click();
  await expect(saveConfigButton).toHaveClass(/rail-save-button-saved/);
  await expect(saveConfigButton).not.toHaveClass(/rail-save-button-dirty/);
  await expect(saveConfigButton).not.toHaveClass(/rail-save-button-saved/, { timeout: 2500 });
  await page.getByRole("button", { name: "Save MCP configuration options" }).click();
  await page.getByRole("menu", { name: "Save configuration" }).getByRole("menuitem", { name: "Save as..." }).click();
  await expect(saveConfigButton).toHaveClass(/rail-save-button-saved/);

  await page.getByRole("button", { name: "Paste MCP JSON" }).click();
  const importDialog = page.getByRole("dialog", { name: "Import servers" });
  await importDialog.getByRole("button", { name: "Open" }).click();
  await expect(importDialog.getByText("/tmp/loaded.mcp.json")).toBeVisible();
  await importDialog.getByRole("button", { name: "Save" }).click();
  await expect(importDialog.getByText("/tmp/saved.mcp.json")).toBeVisible();
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByText("1 servers found")).toBeVisible();
  await page.getByRole("button", { name: "Import 1" }).click();

  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: "Trust and connect" }).click();
  await expect(page.getByRole("dialog", { name: "Start local server" })).toHaveCount(0);
  const resolutionDialog = page.getByRole("dialog", { name: "Connect to fixture" });
  await expect(resolutionDialog).toBeVisible();
  const tokenInput = page.getByLabel("API token");
  await expect(tokenInput).toHaveAttribute("type", "password");
  await tokenInput.fill("test-secret");
  await resolutionDialog.locator('button[type="submit"]').click();
  await expect(page.getByText("Connected / 2025-11-25")).toBeVisible();
  await page.getByRole("button", { name: "Manage secrets" }).click();
  const secretsDialog = page.getByRole("dialog", { name: "Managed secrets" });
  await expect(secretsDialog.locator(".secret-row").filter({ hasText: "api-token" })).toBeVisible();
  await expect(secretsDialog.getByText("********", { exact: true }).first()).toBeVisible();
  const oauthRow = secretsDialog.locator(".oauth-secret-row").filter({ hasText: "fixture-oauth" });
  await expect(oauthRow).toContainText("OAuth token stored");
  await expect(oauthRow).toContainText("Dynamic client registered");
  await expect(oauthRow).not.toContainText("oauth-token-value");
  await oauthRow.getByRole("button", { name: "Delete OAuth token for fixture-oauth" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(oauthRow).not.toContainText("OAuth token stored");
  await expect(oauthRow).toContainText("Dynamic client registered");
  await oauthRow.getByRole("button", { name: "Delete dynamic client for fixture-oauth" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(oauthRow).toHaveCount(0);
  await secretsDialog.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Manage secrets" }).click();
  const managedSecrets = page.getByRole("dialog", { name: "Managed secrets" });
  await managedSecrets.getByRole("button", { name: "Add secret" }).click();
  await managedSecrets.getByLabel("Secret ID").fill("release-token");
  await managedSecrets.getByLabel("Label").fill("Release token");
  await managedSecrets.getByLabel("Value").fill("release-secret");
  await managedSecrets.getByRole("button", { name: "Save secret" }).click();
  const releaseRow = managedSecrets.locator(".secret-row").filter({ hasText: "release-token" });
  await expect(releaseRow).toContainText("Release token");
  await releaseRow.getByRole("button", { name: "Reveal Release token" }).click();
  await expect(releaseRow.getByText("release-secret", { exact: true })).toBeVisible();
  await releaseRow.getByRole("button", { name: "Edit Release token" }).click();
  await managedSecrets.getByLabel("Replacement value").fill("replacement-secret");
  await managedSecrets.getByRole("button", { name: "Save secret" }).click();
  await expect(releaseRow.getByText("********", { exact: true })).toBeVisible();
  await releaseRow.getByRole("button", { name: "Delete Release token" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(releaseRow).toHaveCount(0);
  await managedSecrets.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("heading", { name: "Echo" })).toBeVisible();
  await expect(page.getByLabel("3 tools")).toBeVisible();
  await expect(page.getByLabel("2 resources")).toBeVisible();
  await expect(page.getByLabel("1 prompts")).toBeVisible();
  await expect(page.getByLabel("2 messages")).toBeVisible();
  await expect(page.getByLabel("0 tests")).toBeVisible();
  await page.getByRole("button", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: "Server identity" })).toBeVisible();
  await expect(page.locator(".server-summary")).toContainText("fixture");
  await expect(page.locator(".server-summary")).toContainText("1.0.0");
  await expect(page.locator(".server-summary")).toContainText("2025-11-25");
  await expect(page.getByRole("heading", { name: "OAuth discovery" })).toBeVisible();
  await expect(page.locator(".authorization-summary")).toContainText("Client ID Metadata Document");
  await expect(page.locator(".authorization-summary")).toContainText("auth.example.test");

  await page.getByRole("button", { name: "Tests" }).click();
  await page.getByRole("button", { name: "Generate" }).click();
  const generateDialog = page.getByRole("dialog", { name: "Select tests to generate" });
  await expect(generateDialog).toBeVisible();
  await expect(generateDialog.getByRole("checkbox")).toHaveCount(6);
  for (const checkbox of await generateDialog.getByRole("checkbox").all()) {
    await expect(checkbox).toBeChecked();
  }
  await generateDialog.getByRole("button", { name: "Select none" }).click();
  for (const checkbox of await generateDialog.getByRole("checkbox").all()) {
    await expect(checkbox).not.toBeChecked();
  }
  await expect(generateDialog.getByRole("button", { name: "Generate selected" })).toBeDisabled();
  await generateDialog.getByRole("button", { name: "Select all" }).click();
  await generateDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByLabel("Test set source")).toHaveValue("");
  await expect(page.getByLabel("Test set source")).toHaveAttribute("placeholder", /Server smoke test/);

  await page.getByRole("button", { name: "Generate" }).click();
  await generateDialog.getByRole("checkbox", { name: /Fixture Readme/ }).uncheck();
  await generateDialog.getByRole("button", { name: "Generate selected" }).click();
  const generatedSource = page.getByLabel("Test set source");
  await expect(generatedSource).toHaveValue(/"name": "echo"/);
  await expect(generatedSource).not.toHaveValue(/"uri": "fixture:\/\/readme"/);
  await expect(generatedSource).toHaveValue(/"name": "greeting"/);
  await expect(generatedSource).toHaveValue(/"mode": "fast"/);
  await expect(generatedSource).toHaveValue(/"count": 1/);
  await expect(generatedSource).toHaveValue(/"enabled": true/);
  await expect(page.getByLabel("5 tests")).toBeVisible();
  await page.getByRole("button", { name: "Tools" }).click();

  const toolButtons = page.locator(".tool-list button");
  await expect(toolButtons).toHaveCount(3);
  await expect(toolButtons.nth(0)).toContainText("Echo");
  await expect(toolButtons.nth(1)).toContainText("Zeta");
  await expect(toolButtons.nth(2)).toContainText("Alpha");
  await page.getByLabel("Filter tools").fill("alpha");
  await expect(toolButtons).toHaveCount(1);
  await expect(toolButtons.first()).toContainText("Alpha");
  await page.getByLabel("Filter tools").fill("");
  await page.getByLabel("Sort tools").selectOption("name-asc");
  await expect(toolButtons.nth(0)).toContainText("Alpha");
  await expect(toolButtons.nth(1)).toContainText("Echo");
  await expect(toolButtons.nth(2)).toContainText("Zeta");
  await page.getByLabel("Sort tools").selectOption("name-desc");
  await expect(toolButtons.nth(0)).toContainText("Zeta");
  await expect(toolButtons.nth(1)).toContainText("Echo");
  await expect(toolButtons.nth(2)).toContainText("Alpha");
  await page.getByLabel("Sort tools").selectOption("default");

  const markdownToggle = page.getByRole("button", { name: /formatted descriptions/ });
  await expect(markdownToggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".tool-description strong")).toHaveText("supplied");
  await expect(page.locator(".tool-description pre")).toHaveCount(0);
  await expect(page.locator(".tool-description ul")).toBeVisible();
  await expect(page.locator(".schema-field-description strong")).toHaveText("message");
  await expect(page.getByRole("spinbutton", { name: /^count\b/ })).toHaveValue("1");
  await markdownToggle.click();
  await expect(page.getByRole("button", { name: "Enable formatted descriptions" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".tool-description strong")).toHaveCount(0);
  await expect(page.locator(".tool-description")).toContainText("Return the **supplied** message.");
  await markdownToggle.click();

  const argumentLayout = await page.locator(".schema-fields").first().evaluate((form) => ({
    fits: form.scrollWidth <= form.clientWidth,
    fields: [...form.querySelectorAll(":scope > .schema-field")].map((field) => {
      const label = field.querySelector(":scope > span")?.getBoundingClientRect();
      const description = field.querySelector(":scope > .schema-field-description")?.getBoundingClientRect();
      const control = field.querySelector(":scope > input, :scope > select")?.getBoundingClientRect();
      const bounds = field.getBoundingClientRect();
      return {
        stacked: Boolean(label && control && control.top >= (description?.bottom ?? label.bottom)),
        contained: Boolean(control && control.left >= bounds.left && control.right <= bounds.right + 1),
      };
    }),
  }));
  expect(argumentLayout.fits).toBe(true);
  expect(argumentLayout.fields.every((field) => field.stacked && field.contained)).toBe(true);
  const detailSizing = await page.locator(".tool-detail").evaluate((detail) => {
    const description = detail.querySelector(".tool-description");
    const editorGrid = detail.querySelector(".tool-editor-grid");
    const schemaPre = detail.querySelector(".tool-schema pre");
    if (!description || !editorGrid || !schemaPre) throw new Error("Tool detail sizing elements are missing");
    const detailStyle = getComputedStyle(detail);
    const descriptionRect = description.getBoundingClientRect();
    const editorGridRect = editorGrid.getBoundingClientRect();
    const schemaPreRect = schemaPre.getBoundingClientRect();
    const detailContentWidth = detail.clientWidth - parseFloat(detailStyle.paddingLeft) - parseFloat(detailStyle.paddingRight);
    return {
      descriptionMaxWidth: getComputedStyle(description).maxWidth,
      descriptionUsesFullWidth: Math.abs(descriptionRect.width - detailContentWidth) <= 1,
      schemaReachesEditorBottom: Math.abs(schemaPreRect.bottom - editorGridRect.bottom) <= 1,
    };
  });
  expect(detailSizing.descriptionMaxWidth).toBe("none");
  expect(detailSizing.descriptionUsesFullWidth).toBe(true);
  expect(detailSizing.schemaReachesEditorBottom).toBe(true);
  const schemaPanel = page.locator(".tool-schema");
  await schemaPanel.getByRole("button", { name: "Enable input schema wrapping" }).click();
  await expect(schemaPanel.getByRole("button", { name: "Disable input schema wrapping" })).toHaveAttribute("aria-pressed", "true");
  await expect(schemaPanel.locator("pre")).toHaveCSS("white-space", "pre-wrap");
  await schemaPanel.getByRole("button", { name: "Expand input schema" }).click();
  await expect(page.locator(".tool-editor-grid")).toHaveClass(/schema-expanded/);
  await expect(page.locator(".schema-editor")).toBeHidden();
  await expect(schemaPanel.getByRole("button", { name: "Restore input schema" })).toBeVisible();
  await schemaPanel.getByRole("button", { name: "Restore input schema" }).click();
  await expect(page.locator(".schema-editor")).toBeVisible();
  await schemaPanel.getByRole("button", { name: "Disable input schema wrapping" }).click();
  await expect(schemaPanel.locator("pre")).toHaveCSS("white-space", "pre");
  await page.screenshot({ path: "test-results/workbench-tools.png" });

  await page.setViewportSize({ width: 720, height: 820 });
  expect(await page.locator(".tool-detail").evaluate((detail) => detail.scrollWidth <= detail.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const toolScrollLayout = await page.locator(".tool-detail").evaluate((detail) => {
    const workbench = detail.closest(".tools-workbench");
    const workspaceContent = detail.closest(".workspace-content");
    if (!workbench || !workspaceContent) throw new Error("Tool workbench is missing its workspace container");
    const detailStyle = getComputedStyle(detail);
    return {
      detailOverflowY: detailStyle.overflowY,
      detailScrollable: detail.scrollHeight > detail.clientHeight,
      workbenchFitsWorkspace: workbench.getBoundingClientRect().bottom <= workspaceContent.getBoundingClientRect().bottom,
      workspaceHasNoVerticalOverflow: workspaceContent.scrollHeight <= workspaceContent.clientHeight,
    };
  });
  expect(toolScrollLayout.detailOverflowY).toBe("auto");
  expect(toolScrollLayout.detailScrollable).toBe(true);
  expect(toolScrollLayout.workbenchFitsWorkspace).toBe(true);
  expect(toolScrollLayout.workspaceHasNoVerticalOverflow).toBe(true);
  await page.screenshot({ path: "test-results/workbench-tools-narrow.png" });
  await page.setViewportSize({ width: 1440, height: 920 });

  await page.getByRole("textbox", { name: /^message\b/ }).fill("hello");
  await page.getByRole("combobox", { name: /^mode\b/ }).selectOption({ label: "thorough" });
  await page.getByRole("spinbutton", { name: /^count\b/ }).fill("3");
  await expect(page.getByRole("checkbox", { name: /^enabled\b/ })).toBeChecked();
  await page.getByRole("button", { name: "Run tool" }).click();
  await expect(page.getByText("hello", { exact: true })).toBeVisible();
  const contentField = page.locator(".result-field").filter({ hasText: "content" });
  await contentField.getByRole("button", { name: "JSON" }).click();
  await expect(contentField.getByText(/"text": "hello"/)).toBeVisible();

  await page.getByRole("button", { name: "Resources" }).click();
  await page.getByRole("button", { name: "Read resource" }).click();
  await expect(page.getByText("Read me", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Fixture App/ }).click();
  await page.getByRole("button", { name: "Read resource" }).click();
  const mcpAppFrame = page.locator('iframe[title="MCP App preview"]');
  await expect(mcpAppFrame).toHaveAttribute("sandbox", "allow-forms allow-scripts");
  await expect(mcpAppFrame).toHaveAttribute("allow", "clipboard-write");
  const mcpAppContent = mcpAppFrame.contentFrame();
  await expect(mcpAppContent.getByRole("heading", { name: "Fixture app" })).toBeVisible();
  await expect(mcpAppContent.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute("content", /cdn\.example\.test/);
  await expect(mcpAppContent.locator("body")).toHaveAttribute("data-initialized", "true");

  await page.getByRole("button", { name: "Prompts" }).click();
  await page.getByLabel("name").fill("Ada");
  await page.getByRole("button", { name: "Get prompt" }).click();
  await expect(page.getByText("Hello, Ada!", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Protocol" }).click();
  await expect(page.getByText("session/connect", { exact: true })).toBeVisible();
  await expect(page.getByText("tools/call", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Network" }).click();
  const networkObservation = page.locator(".protocol-events details").first();
  await expect(networkObservation).toContainText("json / https://example.test/mcp");
  await networkObservation.locator(":scope > summary").click();
  const requestHeaders = networkObservation.locator(".network-headers");
  await expect(requestHeaders).toHaveCount(2);
  await expect(requestHeaders.nth(0)).not.toHaveAttribute("open");
  await expect(requestHeaders.nth(1)).not.toHaveAttribute("open");
  await requestHeaders.nth(0).locator("summary").click();
  await expect(requestHeaders.nth(0)).toContainText(/"authorization": "\[REDACTED\]"/);
  await requestHeaders.nth(1).locator("summary").click();
  await expect(requestHeaders.nth(1)).toContainText(/"content-type": "application\/json"/);
  await expect(networkObservation.getByRole("heading", { name: "Response" })).toBeVisible();
  await expect(networkObservation.getByText(/\"text\": \"hello\"/)).toBeVisible();

  await page.screenshot({ path: "test-results/workbench-connected.png" });
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();
  await expect(page.locator(".overview-events").getByText("session/connect", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Tests" }).click();
  const testsPanel = page.locator(".automation-editor");
  await page.setViewportSize({ width: 1040, height: 720 });
  const toolbarFits = await testsPanel.evaluate((editor) => {
    const editorBounds = editor.getBoundingClientRect();
    return [...editor.querySelectorAll(".panel-actions button")].every((button) => {
      const bounds = button.getBoundingClientRect();
      return bounds.left >= editorBounds.left && bounds.right <= editorBounds.right + 1;
    });
  });
  expect(toolbarFits).toBe(true);
  expect(await testsPanel.evaluate((editor) => editor.scrollWidth <= editor.clientWidth)).toBe(true);
  await testsPanel.getByRole("button", { name: "Open" }).click();
  await expect(testsPanel.getByText("/tmp/loaded.mcp-test.yaml")).toBeVisible();
  await testsPanel.getByRole("button", { name: "Save" }).click();
  await expect(testsPanel.getByText("/tmp/saved.mcp-test.yaml")).toBeVisible();
  await page.getByRole("button", { name: "Overview" }).click();
  await page.getByRole("button", { name: "Tests" }).click();
  await expect(page.locator(".automation-editor").getByText("/tmp/saved.mcp-test.yaml")).toBeVisible();
  await page.getByRole("button", { name: "Validate" }).click();
  await expect(page.getByText("Valid test set / 1 calls")).toBeVisible();
  await page.getByRole("button", { name: "Run all" }).click();
  await expect(page.locator(".run-summary strong")).toHaveText("running");
  await expect(page.locator(".call-running")).toBeVisible();
  await expect(page.getByLabel("Run progress")).toBeVisible();
  await expect(page.getByText("1 passed")).toBeVisible();
  await page.locator(".run-calls summary").click();
  await expect(page.getByText('response contains "hello"')).toBeVisible();
  await page.getByRole("button", { name: "Overview" }).click();
  await page.getByRole("button", { name: "Tests" }).click();
  await expect(page.locator(".run-summary strong")).toHaveText("passed");
  await page.locator(".run-calls summary").click();
  await expect(page.getByText('response contains "hello"')).toBeVisible();
  await page.getByRole("button", { name: "Save HTML + YAML" }).click();
  await expect(page.getByText("/tmp/server-smoke-test.html")).toBeVisible();
  await expect(page.getByText("/tmp/server-smoke-test.yaml")).toBeVisible();

  await page.getByRole("button", { name: "Overview" }).click();
  await page.evaluate(() => window.failNextConnection());
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const connectionToast = page.getByRole("alert");
  await expect(connectionToast).toContainText("HTTP 404 Not Found");
  await connectionToast.getByRole("button", { name: "Dismiss message" }).click();
  await expect(connectionToast).toHaveCount(0);
  await page.getByRole("button", { name: "Console" }).click();
  await expect(page.getByRole("alert")).toContainText("The server answered with HTTP 404 Not Found");
  await expect(page.locator(".console-error pre")).toContainText("server/discover: HTTP 404");
});
