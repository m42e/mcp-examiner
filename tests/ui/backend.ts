import type { Page } from "@playwright/test";

type Args = Record<string, unknown>;
type Config = { profiles: unknown[]; inputs?: unknown[]; diagnostics?: unknown[] };

export type Backend = {
  /** Configuration files, which are also offered as recent configurations. */
  configs?: Record<string, Config>;
  /** Handlers by Tauri command. They run in the test process. */
  commands?: Record<string, (args: Args) => unknown>;
};

const defaults: Record<string, (args: Args) => unknown> = {
  app_info: () => ({
    name: "MCP Examiner",
    version: "0.0.0",
    formatVersion: 1,
    protocolVersions: ["2025-11-25", "2026-07-28"],
  }),
  list_secrets: () => [],
  list_oauth_credentials: () => [],
  session_events: () => [],
  http_observations: () => [],
  server_console: () => [],
  validate_test_set: () => 1,
};

/** Replaces the Tauri backend and opens the app. A handler rejects by throwing a string or an error report. */
export async function mockBackend(page: Page, { configs = {}, commands = {} }: Backend) {
  await page.exposeFunction("callBackend", async (command: string, args: Args) => {
    try {
      const handler = commands[command] ?? defaults[command];
      if (handler) return { value: await handler(args) };
      if (command === "read_document") return { value: args.path };
      if (command === "import_config_preview") {
        const config = configs[args.content as string];
        if (!config) throw "configuration does not contain a supported server collection";
        return { value: { formatVersion: 1, sourceKind: "generic", inputs: [], diagnostics: [], ...config } };
      }
      throw `Unexpected command: ${command}`;
    } catch (error) {
      return { error };
    }
  });
  await page.addInitScript((paths) => {
    localStorage.setItem("mcp-examiner.recent-configs", JSON.stringify(paths.map((path) => ({ path }))));
    const runtime = window as unknown as {
      callBackend: (command: string, args: unknown) => Promise<{ value?: unknown; error?: unknown }>;
      __TAURI_INTERNALS__: unknown;
    };
    // Tauri replaces it with an asynchronous function, whose result is truthy.
    window.confirm = () => { throw new Error("Use confirmAction instead of window.confirm"); };
    runtime.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      runCallback: () => undefined,
      invoke: async (command: string, args: unknown) => {
        const { value, error } = await runtime.callBackend(command, JSON.parse(JSON.stringify(args ?? {})));
        if (error !== undefined) throw error;
        return value;
      },
    };
  }, Object.keys(configs));
  await page.goto("/");
}

export function httpProfile(name: string, url = `https://${name}.test/mcp`, scope: string | null = null) {
  return {
    formatVersion: 1,
    name,
    transport: { type: "http", url, headers: {}, oauth: null },
    protocol: { mode: "auto", legacyVersion: "2025-11-25" },
    source: { kind: "generic", path: null, scope },
    timeoutMs: null,
    trusted: true,
  };
}

export function stdioProfile(name: string) {
  return {
    ...httpProfile(name),
    transport: { type: "stdio", command: "node", args: ["server.mjs"], cwd: null, env: {}, envFile: null },
  };
}

export function snapshot(serverName: string, overrides: Args = {}) {
  return {
    serverName,
    transport: "http",
    protocolVersion: "2025-11-25",
    authorization: null,
    serverInfo: { name: serverName, version: "1.0.0" },
    capabilities: {},
    instructions: null,
    tools: [{
      name: `${serverName}-tool`,
      title: null,
      description: null,
      inputSchema: { type: "object", properties: {} },
      outputSchema: null,
      annotations: null,
      metadata: null,
    }],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    discoveryErrors: {},
    ...overrides,
  };
}

export async function openRecent(page: Page, fileName: string) {
  await page.getByRole("button", { name: "Load configuration" }).click();
  await page.getByRole("menuitem", { name: fileName }).click();
}

export async function selectServer(page: Page, name: string) {
  await page.locator(".server-row").filter({ hasText: name }).click();
}

export async function connect(page: Page) {
  await page.getByRole("button", { name: "Connect", exact: true }).click();
}
